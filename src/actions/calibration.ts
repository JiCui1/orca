// How well verification predicted what happened (docs/verification.md,
// "Outcome tracking"): for every decision on a task with a verdict, did the
// work hold up? It didn't when you rejected, canceled or edited it before
// committing, or when a later signal says so (reverted, fixed soon after,
// changes requested on its PR, a "check later" that failed). A task orca
// finished by itself counts only once it has been out for a week without a
// bad signal (until then it's pending): nobody looked at it, so time is the
// only check. Read-only: it reports, it never changes anything.

import { BAD_SIGNALS, listOutcomes, listSignals, type Outcome, type OutcomeSignal } from '../db/outcomes.ts';

const DAY = 86_400_000;
const SETTLE_DAYS = 7;

export type Judged = { held: true } | { held: false; why: string[] } | { pending: true };

const SIGNAL_WORDS: Record<string, string> = {
  reverted: 'reverted',
  fixed_soon: 'fixed soon after',
  changes_requested: 'changes requested on its PR',
  check_failed: 'a check-later failed',
};

/** Whether one decision held up, given the signals about its task. */
export function judgeOutcome(o: Outcome, signals: readonly OutcomeSignal[], nowMs = Date.now()): Judged {
  const why: string[] = [];
  if (o.outcome === 'rejected') why.push('you sent it back');
  if (o.outcome === 'canceled') why.push('canceled');
  if (o.outcome === 'accepted' && o.edited) why.push('you edited it before committing');
  for (const s of signals) if (BAD_SIGNALS.includes(s.kind)) why.push(`${SIGNAL_WORDS[s.kind]}${s.detail ? `: ${s.detail}` : ''}`);
  if (why.length) return { held: false, why };
  if (o.decidedBy === 'orca' && nowMs - Date.parse(o.createdAt) < SETTLE_DAYS * DAY) return { pending: true };
  return { held: true };
}

export interface Rate {
  label: string;
  /** Decisions that are settled (not pending). */
  of: number;
  held: number;
}

export interface Calibration {
  decisions: number;
  /** Finished by orca itself (automatic finish), not looked at by you. */
  byOrca: number;
  pending: number;
  verdicts: Rate[];
  /** By the task reviewer's confidence. */
  confidence: Rate[];
  /** By the whole-plan review's confidence (plans' last tasks). */
  planConfidence: Rate[];
  /** The most recent decisions that didn't hold up, and why. */
  misses: { task: string; verdict: string; confidence: number | null; why: string[] }[];
}

const RANGES: [string, number, number][] = [
  ['below 50', 0, 49],
  ['50-74', 50, 74],
  ['75-89', 75, 89],
  ['90+', 90, 100],
];
const VERDICT_LABELS: Record<string, string> = { verified: 'verified', verified_notes: 'verified, with notes', needs_eyes: 'needs your eyes', not_done: 'not done' };

export function calibration(db: Parameters<typeof listOutcomes>[0], projectId?: number, nowMs = Date.now()): Calibration {
  const outcomes = listOutcomes(db, projectId);
  const signals = listSignals(db, projectId);
  const judged = outcomes.map((o) => ({ o, j: judgeOutcome(o, signals.filter((s) => s.taskId === o.taskId), nowMs) }));
  const settled = judged.filter((x) => !('pending' in x.j));
  const rate = (label: string, pick: (o: Outcome) => boolean): Rate => {
    const r = settled.filter((x) => pick(x.o));
    return { label, of: r.length, held: r.filter((x) => 'held' in x.j && x.j.held).length };
  };
  const inRange = (v: number | null, lo: number, hi: number) => v !== null && v >= lo && v <= hi;
  return {
    decisions: outcomes.length,
    byOrca: outcomes.filter((o) => o.decidedBy === 'orca').length,
    pending: judged.length - settled.length,
    verdicts: Object.keys(VERDICT_LABELS)
      .map((v) => rate(VERDICT_LABELS[v]!, (o) => o.verdict === v))
      .filter((r) => r.of > 0),
    confidence: RANGES.map(([label, lo, hi]) => rate(label, (o) => inRange(o.confidence, lo, hi))).filter((r) => r.of > 0),
    planConfidence: RANGES.map(([label, lo, hi]) => rate(label, (o) => inRange(o.planConfidence, lo, hi))).filter((r) => r.of > 0),
    misses: settled
      .filter((x) => 'held' in x.j && !x.j.held)
      .slice(-8)
      .reverse()
      .map((x) => ({ task: `T${x.o.taskId}`, verdict: VERDICT_LABELS[x.o.verdict] ?? x.o.verdict, confidence: x.o.confidence, why: (x.j as { why: string[] }).why })),
  };
}
