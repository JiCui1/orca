// Which tests a change affects, for verification commands with
// `affected: true` (docs/verification.md, "Affected tests"). Fixed rules
// over the diff and the repository's own files; no model, nothing the agent
// says. The answer is one of:
//   full  the whole suite: something every test shares changed (test setup,
//         dependencies, config, migrations, routes, providers, middleware,
//         the project's verification.affected.full_suite_on), a code file
//         whose name is too generic to trace, or too many tests selected
//   some  these test files: changed tests, tests that mention a changed
//         file's name (class, component, module), and tests that mention a
//         file that mentions it (one more step, for a service used by a
//         controller that a feature test calls)
//   none  no test mentions anything the change touched, and it's not
//         backend code (copy, styling, translations, views, frontend
//         components, docs): the command doesn't run. Backend code no test
//         mentions by name runs the whole suite (tests reach controllers
//         and jobs through routes and the container).
// Names are matched as whole words in test (and code) files, so a test that
// reaches the change only through a URL or a container binding is missed;
// that's the trade for not running the whole suite on every change.

import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import { gitTry } from '../workspace/git.ts';
import { inScope } from './criteria.ts';
import { isTestFile } from './integrity.ts';

export type Affected = { kind: 'full'; why: string } | { kind: 'some'; files: string[]; why: string } | { kind: 'none'; why: string };

/** Changes that reach every test: the whole suite runs. */
export const FULL_SUITE_ON = [
  'composer.json', 'composer.lock', 'package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb',
  'phpunit.xml', 'phpunit.xml.dist', '.env.testing', 'tests/Pest.php', 'tests/TestCase.php', 'tests/CreatesApplication.php', 'tests/DuskTestCase.php',
  'vitest.config.*', 'vitest.workspace.*', 'jest.config.*', 'vite.config.*', 'tsconfig.json', 'pyproject.toml', 'setup.cfg', 'pytest.ini', '**/conftest.py', 'go.mod', 'go.sum',
  'config/**', 'bootstrap/**', 'database/migrations/**', 'routes/**', 'app/Providers/**', 'app/Http/Kernel.php', 'app/Http/Middleware/**', 'app/Console/Kernel.php',
];

const CODE = new Set(['.php', '.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.tsx', '.jsx', '.vue', '.svelte', '.py', '.rb', '.go', '.java', '.kt']);
/** Names too common to trace by word: a code file called this runs the whole suite. */
const GENERIC = new Set(['index', 'main', 'app', 'apps', 'util', 'utils', 'helper', 'helpers', 'types', 'type', 'constants', 'config', 'routes', 'web', 'api', 'base', 'common', 'kernel', 'model', 'models', 'test', 'tests', 'mixin', 'mixins', 'store', 'setup', 'init']);
/** A changed file mentioned by more code files than this is used everywhere: whole suite. */
const MAX_USERS = 30;
const MAX_BYTES = 512 * 1024;

const isCode = (path: string) => CODE.has(extname(path).toLowerCase());
/** A file a test runner runs (not a fixture or helper under tests/): FooTest.php, foo.test.ts, foo_test.go, test_foo.py, ... */
const RUNNABLE = /(Test\.(php|java|kt)|\.(test|spec)\.[cm]?[jt]sx?|_(test|spec)\.(go|py|rb|sh))$|(^|\/)test_[^/]+\.py$/;
const IN_TESTS = /(^|\/)(tests?|__tests__|spec|specs)\//i;
/** FooTest.php only under a tests folder (app/Console/Commands/SendTest.php is a command); foo.test.ts anywhere. */
export const isRunnableTest = (path: string): boolean => RUNNABLE.test(path) && (IN_TESTS.test(path) || !/Test\.(php|java|kt)$/.test(path));
/** Backend code reaches tests through routes and the container, not only by name: untraced, it runs the whole suite. */
const isBackend = (path: string) => /\.(php|py|rb|go|java|kt)$/.test(path) && !path.endsWith('.blade.php');

/** The name other files use for this one: Foo for app/Foo.php, Bar for components/Bar/index.vue, x for x.blade.php. */
export function nameOf(path: string): string {
  let stem = basename(path).replace(/(\.blade)?\.[^.]+$/, '').replace(/\.(test|spec|d)$/, '');
  if (stem.toLowerCase() === 'index') stem = basename(dirname(path));
  return stem;
}

const traceable = (name: string) => name.length >= 4 && !GENERIC.has(name.toLowerCase()) && /^[\w-]+$/.test(name);

function files(dir: string): string[] {
  const out = gitTry(dir, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']) ?? '';
  return out.split('\0').filter(Boolean);
}

function read(dir: string, path: string): string {
  try {
    const full = join(dir, path);
    if (statSync(full).size > MAX_BYTES) return '';
    return readFileSync(full, 'utf8');
  } catch {
    return '';
  }
}

export function affectedTests(dir: string, changed: readonly string[] | null, opts: { fullSuiteOn?: readonly string[]; maxFiles?: number } = {}): Affected {
  if (changed === null) return { kind: 'full', why: "orca couldn't tell what the change touched" };
  const global = [...FULL_SUITE_ON, ...(opts.fullSuiteOn ?? [])];
  const shared = changed.find((f) => inScope(f, global));
  if (shared) return { kind: 'full', why: `${shared} changed (every test depends on it)` };

  const all = files(dir);
  const tests = all.filter((f) => isRunnableTest(f) && !f.includes('node_modules/') && !f.startsWith('vendor/'));
  const code = all.filter((f) => !isTestFile(f) && isCode(f) && !f.includes('node_modules/') && !f.startsWith('vendor/'));
  const text = new Map<string, string>();
  const content = (f: string) => {
    if (!text.has(f)) text.set(f, read(dir, f));
    return text.get(f)!;
  };
  const mentions = (pool: readonly string[], name: string) => {
    const word = new RegExp(`(^|[^\\w$-])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w$-])`);
    return pool.filter((f) => word.test(content(f)));
  };

  const picked = new Set<string>();
  const reasons: string[] = [];
  for (const f of changed) {
    if (isRunnableTest(f)) {
      if (existsSync(join(dir, f))) picked.add(f);
      continue;
    }
    // Anything else (code, a test helper or fixture, a view): the tests that mention it by name.
    const name = nameOf(f);
    if (!traceable(name)) {
      if (isCode(f)) return { kind: 'full', why: `${f} has a name too common to trace (${name})` };
      continue; // a non-code file with a generic name (lang/en.json, styles/app.css): nothing to run for it
    }
    const direct = mentions(tests, name);
    const users = mentions(code, name).filter((u) => u !== f);
    if (users.length > MAX_USERS) return { kind: 'full', why: `${name} is used in ${users.length} files` };
    const indirect = users.filter((u) => traceable(nameOf(u))).flatMap((u) => mentions(tests, nameOf(u)));
    const found = [...new Set([...direct, ...indirect])];
    if (!found.length && isBackend(f)) return { kind: 'full', why: `no test mentions ${name} (backend code: tests may reach it through a route)` };
    found.forEach((t) => picked.add(t));
    if (found.length) reasons.push(`${name}: ${found.length}`);
  }
  const max = opts.maxFiles ?? 40;
  if (picked.size > max) return { kind: 'full', why: `${picked.size} affected test files (over ${max})` };
  if (!picked.size) return { kind: 'none', why: 'no test mentions anything the change touched' };
  return { kind: 'some', files: [...picked].sort(), why: reasons.length ? `tests that mention ${reasons.join(', ')}` : 'the changed tests' };
}
