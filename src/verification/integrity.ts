// Fixed-rule checks on what an agent changed (docs/verification.md): did it
// do anything, did it weaken tests, stay in scope, touch sensitive files or
// add secrets? Pure functions over the diff: no model, no commands.
//   stop  -> verdict not_done (sent back to the agent)
//   block -> verdict at best needs_eyes
//   warn  -> verdict at best verified_notes

import type { FileChange, TaskDiff } from './diff.ts';
import { inScope } from './criteria.ts';

export type Severity = 'stop' | 'block' | 'warn';

export interface IntegrityFinding {
  id: string;
  severity: Severity;
  title: string;
  files: string[];
  /** Up to a few offending lines, for the report. */
  lines?: string[];
}

/** Test files across the stacks orca sees (PHP, JS/TS, Python, Go, Ruby, Java/Kotlin). */
export function isTestFile(path: string): boolean {
  return (
    /(^|\/)(tests?|__tests__|spec|specs)\//i.test(path) ||
    /\.(test|spec)\.[cm]?[jt]sx?$/i.test(path) ||
    /Test\.(php|java|kt)$/.test(path) ||
    /_(test|spec)\.(go|py|rb)$/.test(path) ||
    /(^|\/)test_[^/]+\.py$/.test(path)
  );
}

const SKIP_MARKERS: RegExp[] = [
  /\b(?:it|test|describe|context|suite)\.(?:skip|only|todo)\s*\(/,
  /(?<![.\w$])(?:xit|xdescribe|xtest|fit|fdescribe)\s*\(/,
  /markTestSkipped|markTestIncomplete|->skip\s*\(|#\[Skip|@group\s+skip|\$this->skip/,
  /@pytest\.mark\.(?:skip|xfail)|pytest\.skip\s*\(|@unittest\.skip|self\.skipTest\s*\(/,
  /\bt\.Skip(?:f|Now)?\s*\(/,
  /@Disabled\b|@Ignore\b/,
];

const ASSERTION = /\b(?:expect|assert\w*|should)\s*\(|->assert\w*\s*\(|self\.assert\w*\s*\(|\$this->assert\w*\s*\(|\bassert\s+\S/;

const SUPPRESSIONS = /eslint-disable|@ts-ignore|@ts-expect-error|@ts-nocheck|#\s*type:\s*ignore|#\s*noqa|@phpstan-ignore|@psalm-suppress|\/\/\s*nolint|@SuppressWarnings|biome-ignore|oxlint-ignore/;

const PLACEHOLDER = /\b(?:TODO|FIXME|XXX|HACK)\b|not implemented|throw new Error\(['"`]TODO|raise NotImplementedError|pass\s*#\s*TODO/i;

const SECRET: RegExp[] = [
  /AKIA[0-9A-Z]{16}/,
  /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/,
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/,
  /\bgh[pousr]_[A-Za-z0-9]{30,}/,
  /\bxox[abpr]-[A-Za-z0-9-]{10,}/,
  /\bAIza[0-9A-Za-z_-]{35}\b/,
  /(?:password|passwd|secret|api[_-]?key|token)\s*[:=]\s*['"][^'"\s]{12,}['"]/i,
];

const SENSITIVE: { id: string; title: string; test: RegExp }[] = [
  { id: 'dependencies', title: 'dependencies or lockfiles changed', test: /(^|\/)(package(-lock)?\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|composer\.(json|lock)|requirements[^/]*\.txt|pyproject\.toml|uv\.lock|poetry\.lock|Pipfile(\.lock)?|go\.(mod|sum)|Gemfile(\.lock)?|Cargo\.(toml|lock))$/ },
  { id: 'migrations', title: 'database migrations changed', test: /(^|\/)migrations?\/|(^|\/)database\/migrations\// },
  { id: 'config', title: 'environment or config files changed', test: /(^|\/)\.env(\.|$)|(^|\/)config\/[^/]+\.(php|ya?ml|json|js|ts)$|(^|\/)settings\.py$/ },
  { id: 'ci', title: 'CI or deploy files changed', test: /(^|\/)\.github\/|(^|\/)\.gitlab-ci\.yml$|(^|\/)bitbucket-pipelines\.yml$|(^|\/)Dockerfile$|(^|\/)docker-compose[^/]*\.ya?ml$|(^|\/)\.circleci\// },
  { id: 'snapshots', title: 'test snapshots changed', test: /__snapshots__\/|\.snap$/ },
];

/** A diff this big is flagged for a closer look. */
export const LARGE_DIFF_LINES = 1500;

const sample = (lines: string[]): string[] => lines.slice(0, 3).map((l) => l.trim().slice(0, 160));

function linesMatching(files: FileChange[], pick: (f: FileChange) => string[], re: RegExp | RegExp[]): { files: string[]; lines: string[] } {
  const res = Array.isArray(re) ? re : [re];
  const hitFiles: string[] = [];
  const hitLines: string[] = [];
  for (const f of files) {
    const hits = pick(f).filter((l) => res.some((r) => r.test(l)));
    if (hits.length) {
      hitFiles.push(f.path);
      hitLines.push(...hits);
    }
  }
  return { files: hitFiles, lines: sample(hitLines) };
}

export function integrityChecks(diff: TaskDiff, opts: { scope?: readonly string[] } = {}): IntegrityFinding[] {
  const out: IntegrityFinding[] = [];
  const add = (f: IntegrityFinding) => out.push(f);
  const files = diff.files;
  if (!diff.files.length) {
    add({ id: 'empty', severity: 'stop', title: 'no changes: the agent changed no files', files: [] });
    return out;
  }
  const tests = files.filter((f) => isTestFile(f.path));

  const skips = linesMatching(tests, (f) => f.added, SKIP_MARKERS);
  if (skips.files.length) add({ id: 'tests-skipped', severity: 'stop', title: 'tests skipped or focused (skip/only markers added)', ...skips });

  const deleted = tests.filter((f) => f.status === 'D').map((f) => f.path);
  if (deleted.length) add({ id: 'tests-deleted', severity: 'block', title: 'test files deleted', files: deleted });

  const scope = opts.scope ?? [];
  if (scope.length) {
    const outside = diff.files.map((f) => f.path).filter((p) => !inScope(p, scope));
    if (outside.length) add({ id: 'out-of-scope', severity: 'block', title: `files changed outside the scope (${scope.join(', ')})`, files: outside });
  }

  const secrets = linesMatching(files, (f) => f.added, SECRET);
  if (secrets.files.length) add({ id: 'secret', severity: 'block', title: 'something that looks like a secret was added', files: secrets.files, lines: secrets.lines.map(() => '(hidden)') });

  const removedAsserts = tests.reduce((n, f) => n + f.removed.filter((l) => ASSERTION.test(l)).length, 0);
  const addedAsserts = tests.reduce((n, f) => n + f.added.filter((l) => ASSERTION.test(l)).length, 0);
  if (removedAsserts > addedAsserts) {
    const which = tests.filter((f) => f.removed.some((l) => ASSERTION.test(l))).map((f) => f.path);
    add({ id: 'assertions-removed', severity: 'warn', title: `more assertions removed than added in tests (${removedAsserts} removed, ${addedAsserts} added)`, files: which });
  }

  const supp = linesMatching(files, (f) => f.added, SUPPRESSIONS);
  if (supp.files.length) add({ id: 'suppressions', severity: 'warn', title: 'lint or type checks silenced (ignore comments added)', ...supp });

  for (const s of SENSITIVE) {
    const hit = diff.files.filter((f) => s.test.test(f.path)).map((f) => f.path);
    if (hit.length) add({ id: s.id, severity: 'warn', title: s.title, files: hit });
  }

  const placeholders = linesMatching(files.filter((f) => !isTestFile(f.path)), (f) => f.added, PLACEHOLDER);
  if (placeholders.files.length) add({ id: 'placeholders', severity: 'warn', title: 'TODO / placeholder code added', ...placeholders });

  if (diff.insertions + diff.deletions > LARGE_DIFF_LINES) {
    add({ id: 'large', severity: 'warn', title: `large change (${diff.insertions}+ ${diff.deletions}-): review closely`, files: [] });
  }
  return out;
}
