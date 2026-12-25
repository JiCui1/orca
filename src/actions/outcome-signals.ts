// What happened to finished work afterwards (docs/verification.md, "Outcome
// tracking"): read from git and the pull request status, every few hours,
// for tasks committed in the last 30 days. Fixed rules, read-only:
// - reverted: a later commit on the base branch reverts the task's commit;
// - fixed_soon: within 7 days, a commit that isn't part of the same plan
//   touches the task's files and its message says fix / bug / hotfix /
//   broken / regression (a possible sign; shown with the commit). One fix
//   counts against one task: the latest one before it that touched those files;
// - changes_requested: someone requested changes on its pull request.
// Your "check later" results come from `orca checked` (check_ok / check_failed).

import { gitTry } from '../workspace/git.ts';
import { getPullRequest } from '../db/pull-requests.ts';
import { insertSignal } from '../db/outcomes.ts';
import { listTasks } from '../db/tasks.ts';
import type { Task } from '../domain/types.ts';
import { type OrcaContext, projectForTask } from '../scheduler/context.ts';

const DAY = 86_400_000;
const FIX_WORDS = /\b(fix(es|ed)?|bug|hotfix|broken|regression|revert)\b/i;

/** Looks at every task committed in the last 30 days; returns how many new signals it recorded. */
export function detectSignals(ctx: OrcaContext, nowMs = Date.now()): number {
  const tasks = listTasks(ctx.db).filter((t) => t.commitSha);
  const planOf = new Map(tasks.map((t) => [t.commitSha!, t.planId]));
  let found = 0;
  // A fix commit -> the tasks it could be about (each with when it was committed); kept for the latest one.
  const fixes = new Map<string, { task: Task; at: number; detail: string }[]>();
  for (const t of tasks) {
    try {
      found += signalsFor(ctx, t, planOf, nowMs, (commit, at, detail) => fixes.set(commit, [...(fixes.get(commit) ?? []), { task: t, at, detail }]));
    } catch {
      // a repository that's gone or unreadable: nothing to say about it
    }
  }
  for (const candidates of fixes.values()) {
    const latest = candidates.reduce((a, b) => (b.at > a.at ? b : a));
    if (insertSignal(ctx.db, { taskId: latest.task.id, projectId: latest.task.projectId, kind: 'fixed_soon', detail: latest.detail })) found++;
  }
  return found;
}

function signalsFor(ctx: OrcaContext, t: Task, planOf: ReadonlyMap<string, number | null>, nowMs: number, fixCandidate: (commit: string, at: number, detail: string) => void): number {
  const { cfg } = projectForTask(ctx, t);
  const repo = cfg.repository;
  const sha = t.commitSha!;
  const at = gitTry(repo, ['show', '-s', '--format=%cI', sha]);
  if (!at || nowMs - Date.parse(at) > 30 * DAY) return 0;
  let found = 0;
  const add = (kind: 'reverted' | 'changes_requested', detail: string) => {
    if (insertSignal(ctx.db, { taskId: t.id, projectId: t.projectId, kind, detail })) found++;
  };

  const pr = getPullRequest(ctx.db, t.id)?.pr;
  if (pr?.changesRequested?.length) add('changes_requested', pr.changesRequested.join(', '));

  const base = t.baseBranch ?? cfg.base_branch;
  const ref = gitTry(repo, ['rev-parse', '--verify', '-q', `${cfg.remote}/${base}`]) ? `${cfg.remote}/${base}` : base;
  const subject = gitTry(repo, ['show', '-s', '--format=%s', sha]) ?? '';
  const files = new Set((gitTry(repo, ['show', '--name-only', '--format=', sha]) ?? '').split('\n').filter(Boolean));
  const later = (gitTry(repo, ['log', ref, `--since=${at}`, '--format=%H', '-n', '300']) ?? '').split('\n').filter((h) => h && h !== sha);
  for (const c of later) {
    // Work of the same plan is the plan, not a later fix.
    if (planOf.has(c) && planOf.get(c) === t.planId && t.planId !== null) continue;
    const msg = gitTry(repo, ['show', '-s', '--format=%s%n%b', c]) ?? '';
    const short = `${c.slice(0, 10)} ${msg.split('\n')[0]!.slice(0, 100)}`;
    if (msg.includes(`This reverts commit ${sha}`) || (subject && msg.startsWith(`Revert "${subject}"`))) {
      add('reverted', short);
      continue;
    }
    const when = gitTry(repo, ['show', '-s', '--format=%cI', c]);
    if (!when || Date.parse(when) - Date.parse(at) > 7 * DAY || !FIX_WORDS.test(msg)) continue;
    if (gitTry(repo, ['rev-list', '--parents', '-n', '1', c])?.split(' ').length !== 2) continue; // merges carry others' work
    const touched = (gitTry(repo, ['show', '--name-only', '--format=', c]) ?? '').split('\n').filter((f) => files.has(f));
    if (touched.length) fixCandidate(c, Date.parse(at), short);
  }
  return found;
}
