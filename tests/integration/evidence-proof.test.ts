// Step 2 of docs/verification.md: before/after test runs. A test criterion
// is proven only when its test fails on the starting code and passes on the
// agent's; a baseline run tells old failures apart; flaky runs are reported.

import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { confirmTests } from '../../src/actions/projects.ts';
import { createTask } from '../../src/actions/tasks.ts';
import { taskLogDir } from '../../src/config/paths.ts';
import type { FakeTurn } from '../../src/runners/fake.ts';
import type { Criterion } from '../../src/verification/criteria.ts';
import { readEvidence } from '../../src/verification/evidence.ts';
import { workingTreeHash } from '../../src/workspace/git.ts';
import { editProject, makeEnv, runUntil, sh, type TestEnv } from '../helpers.ts';

// Every tests/*_test.sh must pass.
const RUN_TESTS = 'for f in tests/*_test.sh; do [ -e "$f" ] || continue; sh "$f" || exit 1; done';
const CRITERION: Criterion = { text: 'a.txt is good', check: 'test', test: 'tests/a_test.sh' };
const GOOD = { 'src/a.txt': 'good\n' };

function env(extra: string[] = []): TestEnv {
  const e = makeEnv();
  editProject(e, (cfg) => (cfg.verification.commands = [...extra, RUN_TESTS]));
  confirmTests(e.ctx, 'demo');
  return e;
}

function task(e: TestEnv, turns: FakeTurn[], checks: Criterion[] = [CRITERION]) {
  const description = `Do it.\n\`\`\`fake-agent\n${JSON.stringify(turns)}\n\`\`\``;
  return createTask(e.ctx, { project: 'demo', title: 'make a good', description, agent: 'fake', checks });
}

const evidence = (e: TestEnv, id: number) => readEvidence(taskLogDir(e.ctx.paths, id))!;

function commitToRepo(e: TestEnv, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(join(e.repo, rel, '..'), { recursive: true });
    writeFileSync(join(e.repo, rel), content);
  }
  sh(e.repo, 'git', ['add', '.']);
  sh(e.repo, 'git', ['commit', '-qm', 'setup']);
}

