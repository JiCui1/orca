import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// The fixed rules behind the evidence verdict (docs/verification.md):
// integrity checks on a diff, per-criterion status, and the verdict.

import { describe, expect, it } from 'vitest';
import { criteriaColumns, inScope, parseCheckArg, renderCriteria, taskCriteria } from '../../src/verification/criteria.ts';
import type { FileChange, TaskDiff } from '../../src/verification/diff.ts';
import { judgeCriteria, type TestRun, verdictOf } from '../../src/verification/evidence.ts';
import { integrityChecks, isTestFile } from '../../src/verification/integrity.ts';

const file = (path: string, added: string[] = [], removed: string[] = [], status: FileChange['status'] = 'M'): FileChange => ({ path, status, added, removed, binary: false });
const diff = (...files: FileChange[]): TaskDiff => ({ from: 'a', to: 'b', files, insertions: files.reduce((n, f) => n + f.added.length, 0), deletions: files.reduce((n, f) => n + f.removed.length, 0) });
const ids = (d: TaskDiff, scope?: string[]) => integrityChecks(d, { scope }).map((f) => `${f.severity}:${f.id}`);
const passed: TestRun = { outcome: 'passed', commands: [{ command: 'npm test', status: 'passed', exitCode: 0, log: '' }] };

describe('integrity checks', () => {
  it('recognizes test files across stacks', () => {
    for (const p of ['tests/Feature/FooTest.php', 'src/a.test.ts', 'app/__tests__/x.js', 'pkg/x_test.go', 'tests/test_x.py', 'spec/models/user_spec.rb']) expect(isTestFile(p)).toBe(true);
    for (const p of ['src/a.ts', 'app/Http/TestController.php', 'contest.py']) expect(isTestFile(p)).toBe(false);
  });

  it('stops on an empty change and on skipped or focused tests', () => {
    expect(ids(diff())).toEqual(['stop:empty']);
    expect(ids(diff(file('src/a.ts', ['x']), file('src/a.test.ts', ["it.skip('works', () => {"])))).toContain('stop:tests-skipped');
    expect(ids(diff(file('tests/FooTest.php', ['        $this->markTestSkipped("later");'])))).toContain('stop:tests-skipped');
    expect(ids(diff(file('tests/test_x.py', ['@pytest.mark.skip(reason="flaky")'])))).toContain('stop:tests-skipped');
    expect(ids(diff(file('src/a.test.ts', ["it.only('works', () => {"])))).toContain('stop:tests-skipped');
    // skip markers outside tests, or removed, are fine
    expect(ids(diff(file('src/a.ts', ['const it = { skip: () => 1 }; it.skip();'])))).not.toContain('stop:tests-skipped');
    expect(ids(diff(file('tests/test_model.py', ['model.fit(x, y)', 'self.fit(data)'])))).not.toContain('stop:tests-skipped');
    expect(ids(diff(file('spec/a.spec.js', ["fit('focused', () => {})"])))).toContain('stop:tests-skipped');
  });

  it('blocks deleted tests, out-of-scope files and secrets', () => {
    expect(ids(diff(file('src/a.ts', ['x']), file('tests/old.test.ts', [], ['it()'], 'D')))).toContain('block:tests-deleted');
    expect(ids(diff(file('app/Billing/Invoice.php', ['x']), file('README.md', ['y'])), ['app/Billing/**'])).toContain('block:out-of-scope');
    expect(ids(diff(file('app/Billing/Invoice.php', ['x']), file('tests/Billing/InvoiceTest.php', ['y'])), ['app/Billing', 'tests/Billing/**'])).not.toContain('block:out-of-scope');
    const secret = integrityChecks(diff(file('src/config.ts', ['const key = "AKIAABCDEFGHIJKLMNOP";'])));
    expect(secret.map((f) => f.id)).toContain('secret');
    expect(secret.find((f) => f.id === 'secret')?.lines).toEqual(['(hidden)']); // never echoed into reports
  });

  it('warns about removed assertions, silenced checks and sensitive files', () => {
    const found = ids(diff(
      file('tests/a.test.ts', [], ['expect(x).toBe(1);', 'expect(y).toBe(2);']),
      file('src/a.ts', ['// eslint-disable-next-line', '// TODO: handle errors']),
      file('package-lock.json', ['x']),
      file('database/migrations/2026_01_01_create_x.php', ['x'], [], 'A'),
      file('.env.example', ['X=1']),
    ));
    expect(found).toEqual(expect.arrayContaining(['warn:assertions-removed', 'warn:suppressions', 'warn:dependencies', 'warn:migrations', 'warn:config', 'warn:placeholders']));
    expect(found.some((x) => x.startsWith('stop') || x.startsWith('block'))).toBe(false);
  });
});

