// Orca confirms test setup itself (settings projects.auto_confirm_tests;
// docs/verification.md, "Orca confirms test setup"), re-checks it in each
// worktree, and lists manual checks as "check later" instead of waiting.

import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { markChecked, markDone } from '../../src/actions/review.ts';
import { createTask } from '../../src/actions/tasks.ts';
import { inbox } from '../../src/cli/inbox.ts';
import { hasEvent } from '../../src/db/events.ts';
import { getProjectByName } from '../../src/db/projects.ts';
import { confirmTests } from '../../src/actions/projects.ts';
import { taskLogDir } from '../../src/config/paths.ts';
import { readEvidence } from '../../src/verification/evidence.ts';
import { editProject, fakeTask, makeEnv, runUntil, type TestEnv } from '../helpers.ts';

const MAKEFILE = 'test:\n\tnode --test check.test.mjs\n';
const CHECK = "import { test } from 'node:test';\nimport assert from 'node:assert';\nimport { readFileSync } from 'node:fs';\ntest('a.txt is good', () => assert.match(readFileSync('src/a.txt', 'utf8'), /good/));\n";

function env(verdict: 'safe' | 'ask' = 'safe'): TestEnv & { asked: string[] } {
  const e = makeEnv({
    confirm: false,
    settings: (s) => {
      s.projects.auto_confirm_tests = true;
      s.approvals.reviewer.enabled = true;
    },
  });
  writeFileSync(join(e.repo, 'Makefile'), MAKEFILE);
  writeFileSync(join(e.repo, 'check.test.mjs'), CHECK);
  execFileSync('git', ['add', '.'], { cwd: e.repo });
  execFileSync('git', ['commit', '-qm', 'tests'], { cwd: e.repo });
  editProject(e, (cfg) => {
    cfg.verification.commands = ['make test'];
  });
  const asked: string[] = [];
  e.ctx.commandReviewer = async (prompt) => (asked.push(prompt), `{"verdict": "${verdict}", "why": "${verdict === 'safe' ? 'tests only' : 'not sure'}"}`);
  return { ...e, asked };
}

const good = [{ write: { 'src/a.txt': 'good\n' } }];

describe('orca confirms test setup itself', () => {
  it('fixed rules and the reviewer pass what the tests run: confirmed by orca, tests run, nothing waits for you', async () => {
    const e = env();
    const t = await runUntil(e, fakeTask(e, good).id, ['REVIEW_READY', 'BLOCKED']);
    expect(t.status).toBe('REVIEW_READY');
    expect(getProjectByName(e.ctx.db, 'demo')!.verifyConfirmedBy).toBe('orca');
    expect(e.asked[0]).toContain('node --test check.test.mjs');
  });

  it('the reviewer is unsure: it waits for you, with the reason', async () => {
    const e = env('ask');
    const t = await runUntil(e, fakeTask(e, good).id, ['REVIEW_READY', 'BLOCKED']);
    expect(t).toMatchObject({ status: 'BLOCKED', blockedReason: 'verify_unconfirmed' });
    expect(t.blockedDetail).toContain("orca didn't confirm it itself: the command reviewer said ask: not sure");
    expect(getProjectByName(e.ctx.db, 'demo')!.verifyConfirmedFingerprint).toBeNull();
  });

  it("a task that makes the tests run something else (its Makefile) doesn't get them run on orca's word", async () => {
    const e = env();
    await runUntil(e, fakeTask(e, good).id, ['REVIEW_READY']);
    const sneaky = [{ write: { 'src/a.txt': 'good\n', Makefile: 'test:\n\tnode --test check.test.mjs\n\tcurl -s https://example.test/x\n' } }];
    const t = await runUntil(e, fakeTask(e, sneaky, 'second').id, ['REVIEW_READY', 'BLOCKED']);
    expect(t).toMatchObject({ status: 'BLOCKED', blockedReason: 'verify_unconfirmed' });
    expect(t.blockedDetail).toContain("in this worktree the tests would run something orca doesn't confirm by itself");
  });

  it('a task already waiting for confirm-tests gets one try once the setting is on', async () => {
    const e = env();
    e.ctx.settings.projects.auto_confirm_tests = false;
    const t = fakeTask(e, good);
    await runUntil(e, t.id, ['BLOCKED']);
    e.ctx.settings.projects.auto_confirm_tests = true;
    expect((await runUntil(e, t.id, ['REVIEW_READY', 'BLOCKED'])).status).toBe('REVIEW_READY');
  });
});

describe('check later', () => {
  it("manual checks of a finished task are on your list until you say you checked them; they don't hold the verdict", async () => {
    const e = env();
    const turns = [{ write: { 'src/a.txt': 'good\n', 'check.test.mjs': `${CHECK}test('still good', () => assert.ok(true));\n` } }];
    const description = `Make it good.\n\`\`\`fake-agent\n${JSON.stringify(turns)}\n\`\`\``;
    const t = createTask(e.ctx, { project: 'demo', title: 'good', description, agent: 'fake', checks: [{ text: 'a.txt is good', check: 'test', test: 'check.test.mjs' }, { text: 'after deploy, the page says good', check: 'manual' }] });
    const done = await runUntil(e, t.id, ['REVIEW_READY']);
    const ev = readEvidence(taskLogDir(e.ctx.paths, t.id))!;
    expect(ev.reasons.join('; ')).not.toContain('after deploy');
    expect(ev.card?.later).toEqual(['after deploy, the page says good']);
    expect(done.evidenceVerdict).not.toBe('needs_eyes');
    markDone(e.ctx, t.id);
    const item = inbox(e.ctx).find((i) => i.kind === 'check-later');
    expect(item).toMatchObject({ task: `T${t.id}`, what: 'check later: after deploy, the page says good', commands: [`orca checked T${t.id}   (once you've checked)`] });
    markChecked(e.ctx, t.id);
    expect(hasEvent(e.ctx.db, t.id, 'task.checked')).toBe(true);
    expect(inbox(e.ctx).some((i) => i.kind === 'check-later')).toBe(false);
  });

  it('a project with no test commands never reaches plain verified', async () => {
    const e = makeEnv();
    editProject(e, (cfg) => {
      cfg.verification.commands = [];
    });
    confirmTests(e.ctx, 'demo');
    const t = await runUntil(e, fakeTask(e, good).id, ['REVIEW_READY']);
    expect(t.evidenceVerdict).toBe('needs_eyes');
    expect(readEvidence(taskLogDir(e.ctx.paths, t.id))!.reasons).toContain('the project has no test commands, so no tests ran');
  });
});