describe('before/after proof', () => {
  it('a test that fails without the change and passes with it: proven, verified', async () => {
    const e = env();
    const t = task(e, [{ write: { ...GOOD, 'tests/a_test.sh': 'grep -q good src/a.txt\n' } }]);
    const done = await runUntil(e, t.id, ['REVIEW_READY']);
    const ev = evidence(e, t.id);
    expect(ev.criteria[0]).toMatchObject({ status: 'proven', evidence: expect.stringContaining('fails without the change') });
    expect(ev.proof?.map((p) => [p.label, p.outcome])).toEqual([['baseline', 'passed'], ['1', 'failed']]);
    expect(ev.verdict).toBe('verified');
    // The task's own worktree was never touched, and the temporary checkout is gone.
    expect(workingTreeHash(done.workspacePath!)).toBe(done.verifiedTree);
    expect(readdirSync(join(e.root, 'workspaces', 'demo')).filter((d) => d.startsWith('.orca-check'))).toEqual([]);
    expect(sh(e.repo, 'git', ['worktree', 'list'])).not.toContain('.orca-check');
  });

  it("a test that passes even without the change proves nothing: needs your eyes", async () => {
    const e = env();
    const t = task(e, [{ write: { ...GOOD, 'tests/a_test.sh': 'true\n' } }]);
    await runUntil(e, t.id, ['REVIEW_READY']);
    const ev = evidence(e, t.id);
    expect(ev.criteria[0]).toMatchObject({ status: 'unchecked', evidence: expect.stringContaining('passes even without the code change') });
    expect(ev.verdict).toBe('needs_eyes');
  });

  it('tests already failing on the starting code: not provable, verified with notes; baseline cached per starting tree', async () => {
    const e = env();
    commitToRepo(e, { 'tests/old_test.sh': 'grep -q good src/a.txt\n' }); // fails until src/a.txt is good
    const t = task(e, [{ write: { ...GOOD, 'tests/a_test.sh': 'grep -q good src/a.txt\n' } }]);
    await runUntil(e, t.id, ['REVIEW_READY']);
    const ev = evidence(e, t.id);
    expect(ev.criteria[0]).toMatchObject({ status: 'supported', evidence: expect.stringContaining('already fail on the starting code') });
    expect(ev.verdict).toBe('verified_notes');

    const t2 = task(e, [{ write: { ...GOOD, 'tests/a_test.sh': 'grep -q good src/a.txt\n' } }]);
    await runUntil(e, t2.id, ['REVIEW_READY']);
    expect(evidence(e, t2.id).proof?.[0]).toMatchObject({ label: 'baseline', outcome: 'failed', detail: 'cached' });
  });

  it('a flaky command passes on re-run and is reported, not hidden', async () => {
    const e = makeEnv();
    const marker = join(e.root, 'flaky-once');
    editProject(e, (cfg) => (cfg.verification.commands = [`[ -e '${marker}' ] || { touch '${marker}'; exit 1; }`, 'sh check.sh']));
    confirmTests(e.ctx, 'demo');
    const t = task(e, [{ write: GOOD }], [{ text: 'a is good', check: 'review' }]);
    await runUntil(e, t.id, ['REVIEW_READY']);
    const ev = evidence(e, t.id);
    expect(ev.tests.flaky).toEqual([expect.stringContaining('flaky-once')]);
    expect(existsSync(marker)).toBe(true);
  });

  it('can be turned off per project (evidence.before_after: 0)', async () => {
    const e = env();
    editProject(e, (cfg) => (cfg.evidence.before_after = 0));
    const t = task(e, [{ write: { ...GOOD, 'tests/a_test.sh': 'grep -q good src/a.txt\n' } }]);
    await runUntil(e, t.id, ['REVIEW_READY']);
    const ev = evidence(e, t.id);
    expect(ev.proof).toBeUndefined();
    expect(ev).toMatchObject({ verdict: 'verified_notes', criteria: [{ status: 'supported' }] });
  });
});

describe('affected tests only (verification command affected: true)', () => {
  // Runs the test files it's given, or every one; the repository has an unrelated broken test.
  const RUNNER = 'if [ $# -gt 0 ]; then for f in "$@"; do sh "$f" || exit 1; done; else for f in tests/*_test.sh; do sh "$f" || exit 1; done; fi\n';
  function affectedEnv(): TestEnv {
    const e = makeEnv();
    commitToRepo(e, { 'run.sh': RUNNER, 'tests/other_test.sh': 'exit 1\n' });
    editProject(e, (cfg) => (cfg.verification.commands = [{ run: 'sh run.sh', affected: true }]));
    confirmTests(e.ctx, 'demo');
    return e;
  }

  it("the agent's new test runs (and is proven before/after); the unrelated suite doesn't", async () => {
    const e = affectedEnv();
    const t = task(e, [{ write: { ...GOOD, 'tests/a_test.sh': 'grep -q good src/a.txt\n' } }]);
    await runUntil(e, t.id, ['REVIEW_READY', 'BLOCKED', 'FAILED']);
    const ev = evidence(e, t.id);
    expect(ev.tests.commands.map((c) => c.command)).toEqual(['sh run.sh (1 affected test file)']);
    expect(ev.criteria[0]!.status).toBe('proven');
    expect(ev.verdict).toBe('verified');
  });

  it('a copy change no test mentions: the command is skipped with the reason', async () => {
    const e = affectedEnv();
    const t = task(e, [{ write: { 'src/terms.txt': 'Monday to Friday, 8:30am to 5:00pm\n' } }], [{ text: 'the hours read 5:00pm', check: 'review' }]);
    await runUntil(e, t.id, ['REVIEW_READY', 'BLOCKED', 'FAILED']);
    expect(evidence(e, t.id).tests.skipped).toEqual([{ command: 'sh run.sh', reason: 'no test mentions anything the change touched' }]);
  });
});
