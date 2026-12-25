// Track record (docs/verification.md, step 5): every evidence verdict is
// compared with what the human then did, so orca can say how often
// "verified" was right, per project. Only then does it suggest more freedom
// (allowing a command pattern, auto test mode), and only as suggestions:
// the human makes each change. Nothing here changes settings or policy.

import { existsSync } from 'node:fs';
import { taskLogDir } from '../config/paths.ts';
import { listApprovals } from '../db/approvals.ts';
import { listEvents } from '../db/events.ts';
import { insertOutcome, listOutcomes, type OutcomeKind } from '../db/outcomes.ts';
import { listProjects } from '../db/projects.ts';
import { listTasks } from '../db/tasks.ts';
import type { Task } from '../domain/types.ts';
import { similarPatterns } from '../policy/similar-rule.ts';
import type { OrcaContext } from '../scheduler/context.ts';
import { readEvidence } from '../verification/evidence.ts';
import { gitTry, workingTreeHash } from '../workspace/git.ts';
import { calibration, type Calibration } from './calibration.ts';
import { proposeLesson } from './playbook.ts';
import { loadProject } from './projects.ts';

/** Records the human's decision on a task with a verdict. Never throws: it must not block the decision. */
export function recordOutcome(ctx: OrcaContext, task: Task, outcome: OutcomeKind, by: 'you' | 'orca' = 'you'): void {
  if (!task.evidenceVerdict) return;
  try {
    const ev = readEvidence(taskLogDir(ctx.paths, task.id));
    const ws = task.workspacePath;
    const now = ev && ws && existsSync(ws) ? workingTreeHash(ws) : null;
    const edited = Boolean(ev && now && now !== ev.tree);
    if (edited && outcome === 'accepted' && ev && now) {
      const files = (gitTry(ws!, ['diff', '--name-only', ev.tree, now]) ?? '').split('\n').filter(Boolean);
      proposeLesson(ctx, task, 'edited', files.slice(0, 5).join(', ') || 'files');
    }
    const conf = (r: { outcome: string; confidence?: number } | undefined) => (r?.outcome === 'done' ? (r.confidence ?? null) : null);
    insertOutcome(ctx.db, { taskId: task.id, projectId: task.projectId, verdict: task.evidenceVerdict, outcome, edited, decidedBy: by, confidence: conf(ev?.review), planConfidence: conf(ev?.planReview) });
  } catch {
    // the track record is best effort
  }
}

export interface VerdictStats {
  verdict: string;
  decisions: number;
  /** accepted with no changes by the human */
  asIs: number;
  edited: number;
  rejected: number;
  canceled: number;
}

export interface Suggestion {
  kind: 'info' | 'warn' | 'freedom';
  text: string;
}

export interface TrackRecord {
  project: string;
  verdicts: VerdictStats[];
  /** Of the tasks orca called verified (incl. with notes), how many you accepted unchanged. */
  verifiedRight: { right: number; of: number };
  /** How verification predicted what happened: by verdict and by reviewer confidence, and the misses. */
  outcomes: Calibration;
  /** Why tasks were canceled (orca stop --reason, panel x). */
  cancelReasons: { reason: string; count: number }[];
  suggestions: Suggestion[];
}

const MIN_FOR_FREEDOM = 5;

function verdictStats(rows: ReturnType<typeof listOutcomes>): VerdictStats[] {
  const order = ['verified', 'verified_notes', 'needs_eyes', 'not_done'];
  return order
    .map((verdict) => {
      const r = rows.filter((x) => x.verdict === verdict);
      return {
        verdict,
        decisions: r.length,
        asIs: r.filter((x) => x.outcome === 'accepted' && !x.edited).length,
        edited: r.filter((x) => x.outcome === 'accepted' && x.edited).length,
        rejected: r.filter((x) => x.outcome === 'rejected').length,
        canceled: r.filter((x) => x.outcome === 'canceled').length,
      };
    })
    .filter((s) => s.decisions > 0);
}

