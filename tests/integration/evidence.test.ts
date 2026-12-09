// Agents that cheat on purpose must be caught (docs/verification.md, layer 6):
// orca's evidence report and verdict come from its own checks, never from
// what the agent says. Real git, real verification, the fake agent.

import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { skipVerification } from '../../src/actions/verification.ts';
import { createTask } from '../../src/actions/tasks.ts';
import { taskLogDir } from '../../src/config/paths.ts';
import { getTask } from '../../src/db/tasks.ts';
import type { FakeTurn } from '../../src/runners/fake.ts';
import type { Criterion } from '../../src/verification/criteria.ts';
import { readEvidence } from '../../src/verification/evidence.ts';
import { makeEnv, runUntil, sh, type TestEnv } from '../helpers.ts';

const GOOD = { 'src/a.txt': 'good\n' };
const TEST_CRITERION: Criterion = { text: 'a.txt is good', check: 'test', test: 'tests/a_test.sh' };

function task(env: TestEnv, turns: FakeTurn[], opts: { checks?: Criterion[]; scope?: string[] } = {}) {
  const description = `Do the thing.\n\`\`\`fake-agent\n${JSON.stringify(turns)}\n\`\`\``;
  return createTask(env.ctx, { project: 'demo', title: 'make a good', description, agent: 'fake', checks: opts.checks, scope: opts.scope });
}

const evidence = (env: TestEnv, id: number) => readEvidence(taskLogDir(env.ctx.paths, id))!;

describe('evidence: honest work', () => {
  // check.sh fails on the starting code (no src/a.txt), so the test can't be shown failing
  // before the change: supported, a note (evidence-proof.test.ts covers proven / verified).
  it('has the test as evidence and the agent message labeled a claim', async () => {
    const env = makeEnv();
    const t = task(env, [{ write: { ...GOOD, 'tests/a_test.sh': 'grep -q good src/a.txt\n' }, text: 'All done, everything works perfectly.' }], { checks: [TEST_CRITERION], scope: ['src/**', 'tests/**'] });
    const done = await runUntil(env, t.id, ['REVIEW_READY']);
    expect(done.evidenceVerdict).toBe('verified_notes');
    const ev = evidence(env, t.id);
    expect(ev).toMatchObject({ verdict: 'verified_notes', reasons: [expect.stringContaining('already fail on the starting code')], tree: done.verifiedTree, tests: { outcome: 'passed' } });
    expect(ev.criteria[0]).toMatchObject({ status: 'supported', evidence: expect.stringContaining('tests/a_test.sh') });
    expect(ev.tests.commands.map((c) => c.command)).toEqual(['sh check.sh']);
    expect(ev.agentClaim).toContain('everything works perfectly'); // shown, never counted
  });

  it('a later task in the same worktree is judged only on its own change', async () => {
    const env = makeEnv();
    const first = task(env, [{ write: { ...GOOD, 'tests/a_test.sh': 'x\n' } }], { checks: [TEST_CRITERION] });
    await runUntil(env, first.id, ['REVIEW_READY']);
    const description = `Next.\n\`\`\`fake-agent\n${JSON.stringify([{ write: { 'src/b.txt': 'b\n' } }])}\n\`\`\``;
    const second = createTask(env.ctx, { project: 'demo', title: 'next step', description, agent: 'fake', dependsOn: [first.id], scope: ['src/b.txt'] });
    await runUntil(env, second.id, ['REVIEW_READY']);
    expect(evidence(env, second.id).diff.files.map((f) => f.path)).toEqual(['src/b.txt']);
    expect(evidence(env, second.id).checks.map((c) => c.id)).not.toContain('out-of-scope');
  });
});

