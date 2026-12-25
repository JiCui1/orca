// The evidence report for a task (docs/verification.md): what orca itself
// checked, per criterion and overall, tied to the exact tree it checked.
// The verdict comes from fixed rules here, never from a model; orca never
// claims more than the evidence shows.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, matchesGlob } from 'node:path';
import type { Criterion } from './criteria.ts';
import type { Review } from './review.ts';
import type { ReviewCard } from './card.ts';
import type { TaskDiff } from './diff.ts';
import { type IntegrityFinding, isTestFile } from './integrity.ts';

export const VERDICTS = ['verified', 'verified_notes', 'needs_eyes', 'not_done'] as const;
export type Verdict = (typeof VERDICTS)[number];

/** proven: shown failing before and passing after; supported: machine evidence short of that; unchecked: nobody checked yet; failed: evidence against it. */
export type CriterionStatus = 'proven' | 'supported' | 'unchecked' | 'failed';

export interface CriterionResult extends Criterion {
  status: CriterionStatus;
  evidence: string;
  /** check "test": the changed test files that match it. */
  files?: string[];
}

/** A screenshot check (scheduler/screenshot-step.ts): the PNG and what orca checked on it. */
export interface ScreenshotRun {
  criterion: number;
  page: string;
  outcome: 'passed' | 'failed' | 'error' | 'skipped';
  file?: string;
  detail: string;
}

export interface SmokeRun {
  name: string;
  outcome: 'passed' | 'failed' | 'timed_out' | 'missing';
  log?: string;
  /** Files the check wrote to ORCA_EVIDENCE_DIR (e.g. screenshots), absolute paths. */
  files: string[];
  /** Last lines of its output. */
  tail?: string;
}

/** Before/after runs (step 2): the starting code, then the starting code plus each criterion's test. */
export interface ProofRun {
  /** "baseline", or the criterion number (1-based). */
  label: string;
  outcome: 'passed' | 'failed' | 'flaky' | 'skipped';
  /** The command that failed (or flaked). */
  command?: string;
  log?: string;
  detail?: string;
}

export interface TestRun {
  /** passed: the project's verification commands passed on this tree. */
  outcome: 'passed' | 'skipped_by_you' | 'skipped_at_creation' | 'not_run';
  /** Commands that failed once and passed on the immediate re-run. */
  flaky?: string[];
  /** Commands not run because the change touched none of their `when` paths. */
  skipped?: { command: string; reason: string }[];
  commands: { command: string; status: string; exitCode: number | null; log: string }[];
}

export interface Evidence {
  version: 1;
  taskId: number;
  /** The tree that was checked; the report is about this tree only. */
  tree: string;
  startTree: string;
  generatedAt: string;
  verdict: Verdict;
  /** Why the verdict isn't better: exactly what to look at. */
  reasons: string[];
  criteria: CriterionResult[];
  checks: IntegrityFinding[];
  tests: TestRun;
  /** Before/after runs, when the task had test criteria (absent before step 2 or when off). */
  proof?: ProofRun[];
  /** The independent reviewer's answer (step 3), if one ran or was skipped. */
  review?: Review;
  /** The whole-plan review, on a plan's last task: every task's work together against the plan's goal. */
  planReview?: Review & { plan: number; tasks: number[] };
  /** Smoke checks that ran (step 4): output log and files they attached. */
  smoke?: SmokeRun[];
  /** Screenshot checks: the PNGs and their text checks. */
  screenshots?: ScreenshotRun[];
  diff: { files: { path: string; status: string; added: number; removed: number }[]; insertions: number; deletions: number };
  /** The agent's own final message: a claim, never evidence. */
  agentClaim: string | null;
  /** The short version for the human (card.ts); absent in reports from before it existed. */
  card?: ReviewCard;
}

const matchesTest = (path: string, target: string): boolean => path === target || path.endsWith(`/${target}`) || matchesGlob(path, target);