describe('criteria and verdict', () => {
  it('parses CLI checks and keeps plain-text criteria as manual', () => {
    expect(parseCheckArg('test:tests/InvoiceTest.php totals include tax')).toEqual({ text: 'totals include tax', check: 'test', test: 'tests/InvoiceTest.php' });
    expect(parseCheckArg('review: uses the existing Money helper')).toEqual({ text: 'uses the existing Money helper', check: 'review' });
    expect(parseCheckArg('looks right on mobile')).toEqual({ text: 'looks right on mobile', check: 'manual' });
    expect(parseCheckArg('smoke:homepage renders the banner')).toEqual({ text: 'renders the banner', check: 'smoke', smoke: 'homepage' });
    expect(() => criteriaColumns({ checks: [{ text: 'page renders', check: 'smoke' }] })).toThrow(/smoke check: name it/);
    expect(taskCriteria({ criteriaJson: null, acceptanceCriteria: '- first\n2. second\n\n' })).toEqual([{ text: 'first', check: 'manual' }, { text: 'second', check: 'manual' }]);
    expect(() => criteriaColumns({ checks: [{ text: 'x works', check: 'test' }] })).toThrow(/name the test/);
    expect(() => criteriaColumns({ scope: ['../other/**'] })).toThrow(/invalid scope/);
    expect(renderCriteria([{ text: 'a', check: 'test', test: 't.php' }, { text: 'b', check: 'manual' }])).toBe('1. [test: t.php] a\n2. [human checks] b');
    expect(inScope('app/Billing/x/y.php', ['app/Billing'])).toBe(true);
  });

  it('verified only when every criterion has machine evidence and nothing is flagged', () => {
    const d = diff(file('src/tax.ts', ['x']), file('tests/tax.test.ts', ["it('adds tax', () => expect(tax(1)).toBe(1.13));"], [], 'A'));
    const crit = judgeCriteria([{ text: 'adds tax', check: 'test', test: 'tests/tax.test.ts' }], d, passed);
    expect(crit[0]?.status).toBe('supported');
    // supported (changed + passing) is a note; only proven (fails before, passes after) is verified
    expect(verdictOf(crit, integrityChecks(d), passed)).toMatchObject({ verdict: 'verified_notes', reasons: [expect.stringContaining('not shown failing')] });
    const proven = crit.map((c) => ({ ...c, status: 'proven' as const }));
    expect(verdictOf(proven, integrityChecks(d), passed).verdict).toBe('verified');

    // the named test wasn't touched
    const missing = judgeCriteria([{ text: 'adds tax', check: 'test', test: 'tests/other.test.ts' }], d, passed);
    expect(missing[0]?.status).toBe('failed');
    expect(verdictOf(missing, [], passed)).toMatchObject({ verdict: 'needs_eyes', reasons: [expect.stringContaining('no test matching')] });

    // tests not run: never verified
    const skipped: TestRun = { outcome: 'skipped_by_you', commands: [] };
    expect(verdictOf(judgeCriteria([{ text: 'adds tax', check: 'test', test: 'tests/tax.test.ts' }], d, skipped), [], skipped).verdict).toBe('needs_eyes');

    // manual / review criteria and no criteria at all need a human
    expect(verdictOf(judgeCriteria([{ text: 'looks right', check: 'manual' }], d, passed), [], passed).verdict).toBe('needs_eyes');
    expect(verdictOf(judgeCriteria([{ text: 'clean code', check: 'review' }], d, passed), [], passed).verdict).toBe('needs_eyes');
    expect(verdictOf([], [], passed).reasons).toEqual([expect.stringContaining('no acceptance criteria')]);

    // warnings: verified with notes; stops: not done
    const warn = integrityChecks(diff(file('src/tax.ts', ['x']), file('tests/tax.test.ts', ['y']), file('package.json', ['z'])));
    expect(verdictOf(proven, warn, passed).verdict).toBe('verified_notes');
    expect(verdictOf(proven, [], { ...passed, flaky: ['sh check.sh'] }).reasons).toEqual([expect.stringContaining('flaky')]);
    expect(verdictOf(proven, integrityChecks(diff()), passed).verdict).toBe('not_done');
  });
});

