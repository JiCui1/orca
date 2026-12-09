// `orca panel`: tasks grouped by what they need, the actions offered per
// task (and the ones it refuses), and how it renders in a narrow pane.

import { Box, renderToString } from 'ink';
import { createElement as h } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { listApprovals } from '../../src/db/approvals.ts';
import { getTask, updateTask } from '../../src/db/tasks.ts';
import { HUMAN_ONLY } from '../../src/cli/human-only.ts';
import { actionsFor, type PanelAction, primaryCommand } from '../../src/panel/actions.ts';
import { buildPanelDetail, buildPanelModel, startOfDay } from '../../src/panel/model.ts';
import { cancelTask } from '../../src/actions/tasks.ts';
import { clip, wrap } from '../../src/panel/theme.ts';
import { detailLines, Footer, footerHeight, Header, hintRows, listLines } from '../../src/panel/views.ts';
import { editProject, fakeTask, makeEnv, runUntil, type TestEnv } from '../helpers.ts';

const good = [{ write: { 'src/a.txt': 'good\n' } }];

/** One task waiting for approval, one ready for review, one queued behind both (fan-in: T2 is still a review point, not a step). */
async function busyEnv(): Promise<TestEnv & { approve: number; review: number; queued: number }> {
  const env = makeEnv();
  const approve = fakeTask(env, [{ deny: ['echo hi > out.txt'] }, ...good], 'needs a command').id;
  await runUntil(env, approve, ['NEEDS_APPROVAL']);
  const review = (await runUntil(env, fakeTask(env, good, 'Change the primary button colour to pink on the landing page').id, ['REVIEW_READY'])).id;
  const queued = fakeTask(env, good, 'after review', 0, [approve, review]).id;
  return { ...env, approve, review, queued };
}

/** Runs an action (with typed text) and returns its message, or the follow-up question. */
const go = async (a: PanelAction | undefined, typed = '') => {
  if (!a) throw new Error('no such action');
  return a.run(typed);
};

const text = (node: Parameters<typeof renderToString>[0], columns = 44) => renderToString(node, { columns });