/** Status of each criterion from what orca saw (step 1: no before/after run, no reviewer yet). */
export function judgeCriteria(criteria: readonly Criterion[], diff: TaskDiff, tests: TestRun): CriterionResult[] {
  return criteria.map((c) => {
    if (c.check === 'manual') return { ...c, status: 'unchecked', evidence: 'only you can check this' };
    if (c.check === 'review') return { ...c, status: 'unchecked', evidence: 'needs the reviewer agent (none ran), so you check it' };
    if (c.check === 'screenshot') return { ...c, status: 'unchecked', evidence: tests.outcome === 'passed' ? `screenshot of ${c.page} was not taken` : `the screenshot of ${c.page} is taken only after the tests pass` };
    if (c.check === 'smoke') return { ...c, status: 'unchecked', evidence: tests.outcome === 'passed' ? `smoke check ${c.smoke} did not run` : `smoke check ${c.smoke} runs only after the tests pass` };
    const target = c.test ?? '';
    const touched = diff.files.filter((f) => f.status !== 'D' && (matchesTest(f.path, target) || (isTestFile(f.path) && f.added.some((l) => l.includes(target)))));
    if (!touched.length) return { ...c, status: 'failed', evidence: `no test matching "${target}" was added or changed` };
    const files = touched.map((f) => f.path);
    const where = files.join(', ');
    if (tests.outcome !== 'passed') return { ...c, status: 'unchecked', evidence: `${where} changed, but the tests were not run`, files };
    return { ...c, status: 'supported', evidence: `${where} added/changed and the project's tests passed; not shown failing without the change`, files };
  });
}

const TESTS_NOT_RUN: Record<Exclude<TestRun['outcome'], 'passed'>, string> = {
  skipped_by_you: 'tests were not run (you skipped them)',
  skipped_at_creation: 'tests were not run (the task was created without tests)',
  not_run: 'tests were not run',
};

/** Manual checks: yours to do, later ("check later"); they don't hold the verdict. */
export const followUps = (criteria: readonly Pick<CriterionResult, 'check' | 'status' | 'text'>[]): string[] =>
  criteria.filter((c) => c.check === 'manual' && c.status === 'unchecked').map((c) => c.text);

/** The fixed rules. */
export function verdictOf(criteria: readonly CriterionResult[], checks: readonly IntegrityFinding[], tests: TestRun): { verdict: Verdict; reasons: string[] } {
  const stops = checks.filter((c) => c.severity === 'stop');
  if (stops.length) return { verdict: 'not_done', reasons: stops.map((c) => c.title) };
  const reasons: string[] = [];
  for (const c of checks.filter((x) => x.severity === 'block')) reasons.push(`${c.title}${c.files.length ? `: ${c.files.slice(0, 5).join(', ')}` : ''}`);
  if (tests.outcome !== 'passed') reasons.push(TESTS_NOT_RUN[tests.outcome]);
  // "Passed" with nothing run (no test commands at all) proves nothing; commands skipped as unaffected by the change are fine.
  else if (!tests.commands.length && !tests.skipped?.length) reasons.push('the project has no test commands, so no tests ran');
  if (!criteria.length) reasons.push('the task has no acceptance criteria, so there is nothing to check the change against');
  else if (criteria.every((c) => c.check === 'manual')) reasons.push('only manual checks: nothing orca could check itself');
  criteria.forEach((c, i) => {
    // A manual check is yours to do later (followUps): it doesn't hold the task when everything orca can check is proven.
    if (c.check === 'manual' && c.status === 'unchecked') return;
    if (c.status === 'failed' || c.status === 'unchecked') reasons.push(`criterion ${i + 1} (${c.text}): ${c.evidence}`);
  });
  if (reasons.length) return { verdict: 'needs_eyes', reasons };
  // Verified means proven: a test criterion only "supported" is a note.
  const notes = checks.filter((c) => c.severity === 'warn').map((c) => c.title);
  if (tests.flaky?.length) notes.push(`flaky: failed once, passed on re-run: ${tests.flaky.join(', ')}`);
  criteria.forEach((c, i) => {
    // A review criterion the reviewer confirmed with a citation is full evidence; a test only "supported" is a note.
    if (c.status === 'supported' && c.check === 'test') notes.push(`criterion ${i + 1} (${c.text}): ${c.evidence}`);
  });
  return notes.length ? { verdict: 'verified_notes', reasons: notes } : { verdict: 'verified', reasons: [] };
}

export function evidencePath(logDir: string): string {
  return join(logDir, 'evidence.json');
}

export function writeEvidence(logDir: string, ev: Evidence): string {
  mkdirSync(logDir, { recursive: true });
  const path = evidencePath(logDir);
  writeFileSync(path, `${JSON.stringify(ev, null, 2)}\n`);
  return path;
}

export function readEvidence(logDir: string): Evidence | null {
  const path = evidencePath(logDir);
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as Evidence;
  } catch {
    return null;
  }
}

export const VERDICT_WORDS: Record<Verdict, string> = {
  verified: 'verified with evidence',
  verified_notes: 'verified, with notes',
  needs_eyes: 'needs your eyes',
  not_done: 'not done',
};
