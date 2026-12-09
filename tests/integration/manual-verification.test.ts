// verification.mode: manual — tests run only when the human says so per
// task (orca verify), or the task goes to review unverified (orca skip-verify).

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { approveCommand } from '../../src/actions/approvals.ts';
import { addProject, confirmTests } from '../../src/actions/projects.ts';
import { commitTask } from '../../src/actions/review.ts';
import { createTask } from '../../src/actions/tasks.ts';
import { approveVerification, skipVerification, verificationPlan } from '../../src/actions/verification.ts';
import { listApprovals } from '../../src/db/approvals.ts';
import { listVerifications } from '../../src/db/verifications.ts';
import { editProject, fakeTask, makeEnv, makeRepo, runUntil, tempDir } from '../helpers.ts';

function manualEnv() {
  const env = makeEnv({ confirm: false });
  editProject(env, (cfg) => (cfg.verification.mode = 'manual'));
  return env;
}

describe('manual verification mode', () => {
  it('waits for the human, then runs the tests once when approved', async () => {
    const env = manualEnv();
    const t = fakeTask(env, [{ write: { 'src/a.txt': 'good\n' } }]);
    const blocked = await runUntil(env, t.id, ['BLOCKED']);
    expect(blocked.blockedReason).toBe('verify_manual');
    expect(listVerifications(env.ctx.db, t.id)).toHaveLength(0);
    expect(verificationPlan(env.ctx, t.id).commands).toEqual(['sh check.sh']);

    approveVerification(env.ctx, t.id);
    const done = await runUntil(env, t.id, ['REVIEW_READY']);
    expect(done.verificationSkipped).toBe(0);
    expect(done.verifyApprovedTree).toBeNull();
    expect(listVerifications(env.ctx.db, t.id).map((v) => v.status)).toEqual(['passed']);
    expect(commitTask(env.ctx, t.id, 'msg')).toMatch(/^[0-9a-f]{40}$/);
  });

  it('only approves the code as it was: a later change needs a new OK', async () => {
    const env = manualEnv();
    const t = fakeTask(env, [{ write: { 'src/a.txt': 'good\n' } }]);
    const blocked = await runUntil(env, t.id, ['BLOCKED']);
    approveVerification(env.ctx, t.id);
    writeFileSync(join(blocked.workspacePath!, 'src/a.txt'), 'good\nchanged after approval\n');
    const again = await runUntil(env, t.id, ['BLOCKED']);
    expect(again.blockedReason).toBe('verify_manual');
    expect(listVerifications(env.ctx.db, t.id)).toHaveLength(0);
  });

  it('repairs failures, then asks again before re-running tests', async () => {
    const env = manualEnv();
    const t = fakeTask(env, [{ write: { 'src/a.txt': 'bad\n' } }, { write: { 'src/a.txt': 'good\n' } }]);
    await runUntil(env, t.id, ['BLOCKED']);
    approveVerification(env.ctx, t.id);
    const second = await runUntil(env, t.id, ['BLOCKED'], 20_000);
    expect(second.repairAttempts).toBe(1);
    expect(second.blockedReason).toBe('verify_manual');
    approveVerification(env.ctx, t.id);
    await runUntil(env, t.id, ['REVIEW_READY']);
  });

  it('skip-verify sends the work to review unverified, still guarding the commit', async () => {
    const env = manualEnv();
    const t = fakeTask(env, [{ write: { 'src/a.txt': 'bad\n' } }]);
    const blocked = await runUntil(env, t.id, ['BLOCKED']);
    skipVerification(env.ctx, t.id, 'no test DB yet');
    const review = await runUntil(env, t.id, ['REVIEW_READY']);
    expect(review.verificationSkipped).toBe(1);
    expect(listVerifications(env.ctx.db, t.id)).toHaveLength(0);
    writeFileSync(join(blocked.workspacePath!, 'src/a.txt'), 'edited after review\n');
    expect(() => commitTask(env.ctx, t.id, 'msg')).toThrow(/changed after verification/);
  });

  it('refuses verify when the agent changed test-environment files', async () => {
    const env = manualEnv();
    editProject(env, (cfg) => (cfg.verification.watch_files = ['check.sh']));
    const t = fakeTask(env, [{ write: { 'check.sh': 'exit 0\n' } }]);
    await runUntil(env, t.id, ['BLOCKED']);
    expect(() => approveVerification(env.ctx, t.id)).toThrow(/changed test environment files/);
  });

  it('only applies to tasks waiting on a test decision', async () => {
    const env = manualEnv();
    const t = fakeTask(env, [{ write: { 'src/a.txt': 'good\n' } }]);
    expect(() => approveVerification(env.ctx, t.id)).toThrow(/READY/);
    expect(() => confirmTests(env.ctx, 'demo')).toThrow(/mode: manual/);
  });

  it('approved test/DB commands need the human to accept the risk', async () => {
    const env = manualEnv();
    const t = fakeTask(env, [{ deny: ['echo pest'] }, { write: { 'src/a.txt': 'good\n' } }]);
    await runUntil(env, t.id, ['NEEDS_APPROVAL']);
    const [a] = listApprovals(env.ctx.db, { taskId: t.id });
    await expect(approveCommand(env.ctx, a!.id)).rejects.toThrow(/--tests-ok/);
    const res = await approveCommand(env.ctx, a!.id, { testsOk: true });
    expect(res.exitCode).toBe(0);
  });
});

describe('tasks created without tests', () => {
  it('go to review unverified without running anything, in auto mode too', async () => {
    const env = makeEnv(); // auto + confirmed: tests would run
    const t = createTask(env.ctx, {
      project: 'demo',
      title: 'no tests',
      agent: 'fake',
      skipTests: true,
      description: `\`\`\`fake-agent\n${JSON.stringify([{ write: { 'src/a.txt': 'bad\n' } }])}\n\`\`\``,
    });
    const review = await runUntil(env, t.id, ['REVIEW_READY']);
    expect(review.verificationSkipped).toBe(1);
    expect(listVerifications(env.ctx.db, t.id)).toHaveLength(0);
    writeFileSync(join(review.workspacePath!, 'src/a.txt'), 'edited after review\n');
    expect(() => commitTask(env.ctx, t.id, 'msg')).toThrow(/changed after verification/);
  });
});

describe('new projects', () => {
  it('default to auto tests (orca makes sure of the test database before they run), confirmed as added', () => {
    const env = makeEnv();
    const { repo } = makeRepo(tempDir());
    writeFileSync(join(repo, 'artisan'), '');
    writeFileSync(join(repo, '.env.testing'), 'DB_DATABASE=app_testing\n');
    const { cfg, row } = addProject(env.ctx, repo, { name: 'laravel-app', verify: ['php artisan test'] });
    expect(cfg.verification.mode).toBe('auto');
    expect(row.verifyConfirmedFingerprint).toBeTruthy();
  });
});