export function trackRecord(ctx: OrcaContext, projectName: string): TrackRecord {
  const { row, cfg } = loadProject(ctx, projectName);
  const verdicts = verdictStats(listOutcomes(ctx.db, row.id));
  // "Right" means it held up: accepted unchanged and nothing went wrong later (reverted, fixed soon after,
  // changes requested, a failed check-later). Tasks orca finished by itself count once they've settled.
  const outcomes = calibration(ctx.db, row.id);
  const v = outcomes.verdicts.filter((r) => r.label === 'verified' || r.label === 'verified, with notes');
  const of = v.reduce((n, r) => n + r.of, 0);
  const right = v.reduce((n, r) => n + r.held, 0);
  const suggestions: Suggestion[] = [];

  if (of >= 10 && right / of >= 0.95) suggestions.push({ kind: 'info', text: `"verified" has been right ${right} of ${of} times here: verified tasks can get a lighter review.` });
  else if (of >= MIN_FOR_FREEDOM && right / of < 0.8) suggestions.push({ kind: 'warn', text: `"verified" didn't hold up ${of - right} of ${of} times here (you edited, rejected or canceled it, or it was reverted or fixed soon after): write more test checks before trusting it.` });
  else if (of < 10) suggestions.push({ kind: 'info', text: `${of} verified task${of === 1 ? '' : 's'} decided so far; orca needs at least 10 before it says how far to trust "verified" here.` });

  // Commands you keep approving and never deny: offer the "similar" pattern (never for broad programs, tests, migrations: similarPatterns refuses those).
  const tasks = new Set(listTasks(ctx.db, { projectId: row.id }).map((t) => t.id));
  const byPattern = new Map<string, { approved: number; denied: number }>();
  for (const a of listApprovals(ctx.db, {}).filter((x) => tasks.has(x.taskId))) {
    const patterns = similarPatterns(a.command);
    if (!patterns) continue;
    const key = patterns.join(', ');
    const s = byPattern.get(key) ?? { approved: 0, denied: 0 };
    if (a.status === 'approved') s.approved++;
    if (a.status === 'denied') s.denied++;
    byPattern.set(key, s);
  }
  for (const [key, s] of byPattern) {
    const allowed = key.split(', ').every((p) => cfg.policy.allow.includes(p));
    if (!allowed && s.approved >= MIN_FOR_FREEDOM && s.denied === 0) {
      suggestions.push({ kind: 'freedom', text: `you approved \`${key}\` ${s.approved} times and never denied it: allow it with "approve similar" (A) in the panel next time, or add it to policy.allow in ${row.configPath}` });
    }
  }

  const events = [...tasks].flatMap((id) => listEvents(ctx.db, id));
  const reasons = new Map<string, number>();
  for (const e of events.filter((x) => x.type === 'task.cancel_reason')) {
    const r = String((e.payload as { reason?: string }).reason ?? 'other');
    reasons.set(r, (reasons.get(r) ?? 0) + 1);
  }
  const cancelReasons = [...reasons].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count);
  const specProblems = (reasons.get('unclear') ?? 0) + (reasons.get('too_big') ?? 0);
  if (specProblems >= 3) suggestions.push({ kind: 'warn', text: `${specProblems} tasks were canceled as unclear or too big: plan smaller tasks with test checks (orca chat runs the spec check), and look at the spec warnings before creating` });

  // Tests you always run by hand: offer auto mode.
  if (cfg.verification.mode === 'manual') {
    const ran = events.filter((e) => e.type === 'verification.approved').length;
    const skipped = events.filter((e) => e.type === 'verification.skipped').length;
    if (ran >= MIN_FOR_FREEDOM && skipped === 0) {
      suggestions.push({ kind: 'freedom', text: `you ran the tests by hand ${ran} times and never skipped them: orca project confirm-tests ${cfg.name}, then set verification.mode: auto in ${row.configPath}, so they run on their own` });
    }
  }
  return { project: cfg.name, verdicts, verifiedRight: { right, of }, outcomes, cancelReasons, suggestions };
}

export function allTrackRecords(ctx: OrcaContext): TrackRecord[] {
  return listProjects(ctx.db).map((p) => trackRecord(ctx, p.name));
}