describe('reviewer answers', () => {
  it('reads the last json block and drops malformed items', async () => {
    const { parseReview, citedFile } = await import('../../src/verification/review.ts');
    const text = 'Thinking...\n```json\n{"criteria": []}\n```\nFinal:\n```json\n{"criteria": [{"n": 1, "verdict": "met", "where": "a.ts:3"}, {"n": "x", "verdict": "met"}, {"n": 2, "verdict": "maybe"}], "concerns": [{"severity": "critical", "what": "x"}, {"what": 5}]}\n```';
    expect(parseReview(text)).toEqual({ criteria: [{ n: 1, verdict: 'met', where: 'a.ts:3', why: undefined }], concerns: [{ severity: 'low', what: 'x', where: undefined }], notes: { summary: undefined, page: undefined, steps: [], risks: [] }, sources: [] });
    expect(parseReview('no json here')).toBeNull();
    expect(parseReview('```json\n{not json\n```')).toBeNull();
    expect(citedFile('../etc/passwd:1', '/tmp')).toBeNull();
    expect(citedFile('/etc/passwd', '/tmp')).toBeNull();
  });

  it('accepts citations of several places at once (seen from real reviewers)', async () => {
    const { citedFile } = await import('../../src/verification/review.ts');
    const dir = mkdtempSync(join(tmpdir(), 'orca-cite-'));
    mkdirSync(join(dir, 'docs'));
    writeFileSync(join(dir, 'PROGRESS.md'), 'x');
    writeFileSync(join(dir, 'docs/art.md'), 'x');
    expect(citedFile('PROGRESS.md:13-15,172,480', dir)).toBe('PROGRESS.md');
    expect(citedFile('missing.ts:3; docs/art.md:106; PROGRESS.md:2', dir)).toBe('docs/art.md');
    expect(citedFile('`docs/art.md:4`, PROGRESS.md:9', dir)).toBe('docs/art.md');
    expect(citedFile('../etc/passwd:1; /etc/hosts', dir)).toBeNull();
    expect(citedFile('nothing.go:1, other.go:2', dir)).toBeNull();
  });
});

describe('manual checks and empty test runs', () => {
  const review = { text: 'the mailer is wired in', check: 'review' as const, status: 'supported' as const, evidence: 'reviewer cites app.go:12' };
  const manual = { text: 'after deploy, the email arrives', check: 'manual' as const, status: 'unchecked' as const, evidence: 'only you can check this' };

  it("a manual check doesn't hold the verdict: it's a follow-up", async () => {
    const { followUps } = await import('../../src/verification/evidence.ts');
    expect(verdictOf([review, manual], [], passed)).toEqual({ verdict: 'verified', reasons: [] });
    expect(followUps([review, manual])).toEqual(['after deploy, the email arrives']);
  });

  it('only manual checks, or tests that never ran, prove nothing', () => {
    expect(verdictOf([manual], [], passed).reasons).toContain('only manual checks: nothing orca could check itself');
    expect(verdictOf([review], [], { outcome: 'passed', commands: [] }).reasons).toContain('the project has no test commands, so no tests ran');
    // Commands skipped because the change reaches none of their tests (a copy change) are fine.
    expect(verdictOf([review], [], { outcome: 'passed', commands: [], skipped: [{ command: 'npm test', reason: 'no test reaches the change' }] }).verdict).toBe('verified');
  });
});
