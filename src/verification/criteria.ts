// Acceptance criteria with how each one is checked (docs/verification.md):
//   test   - a named test must be added/changed and pass
//   review - the independent reviewer agent checks it (not built yet: unchecked)
//   screenshot - orca opens a page on the project's local site, does a few
//            steps, saves a screenshot and checks text is (not) on it
//            (verification/screenshot.ts; the project opts in)
//   manual - only the human can check it
// Older tasks have plain-text criteria; every line counts as manual.

import { matchesGlob } from 'node:path';

export const CHECK_KINDS = ['test', 'smoke', 'screenshot', 'review', 'manual'] as const;
export type CheckKind = (typeof CHECK_KINDS)[number];

export interface Criterion {
  text: string;
  check: CheckKind;
  /** check "test": the test file (path or glob) or test name that proves it. */
  test?: string;
  /** check "smoke": the name of a smoke check in the project config (evidence.smoke). */
  smoke?: string;
  /** check "screenshot": the page (path on the local site), steps to reach the state, text that must (not) show. */
  page?: string;
  steps?: ScreenshotStep[];
  expect?: string[];
  absent?: string[];
}

/** One browser action before the screenshot: fixed kinds only (no scripts). */
export type ScreenshotStep = { click: string } | { fill: string; value: string } | { select: string; value: string } | { check: string } | { wait: string } | { press: string };
const STEP_KINDS = ['click', 'fill', 'select', 'check', 'wait', 'press'];

/** A screenshot criterion's page and steps, validated (throws). */
function normalizeScreenshot(c: Criterion, n: number): Pick<Criterion, 'page' | 'steps' | 'expect' | 'absent'> {
  const page = c.page?.trim() ?? '';
  if (!/^\/(?!\/)[^\s]*$/.test(page)) throw new Error(`criterion ${n} ("${c.text}") is checked by a screenshot: page must be a path on the local site, like /quote/start`);
  const steps = (c.steps ?? []).slice(0, 30).map((st, i) => {
    const keys = Object.keys(st);
    const kind = keys.find((k) => STEP_KINDS.includes(k));
    const target = kind ? String((st as Record<string, unknown>)[kind] ?? '') : '';
    if (!kind || !target.trim() || /^(js|internal)\s*[:=]/i.test(target.trim())) throw new Error(`criterion ${n}, step ${i + 1}: use one of ${STEP_KINDS.join(', ')} with a selector`);
    return st;
  });
  const texts = (l?: string[]) => (l ?? []).map((t) => t.trim()).filter(Boolean).slice(0, 10);
  return { page, ...(steps.length ? { steps } : {}), ...(texts(c.expect).length ? { expect: texts(c.expect) } : {}), ...(texts(c.absent).length ? { absent: texts(c.absent) } : {}) };
}

/** Validates criteria from the chat agent or the CLI. Throws on nonsense. */
export function normalizeCriteria(list: readonly Criterion[]): Criterion[] {
  return list.map((c, i) => {
    const text = c.text.trim();
    if (!text) throw new Error(`criterion ${i + 1} is empty`);
    if (!CHECK_KINDS.includes(c.check)) throw new Error(`criterion ${i + 1}: check must be ${CHECK_KINDS.join(', ')}`);
    const test = c.test?.trim();
    const smoke = c.smoke?.trim();
    if (c.check === 'test' && !test) throw new Error(`criterion ${i + 1} ("${text}") is checked by a test: name the test file or test`);
    if (c.check === 'smoke' && !smoke) throw new Error(`criterion ${i + 1} ("${text}") is checked by a smoke check: name it (evidence.smoke in the project config)`);
    if (c.check === 'test') return { text, check: c.check, test };
    if (c.check === 'screenshot') return { text, check: c.check, ...normalizeScreenshot(c, i + 1) };
    return c.check === 'smoke' ? { text, check: c.check, smoke } : { text, check: c.check };
  });
}

/** Scope globs: relative paths, no "..". */
export function normalizeScope(globs: readonly string[]): string[] {
  return globs.map((g) => {
    const s = g.trim().replace(/^\.\//, '');
    if (!s || s.startsWith('/') || s.split('/').includes('..')) throw new Error(`invalid scope "${g}": use paths relative to the repository, e.g. app/Billing/**`);
    return s;
  });
}

/** Parses a CLI check like "test:tests/FooTest.php Text", "review:Text" or plain text (manual). */
export function parseCheckArg(arg: string): Criterion {
  const m = /^(test|smoke|review|manual):\s*(.*)$/s.exec(arg.trim());
  if (!m) return { text: arg.trim(), check: 'manual' };
  if (m[1] !== 'test' && m[1] !== 'smoke') return { text: m[2]!.trim(), check: m[1] as CheckKind };
  const [name = '', ...rest] = m[2]!.trim().split(/\s+/);
  return m[1] === 'test' ? { text: rest.join(' ') || `test ${name} passes`, check: 'test', test: name } : { text: rest.join(' ') || `smoke check ${name} passes`, check: 'smoke', smoke: name };
}

/** The criteria of a task: typed ones, else the plain-text lines as manual. */
export function taskCriteria(task: { criteriaJson: string | null; acceptanceCriteria: string }): Criterion[] {
  if (task.criteriaJson) return JSON.parse(task.criteriaJson) as Criterion[];
  return task.acceptanceCriteria
    .split('\n')
    .map((l) => l.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, '').trim())
    .filter(Boolean)
    .map((text) => ({ text, check: 'manual' as const }));
}

export function taskScope(task: { scopeJson: string | null }): string[] {
  return task.scopeJson ? (JSON.parse(task.scopeJson) as string[]) : [];
}

const LABEL: Record<CheckKind, string> = { test: 'test', smoke: 'smoke', screenshot: 'screenshot', review: 'reviewer checks', manual: 'human checks' };

/** Plain text for the prompt, search and display: "1. [test: tests/FooTest.php] text". */
export function renderCriteria(list: readonly Criterion[]): string {
  const tag = (c: Criterion) => (c.check === 'test' ? `test: ${c.test}` : c.check === 'smoke' ? `smoke check: ${c.smoke}` : c.check === 'screenshot' ? `screenshot: ${c.page}` : LABEL[c.check]);
  return list.map((c, i) => `${i + 1}. [${tag(c)}] ${c.text}`).join('\n');
}

export const inScope = (path: string, scope: readonly string[]): boolean =>
  scope.some((g) => path === g || path.startsWith(g.endsWith('/') ? g : `${g}/`) || matchesGlob(path, g));

/** Task columns for criteria given at creation: typed checks win over plain text. */
export function criteriaColumns(opts: { checks?: readonly Criterion[]; scope?: readonly string[]; text?: string }): { acceptanceCriteria?: string; criteriaJson?: string; scopeJson?: string } {
  const checks = opts.checks?.length ? normalizeCriteria(opts.checks) : null;
  const scope = opts.scope?.length ? normalizeScope(opts.scope) : null;
  return {
    acceptanceCriteria: checks ? [opts.text?.trim(), renderCriteria(checks)].filter(Boolean).join('\n') : opts.text,
    criteriaJson: checks ? JSON.stringify(checks) : undefined,
    scopeJson: scope ? JSON.stringify(scope) : undefined,
  };
}
