// Cleanup lifecycle: janitor rules, saved patches, task delete, stale
// inbox flags, orphaned worktree folders.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { deleteTask, removeOrphan } from '../../src/actions/cleanup.ts';
import { commitTask, planPush, pushTask } from '../../src/actions/review.ts';
import { cancelTask } from '../../src/actions/tasks.ts';
import { workspaceFolders } from '../../src/cli/disk.ts';
import { inbox } from '../../src/cli/inbox.ts';
import { taskLogDir } from '../../src/config/paths.ts';
import { getTask } from '../../src/db/tasks.ts';
import { runJanitor } from '../../src/scheduler/janitor.ts';
import { branchExists, git } from '../../src/workspace/git.ts';
import { fakeTask, makeEnv, runUntil, sh, type TestEnv } from '../helpers.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const later = (ms: number) => Date.now() + ms;

async function reviewReady(env: TestEnv, extra: Record<string, string> = {}) {
  const t = fakeTask(env, [{ write: { 'src/a.txt': 'good\n', ...extra } }]);
  return runUntil(env, t.id, ['REVIEW_READY']);
}

describe('janitor', () => {
  it('removes a pushed task\'s worktree and branch once the grace period is over', async () => {
    const env = makeEnv();
    const t = await reviewReady(env);
    commitTask(env.ctx, t.id, 'msg');
    pushTask(env.ctx, t.id, planPush(env.ctx, t.id, 'feature/x'));

    expect(runJanitor(env.ctx, null, later(23 * HOUR)).removedWorktrees).toEqual([]);
    expect(runJanitor(env.ctx, null, later(25 * HOUR)).removedWorktrees).toEqual([t.id]);
    expect(existsSync(t.workspacePath!)).toBe(false);
    expect(branchExists(env.repo, t.branchName!)).toBe(false);
    expect(getTask(env.ctx.db, t.id).workspacePath).toBeNull();
    expect(git(env.origin, ['rev-parse', 'feature/x'])).toMatch(/^[0-9a-f]{40}$/); // the work is on the remote
  });

  it('saves abandoned work as a patch that applies, then removes the worktree', async () => {
    const env = makeEnv();
    const t = await reviewReady(env, { 'docs/new.md': '# new\n' });
    await cancelTask(env.ctx, t.id);

    expect(runJanitor(env.ctx, null, later(6 * DAY)).removedWorktrees).toEqual([]);
    expect(runJanitor(env.ctx, null, later(8 * DAY)).removedWorktrees).toEqual([t.id]);
    const patch = join(taskLogDir(env.ctx.paths, t.id), 'final.patch');
    expect(readFileSync(patch, 'utf8')).toContain('docs/new.md');
    sh(env.repo, 'git', ['apply', '--check', patch]); // recoverable
    expect(branchExists(env.repo, t.branchName!)).toBe(false);
  });

  it('keeps the branch when it holds a commit that was never pushed', async () => {
    const env = makeEnv();
    const t = await reviewReady(env);
    commitTask(env.ctx, t.id, 'committed, never pushed');
    await cancelTask(env.ctx, t.id);
    runJanitor(env.ctx, null, later(8 * DAY));
    expect(existsSync(t.workspacePath!)).toBe(false);
    expect(branchExists(env.repo, t.branchName!)).toBe(true);
  });

  it('never touches unfinished work, and respects 0 = disabled', async () => {
    const env = makeEnv();
    const t = await reviewReady(env);
    expect(runJanitor(env.ctx, null, later(365 * DAY)).removedWorktrees).toEqual([]);
    await cancelTask(env.ctx, t.id);
    env.ctx.settings.cleanup.remove_abandoned_after_days = 0;
    expect(runJanitor(env.ctx, null, later(365 * DAY)).removedWorktrees).toEqual([]);
    expect(existsSync(t.workspacePath!)).toBe(true);
  });

  it('deletes logs of finished tasks after keep_logs_days, and interrupted copies', async () => {
    const env = makeEnv();
    const t = await reviewReady(env);
    mkdirSync(join(t.workspacePath!, 'vendor.orca-copying'));
    expect(runJanitor(env.ctx).removedTemp).toEqual([join(t.workspacePath!, 'vendor.orca-copying')]);

    await cancelTask(env.ctx, t.id);
    expect(runJanitor(env.ctx, null, later(10 * DAY)).removedLogs).toEqual([]); // worktree removed, logs kept
    expect(existsSync(taskLogDir(env.ctx.paths, t.id))).toBe(true);
    expect(runJanitor(env.ctx, null, later(31 * DAY)).removedLogs).toEqual([t.id]);
    expect(existsSync(taskLogDir(env.ctx.paths, t.id))).toBe(false);
  });
});

describe('orca task delete', () => {
  it('stops a running agent, saves its work, removes worktree and branch, keeps history', async () => {
    const env = makeEnv();
    const t = fakeTask(env, [{ sleepMs: 20_000 }]);
    let ws: string | null = null;
    while (!ws) {
      await env.scheduler.tick();
      ws = getTask(env.ctx.db, t.id).workspacePath;
    }
    await runUntil(env, t.id, ['RUNNING']);
    writeFileSync(join(ws, 'partial.txt'), 'partial work\n'); // what the agent had done so far
    const res = await deleteTask(env.ctx, t.id);
    expect(getTask(env.ctx.db, t.id).status).toBe('CANCELED');
    expect(existsSync(ws)).toBe(false);
    expect(branchExists(env.repo, t.branchName!)).toBe(false);
    expect(res.patch && readFileSync(res.patch, 'utf8')).toContain('partial');
  });

  it('refuses to drop an unpushed commit without --force', async () => {
    const env = makeEnv();
    const t = await reviewReady(env);
    commitTask(env.ctx, t.id, 'msg');
    await expect(deleteTask(env.ctx, t.id)).rejects.toThrow(/never pushed/);
    await deleteTask(env.ctx, t.id, { force: true });
    expect(branchExists(env.repo, t.branchName!)).toBe(false);
  });
});

describe('stale tasks and orphans', () => {
  it('flags long-idle tasks in the inbox with a delete command', async () => {
    const env = makeEnv();
    const t = await reviewReady(env);
    expect(inbox(env.ctx)[0]!.stale).toBeUndefined();
    const item = inbox(env.ctx, later(8 * DAY))[0]!;
    expect(item.stale).toBe(true);
    expect(item.what).toMatch(/idle 8d/);
    expect(item.commands).toContain(`orca task delete T${t.id}`);
  });

  it('finds and removes worktree folders no task owns', () => {
    const env = makeEnv();
    const root = env.ctx.settings.workspace_root;
    const orphan = join(root, 'demo', 'T99');
    mkdirSync(join(root, 'demo'), { recursive: true });
    git(env.repo, ['worktree', 'add', '-q', '-b', 'orca/T99', orphan]);
    writeFileSync(join(orphan, 'leftover.txt'), 'x');
    expect(workspaceFolders(env.ctx).orphans.map((o) => o.path)).toEqual([orphan]);
    removeOrphan(env.ctx, orphan);
    expect(existsSync(orphan)).toBe(false);
    expect(git(env.repo, ['worktree', 'list'])).not.toContain('T99');
    expect(() => removeOrphan(env.ctx, env.repo)).toThrow(/not an orca worktree/);
  });
});