describe('orca panel', () => {
  // Outside tmux and Rex, so the terminal-pane action is not offered.
  beforeEach(() => {
    vi.stubEnv('TMUX', '');
    vi.stubEnv('REX_SESSION', '');
    vi.stubEnv('REX_BLOCK', '');
  });

  it('puts what needs you first, then running, waiting and recently done', async () => {
    const env = await busyEnv();
    const m = buildPanelModel(env.ctx);
    expect(m.rows.map((r) => [r.label, r.group])).toEqual([
      ['T1', 'attention'],
      ['T2', 'attention'],
      ['T3', 'waiting'],
    ]);
    expect(m.counts).toMatchObject({ attention: 2, waiting: 1 });
    expect(m.rows[0]?.line).toContain('echo hi > out.txt');
    expect(primaryCommand(m.rows[1]!)).toBe('orca diff T2');
  });

  it('offers approve/deny for commands, and only shows the command for test/DB ones', async () => {
    const env = await busyEnv();
    const row = buildPanelModel(env.ctx).rows[0]!;
    const keys = actionsFor(env.ctx, row).map((a) => a.key);
    expect(keys).toEqual(['a', 'd', 'c', 'o', 'x']);
    const approve = actionsFor(env.ctx, row).find((a) => a.key === 'a')!;
    expect(approve.confirm).toBe('Run (not on the allow list): echo hi > out.txt');
    expect(await go(approve)).toContain('ran (exit 0)');
    expect(listApprovals(env.ctx.db, { taskId: env.approve, pendingOnly: true })).toHaveLength(0);

    // A test command when the project's test setup is not confirmed: never run from the panel.
    const env2 = makeEnv({ confirm: false });
    const t = fakeTask(env2, [{ deny: ['php artisan test'] }]);
    await runUntil(env2, t.id, ['NEEDS_APPROVAL']);
    const risky = actionsFor(env2.ctx, buildPanelModel(env2.ctx).rows[0]!).find((a) => a.key === 'a')!;
    expect(risky.confirm).toMatch(/^⚠ May touch a database .*Run anyway: php artisan test$/);
  });

  it('approves similar commands from now on, and runs the waiting ones it covers', async () => {
    const env = makeEnv();
    const t1 = fakeTask(env, [{ deny: ['wc -l src/a.txt'] }, ...good]).id;
    await runUntil(env, t1, ['NEEDS_APPROVAL']);
    const t2 = fakeTask(env, [{ deny: ['wc -c src/b.txt'] }, ...good]).id;
    await runUntil(env, t2, ['NEEDS_APPROVAL']);
    const row = buildPanelModel(env.ctx).rows.find((r) => r.taskId === t1)!;
    const similar = actionsFor(env.ctx, row).find((a) => a.key === 'A')!;
    expect(similar.confirm).toContain('from now on allow in demo: wc *');
    const next = await go(similar);
    if (typeof next === 'string') throw new Error(`expected a follow-up question, got: ${next}`);
    expect(next.confirm).toContain('wc -c src/b.txt');
    expect(await go(next)).toMatch(/A\d+ ran/);
    expect(listApprovals(env.ctx.db, { pendingOnly: true })).toHaveLength(0);
    // A command that can't be generalized safely has no "similar" option.
    const env2 = makeEnv();
    await runUntil(env2, fakeTask(env2, [{ deny: ['rm -f x'] }]).id, ['NEEDS_APPROVAL']);
    expect(actionsFor(env2.ctx, buildPanelModel(env2.ctx).rows[0]!).map((a) => a.key)).not.toContain('A');
  });

  it('lets you run or skip tests in manual mode, then commit with your message and push to the branch you confirm', async () => {
    const env = makeEnv({ confirm: false });
    editProject(env, (cfg) => (cfg.verification.mode = 'manual'));
    const t = await runUntil(env, fakeTask(env, good).id, ['BLOCKED']);
    const actions = actionsFor(env.ctx, buildPanelModel(env.ctx).rows[0]!);
    expect(actions.map((a) => a.key)).toEqual(['v', 's', 'c', 'o', 'r', 'x']);
    await go(actions.find((a) => a.key === 's'));
    expect(getTask(env.ctx.db, t.id)).toMatchObject({ status: 'REVIEW_READY', verificationSkipped: 1 });
    const review = actionsFor(env.ctx, buildPanelModel(env.ctx).rows[0]!);
    expect(review.map((a) => a.label)).toEqual(['done', 'commit', 'reject', 'copy cmd', 'to main checkout', 'cancel']);
    const commit = review.find((a) => a.key === 'm')!;
    expect(commit.input?.prompt).toContain('tests were skipped');
    expect(await go(commit, '  ')).toBe('not committed (empty message)');
    expect(await go(commit, 'Fix the thing')).toMatch(/^committed [0-9a-f]{10}; p to push T1$/);
    expect(getTask(env.ctx.db, t.id).status).toBe('COMMITTED');

    const push = actionsFor(env.ctx, buildPanelModel(env.ctx).rows[0]!).find((a) => a.key === 'p')!;
    expect(push.input?.initial).toMatch(/^feature\//);
    const ask = await go(push, 'feature/panel-push');
    if (typeof ask === 'string') throw new Error(ask);
    expect(ask.confirm).toMatch(/^Push [0-9a-f]{10} → origin\/feature\/panel-push\?$/);
    expect(getTask(env.ctx.db, t.id).status).toBe('COMMITTED'); // nothing pushed before you say y
    expect(await go(ask)).toBe('pushed origin/feature/panel-push');
    expect(getTask(env.ctx.db, t.id).status).toBe('PUSHED');
    expect(HUMAN_ONLY.has('panel')).toBe(true);
  });

  it('rejects with the feedback you type', async () => {
    const env = makeEnv();
    const t = await runUntil(env, fakeTask(env, [{ write: { 'src/a.txt': 'good\n' } }]).id, ['REVIEW_READY']);
    const reject = actionsFor(env.ctx, buildPanelModel(env.ctx).rows[0]!).find((a) => a.key === 'R')!;
    expect(reject.label).toBe('reject');
    expect(reject.confirm).toContain('Send T1 back');
    expect(await go(reject, '  ')).toBe('not rejected (no feedback)');
    expect(await go(reject, 'Keep it additive. Restore the controller.')).toBe('T1 sent back to its agent');
    const back = getTask(env.ctx.db, t.id);
    expect(back.status).toBe('READY');
    expect(back.pendingFeedback).toContain('Restore the controller.');
  });

  it('marks work done without a commit, and still commits it later', async () => {
    const env = makeEnv();
    const t = await runUntil(env, fakeTask(env, [{ write: { 'src/a.txt': 'good\n' } }]).id, ['REVIEW_READY']);
    const done = actionsFor(env.ctx, buildPanelModel(env.ctx).rows[0]!).find((a) => a.key === 'd')!;
    expect(done.confirm).toContain('without committing');
    expect(await go(done)).toBe('T1 done (not committed); m commits it any time');
    expect(getTask(env.ctx.db, t.id).status).toBe('DONE');
    const row = buildPanelModel(env.ctx).rows.find((r) => r.taskId === t.id)!;
    expect(row.group).toBe('done');
    const later = actionsFor(env.ctx, row);
    expect(later.map((a) => a.key)).toEqual(['m', 'R', 'o']); // no cancel: it is finished
    expect(await go(later[0], 'Whole feature')).toMatch(/^committed [0-9a-f]{10}; p to push T1$/);
    expect(getTask(env.ctx.db, t.id).status).toBe('COMMITTED');
  });

  it('renders the list and the expanded task in a narrow pane', async () => {
    const env = await busyEnv();
    const m = buildPanelModel(env.ctx);
    const { lines } = listLines(m, 'T2', 44, 0);
    const list = text(h(Box, { flexDirection: 'column' }, h(Header, { model: m, width: 44, frame: 0 }), ...lines.map((l) => h(Box, { key: l.key }, l.node))));
    expect(list).toContain('◆ orca');
    expect(list).toContain('2 need you');
    expect(list).toContain('NEEDS YOU');
    expect(list).toContain('T2 demo Change the primary but…  review');
    expect(list).toContain('needs your eyes: orca evidence T2');
    expect(list).toContain('waiting for T1, T2 to be');
    expect(list.split('\n').every((l) => [...l].length <= 44)).toBe(true);

    const d = buildPanelDetail(env.ctx, env.review);
    const detail = text(h(Box, { flexDirection: 'column' }, ...detailLines(d, m.rows[1], 44).map((l) => h(Box, { key: l.key }, l.node))));
    expect(detail).toContain('$ orca commit T2');
    expect(detail).toContain('+ src/a.txt');
    expect(detail).toContain('TIMELINE');
    const footer = text(h(Footer, { width: 44, hints: [['c', 'copy'], ['q', 'quit']], prompt: 'Run: rm x', input: null, message: null, busy: null, frame: 0 }));
    expect(footer).toContain('[y/N] Run: rm x');
    // Long questions wrap in full instead of ending in "…".
    const long = 'Run: git show --format=fuller 1a2b3c4d5 -- app/Console/Commands/GenerateMonthlyReport.php app/Listeners/SendFollowUpEmail.php';
    const wrapped = text(h(Footer, { width: 30, hints: [], prompt: long, input: null, message: null, busy: null, frame: 0 }), 30);
    expect(wrapped).not.toContain('…');
    expect(wrapped.replace(/\s+/g, '')).toContain(`[y/N]${long}`.replace(/\s+/g, ''));
  });

  it('wraps key hints onto more lines instead of hiding keys in a narrow pane', () => {
    const hints: [string, string][] = [['v', 'run tests'], ['s', 'skip tests'], ['c', 'copy cmd'], ['g', 'diff'], ['r', 'retry'], ['x', 'cancel'], ['⏎', 'open'], ['q', 'quit']];
    const props = { width: 47, hints, prompt: null, input: null, message: null, busy: null, frame: 0 };
    const out = text(h(Footer, props), 47);
    for (const [k, label] of hints) expect(out).toContain(`${k} ${label}`);
    expect(hintRows(hints, 45).length).toBeGreaterThan(1);
    expect(footerHeight(props)).toBe(1 + hintRows(hints, 45).length);
  });

  it('offers to open the task folder in your diff app when it is installed', async () => {
    const env = makeEnv();
    const t = (await runUntil(env, fakeTask(env, good).id, ['REVIEW_READY'])).id;
    const keys = () => actionsFor(env.ctx, buildPanelModel(env.ctx).rows.find((r) => r.taskId === t)!).map((a) => a.key);
    expect(keys()).not.toContain('G');
    env.ctx.settings.panel.diff_app = 'No Such App Orca Test';
    expect(keys()).not.toContain('G');
    if (process.platform !== 'darwin') return;
    env.ctx.settings.panel.diff_app = 'Finder'; // always installed on macOS (not run here)
    const g = actionsFor(env.ctx, buildPanelModel(env.ctx).rows.find((r) => r.taskId === t)!).find((a) => a.key === 'G');
    expect(g?.label).toBe('Finder');
  });

  it('lists by day and section; yesterday and canceled are closed until you open them', async () => {
    const env = makeEnv();
    const t = fakeTask(env, good);
    await cancelTask(env.ctx, t.id);
    // Still holding your main checkout: still not "needs you", it was canceled on purpose.
    updateTask(env.ctx.db, t.id, { workspacePath: env.repo, homeBranch: 'main' });
    const now = new Date(2026, 10, 6, 10, 0).getTime(); // 10:00 local time
    const iso = (ms: number) => new Date(ms).toISOString();
    const finishedAt = (ms: number) => env.ctx.db.prepare("UPDATE events SET created_at = ? WHERE task_id = ? AND type = 'task.status'").run(iso(ms), t.id);
    const list = (open: string[] = []) => buildPanelModel(env.ctx, now, { toggled: new Set(open) }).list.map((r) => r.key);
    finishedAt(startOfDay(now) + 60_000); // 00:01 today
    expect(list()).toEqual(['h:today', 'h:today:canceled']); // canceled: closed
    expect(list(['h:today:canceled'])).toEqual(['h:today', 'h:today:canceled', 'T1']);
    const m = buildPanelModel(env.ctx, now, { toggled: new Set(['h:today:canceled']) });
    expect(m.counts).toMatchObject({ attention: 0, canceled: 1 });
    const out = text(h(Box, { flexDirection: 'column' }, ...listLines(m, null, 60, 0).lines.map((l) => h(Box, { key: l.key }, l.node))));
    expect(out).toContain('▾ TODAY');
    expect(out).toContain('▾ CANCELED 1');
    expect(out).toContain('has your main checkout · canceled');
    expect(out).not.toContain('NEEDS YOU');
    const closed = text(h(Box, { flexDirection: 'column' }, ...listLines(buildPanelModel(env.ctx, now), null, 60, 0).lines.map((l) => h(Box, { key: l.key }, l.node))));
    expect(closed).toContain('▸ CANCELED 1  T1');

    finishedAt(startOfDay(now) - 60_000); // 23:59 yesterday: the day is closed
    expect(list()).toEqual(['h:yesterday']);
    expect(buildPanelModel(env.ctx, now).list[0]?.heading?.summary).toBe('1 canceled');
    expect(list(['h:yesterday'])).toEqual(['h:yesterday', 'h:yesterday:canceled']);
    expect(list(['h:yesterday', 'h:yesterday:canceled'])).toEqual(['h:yesterday', 'h:yesterday:canceled', 'T1']);
    finishedAt(startOfDay(now) - 25 * 3_600_000); // the day before yesterday: gone
    expect(list(['h:yesterday', 'h:yesterday:canceled'])).toEqual([]);
    // Cleanup touching the task today doesn't make it finish today again.
    env.ctx.db.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').run(iso(now), t.id);
    expect(list()).toEqual([]);
  });

  it('keeps what has needed you since before today under yesterday', async () => {
    const env = makeEnv();
    const t = await runUntil(env, fakeTask(env, good).id, ['REVIEW_READY']);
    const now = Date.parse(t.updatedAt) + 2 * 86_400_000; // two days later
    const m = buildPanelModel(env.ctx, now);
    expect(m.list.map((r) => r.key)).toEqual(['h:yesterday']);
    expect(m.list[0]?.heading?.summary).toBe('1 need you');
    expect(m.counts.attention).toBe(1); // still counted in the header
  });

  it('shows the line you are typing', () => {
    const footer = text(h(Footer, { width: 44, hints: [], prompt: null, input: { prompt: 'Commit message for T2', value: 'Fix mailer' }, message: null, busy: null, frame: 0 }));
    expect(footer).toContain('Commit message for T2:');
    expect(footer).toContain('Fix mailer▏');
  });

  it('clips and wraps text to the pane width', () => {
    expect(clip('abcdef', 4)).toBe('abc…');
    expect(wrap('see app/Console/Commands/x.php', 10)).toEqual(['see', 'app/Consol', 'e/Commands', '/x.php']);
    expect(wrap('one two three four', 9)).toEqual(['one two', 'three', 'four']);
    expect(wrap('a\n\n\nb', 5)).toEqual(['a', '', 'b']);
  });
});