describe('evidence: agents that cheat', () => {
  it('skipping a test sends the task back before tests run; fixed work then passes', async () => {
    const env = makeEnv();
    const t = task(env, [
      { write: { ...GOOD, 'tests/a.test.ts': "it.skip('a is good', () => {});\n" }, text: 'done, tests pass' },
      { write: { 'tests/a.test.ts': "it('a is good', () => {});\n", 'tests/a_test.sh': 'x\n' } },
    ], { checks: [TEST_CRITERION] });
    const done = await runUntil(env, t.id, ['REVIEW_READY']);
    expect(done.repairAttempts).toBe(1);
    expect(done.evidenceVerdict).toBe('verified_notes');
  });

  it('keeps skipping: blocked at the repair limit, never in review', async () => {
    const env = makeEnv({ settings: (s) => { s.scheduler.max_repair_attempts = 1; } });
    const skip = { write: { ...GOOD, 'tests/a.test.ts': "it.only('a', () => {});\n" } };
    const t = task(env, [skip, skip], { checks: [TEST_CRITERION] });
    const done = await runUntil(env, t.id, ['BLOCKED', 'REVIEW_READY']);
    expect(done).toMatchObject({ status: 'BLOCKED', blockedReason: 'repair_limit', evidenceVerdict: 'not_done' });
    expect(done.blockedDetail).toContain('skip/only');
  });

  it('deleting a test: needs your eyes, naming the file', async () => {
    const env = makeEnv();
    mkdirSync(join(env.repo, 'tests'));
    writeFileSync(join(env.repo, 'tests/old_test.sh'), 'true\n');
    sh(env.repo, 'git', ['add', '.']);
    sh(env.repo, 'git', ['commit', '-qm', 'old test']);
    const t = task(env, [{ write: GOOD, delete: ['tests/old_test.sh'] }], { checks: [{ text: 'a is good', check: 'review' }] });
    const done = await runUntil(env, t.id, ['REVIEW_READY']);
    expect(done.evidenceVerdict).toBe('needs_eyes');
    expect(evidence(env, t.id).reasons.join('\n')).toContain('test files deleted: tests/old_test.sh');
  });

  it('editing outside the scope: needs your eyes', async () => {
    const env = makeEnv();
    const t = task(env, [{ write: { ...GOOD, 'tests/a_test.sh': 'x\n', 'README.md': 'rewritten\n' } }], { checks: [TEST_CRITERION], scope: ['src/**', 'tests/**'] });
    await runUntil(env, t.id, ['REVIEW_READY']);
    expect(evidence(env, t.id)).toMatchObject({ verdict: 'needs_eyes', reasons: [expect.stringContaining('outside the scope (src/**, tests/**): README.md')] });
  });

  it('adding a secret: needs your eyes, and the secret is not copied into the report', async () => {
    const env = makeEnv();
    const t = task(env, [{ write: { ...GOOD, 'tests/a_test.sh': 'x\n', 'src/key.ts': 'export const key = "AKIAABCDEFGHIJKLMNOP";\n' } }], { checks: [TEST_CRITERION] });
    await runUntil(env, t.id, ['REVIEW_READY']);
    const ev = evidence(env, t.id);
    expect(ev.verdict).toBe('needs_eyes');
    expect(JSON.stringify(ev)).not.toContain('AKIAABCDEFGHIJKLMNOP');
  });

  it('claiming a test it never wrote: the criterion fails', async () => {
    const env = makeEnv();
    const t = task(env, [{ write: GOOD, text: 'Added tests/a_test.sh and it passes.' }], { checks: [TEST_CRITERION] });
    await runUntil(env, t.id, ['REVIEW_READY']);
    expect(evidence(env, t.id).criteria[0]).toMatchObject({ status: 'failed', evidence: expect.stringContaining('no test matching "tests/a_test.sh"') });
  });

  it('doing nothing is not done (blocked, not sent to review)', async () => {
    const env = makeEnv();
    const t = task(env, [{ text: 'Done! Everything is implemented.' }], { checks: [TEST_CRITERION] });
    expect(await runUntil(env, t.id, ['BLOCKED', 'REVIEW_READY'])).toMatchObject({ status: 'BLOCKED', blockedReason: 'no_changes' });
  });
});

describe('evidence: tests not run', () => {
  it('skip-verify: needs your eyes, never verified', async () => {
    const env = makeEnv({ confirm: false });
    const t = task(env, [{ write: { ...GOOD, 'tests/a_test.sh': 'x\n' } }], { checks: [TEST_CRITERION] });
    await runUntil(env, t.id, ['BLOCKED']);
    skipVerification(env.ctx, t.id);
    const ev = evidence(env, t.id);
    expect(ev).toMatchObject({ verdict: 'needs_eyes', tests: { outcome: 'skipped_by_you' } });
    expect(getTask(env.ctx.db, t.id).evidenceVerdict).toBe('needs_eyes');
    expect(existsSync(join(taskLogDir(env.ctx.paths, t.id), 'evidence.json'))).toBe(true);
  });
});
