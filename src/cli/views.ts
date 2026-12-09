// Read models for the CLI (and its --json output): one place that turns
// database rows into what `orca status` and `orca task show` display.

import { taskLogDir } from '../config/paths.ts';
import { parseNotice } from '../scheduler/reconcile.ts';
import { prLine } from '../scheduler/pull-requests.ts';
import { prMerged, waitsForPr } from '../scheduler/stack.ts';
import { projectForTask } from '../scheduler/context.ts';
import { getPullRequest, type PullRequest } from '../db/pull-requests.ts';
import { ticketOfTask } from '../actions/triage.ts';
import { evidencePath, readEvidence, VERDICT_WORDS, type Verdict } from '../verification/evidence.ts';
import type { ReviewCard } from '../verification/card.ts';
import { listAgentPauses } from '../db/agents.ts';
import { listApprovals } from '../db/approvals.ts';
import { getSchedulerState } from '../db/scheduler-state.ts';
import { listDependencies } from '../db/dependencies.ts';
import { continuedFrom, nextStepOf, waitingFor } from '../scheduler/dependencies.ts';
import { finishBlocker } from '../actions/merge.ts';
import { getTask } from '../db/tasks.ts';
import { getProject } from '../db/projects.ts';
import { latestRun, listRuns } from '../db/runs.ts';
import { listVerifications } from '../db/verifications.ts';
import type { TaskStatus } from '../domain/task-states.ts';
import { type Task, taskLabel } from '../domain/types.ts';
import type { OrcaContext } from '../scheduler/context.ts';
import { existsSync } from 'node:fs';
import { gitTry, workingTreeHash } from '../workspace/git.ts';

export interface TaskSummary {
  id: string;
  project: string;
  title: string;
  status: TaskStatus;
  agent: string;
  activity: string | null;
  blockedReason: string | null;
  updatedAt: string;
}

export function summarize(ctx: OrcaContext, task: Task): TaskSummary {
  return {
    id: taskLabel(task.id),
    project: getProject(ctx.db, task.projectId).name,
    title: task.title,
    status: task.status,
    agent: task.agentType,
    activity: activityLine(ctx, task),
    blockedReason: task.blockedReason,
    updatedAt: task.updatedAt,
  };
}

/** "What is it doing right now", phrased for the human. */
export function activityLine(ctx: OrcaContext, task: Task): string | null {
  const noticed = ['REVIEW_READY', 'DONE', 'COMMITTED'].includes(task.status) ? parseNotice(task) : null;
  if (noticed) return `noticed: ${noticed.text}`;
  switch (task.status) {
    case 'NEEDS_APPROVAL': {
      const pending = listApprovals(ctx.db, { taskId: task.id, pendingOnly: true });
      const checking = ctx.settings.approvals.reviewer.enabled ? pending.filter((a) => !a.review) : [];
      if (checking.length === pending.length && pending.length) return `${ctx.settings.approvals.reviewer.model} is checking: ${pending.map((a) => `A${a.id} ${a.command}`).join('; ')}`;
      return `waiting for approval: ${pending.map((a) => `A${a.id} ${a.command}`).join('; ')}`;
    }
    case 'BLOCKED':
      if (task.blockedReason === 'verify_manual') {
        return `tests need your OK: orca verify ${taskLabel(task.id)} (or orca skip-verify ${taskLabel(task.id)})`;
      }
      if (task.blockedReason === 'rate_limit') {
        const at = listAgentPauses(ctx.db).get(task.agentType)?.resumeAt;
        if (at) return `${task.agentType} usage limit; orca retries it by itself at ${resumeClock(at)}`;
      }
      return `${task.blockedReason}: ${task.blockedDetail ?? ''}`;
    case 'REVIEW_READY': {
      const id = taskLabel(task.id);
      const next = nextStepOf(ctx, task);
      if (next) return `step passed (${task.evidenceVerdict ? VERDICT_WORDS[task.evidenceVerdict] : 'tests passed'}); T${next.id} carries it on, you review the whole feature at the end`;
      const steps = continuedFrom(ctx, task.id);
      const whole = steps.length ? `whole feature (${steps.map((t) => `T${t.id}`).join(', ')} and this): ` : '';
      // The next PR of a feature: committed only after the earlier PR is merged (scheduler/stack.ts).
      const then = task.stackedOn ? `review; next PR after T${task.stackedOn}'s: commit once that PR is merged (orca moves it onto the base branch)` : !finishBlocker(ctx, task) ? `review, then if it's good: orca finish ${id} (commit + into ${task.baseBranch ?? 'the base branch'})` : `review, then: orca done ${id} (or orca commit)`;
      if (task.evidenceVerdict === 'verified') return `${whole}verified with evidence (orca evidence ${id}); ${then}`;
      if (task.evidenceVerdict === 'verified_notes') return `${whole}verified, with notes: orca evidence ${id}; ${then}`;
      if (task.evidenceVerdict === 'needs_eyes') {
        return `${whole}${task.verificationSkipped ? 'NOT verified, ' : ''}needs your eyes: orca evidence ${id} says what to check; ${then}`;
      }
      return `${whole}${task.verificationSkipped ? `NOT verified (you skipped tests); ${then}` : `tests passed; ${then}`}`;
    }
    case 'PUSHED': {
      const pr = getPullRequest(ctx.db, task.id)?.pr;
      return pr && pr.state !== 'NONE' ? `${prLine(pr)} (orca pr ${taskLabel(task.id)})` : task.currentActivity;
    }
    case 'DONE': {
      const pr = task.commitSha ? getPullRequest(ctx.db, task.id)?.pr : undefined;
      if (pr && pr.state !== 'NONE') return `done: ${prLine(pr)} (orca pr ${taskLabel(task.id)})`;
      if (task.commitSha) return `done: committed ${task.commitSha.slice(0, 10)}, pushed outside orca`;
      if (task.stackedOn) return `done; next PR after T${task.stackedOn}'s: commit once that PR is merged`;
      return `done, not committed (changes in its worktree); commit any time: orca commit ${taskLabel(task.id)}`;
    }
    case 'COMMITTED':
      return `committed; push with: orca push ${taskLabel(task.id)}`;
    case 'QUEUED':
      return waitingFor(ctx, task);
    case 'CONTINUED':
      return `continued in ${taskLabel(task.continuedIn ?? 0)} (same worktree and branch): review, commit and push it there`;
    case 'READY': {
      if (!ctx.settings.agents.enabled.includes(task.agentType)) return `agent ${task.agentType} is disabled`;
      const pause = listAgentPauses(ctx.db).get(task.agentType);
      if (pause?.resumeAt) return `agent ${task.agentType} paused (${pause.reason}); resumes by itself at ${resumeClock(pause.resumeAt)}`;
      if (pause) return `agent ${task.agentType} paused (${pause.reason}): orca agents resume ${task.agentType}`;
      return task.currentActivity ?? 'waiting for a slot'; // e.g. waiting for your checkout (dispatch)
    }
    default:
      return task.currentActivity;
  }
}

export interface TaskDetail extends TaskSummary {
  description: string;
  acceptanceCriteria: string;
  priority: number;
  workspace: string | null;
  branch: string | null;
  baseCommit: string | null;
  suggestedBranch: string | null;
  commit: string | null;
  pushedRef: string | null;
  repairAttempts: number;
  /** true when the human sent it to review without running tests. */
  verificationSkipped: boolean;
  sessionId: string | null;
  runs: { attempt: number; kind: string; agent: string; status: string; startedAt: string; log: string }[];
  verifications: { command: string; status: string; exitCode: number | null; log: string }[];
  approvals: { id: string; command: string; status: string; exitCode: number | null }[];
  diffStat: string | null;
  dependsOn: string[];
  /** The tracker item it was delegated from (triage), e.g. ACME-412. */
  ticket: string | null;
  /**
   * The next PR of a feature, while it waits for the earlier one (docs/pull-request-parts.md):
   * the task it comes after, the task holding that PR's work now, whether that PR is merged
   * (then orca moves this one onto the base branch), and a conflict from moving it, if any.
   */
  nextPr: { after: string; waitsFor: string; waitsForStatus: TaskStatus; earlierPrMerged: boolean; conflict: string | null } | null;
  /** Its pull request on Bitbucket (docs/outside-orca.md); comments are untrusted text. */
  pullRequest: PullRequest | null;
  /** The latest evidence report's verdict and what to look at (docs/verification.md). */
  evidence: { verdict: Verdict; reasons: string[]; report: string; card: ReviewCard | null } | null;
}

export function taskDetail(ctx: OrcaContext, task: Task): TaskDetail {
  const ws = task.workspacePath;
  const diffStat = ws && task.baseCommit ? diffShortStat(ws, task.baseCommit) : null;
  return {
    ...summarize(ctx, task),
    description: task.description,
    acceptanceCriteria: task.acceptanceCriteria,
    priority: task.priority,
    workspace: ws,
    branch: task.branchName,
    baseCommit: task.baseCommit,
    suggestedBranch: task.pushBranch ? null : task.suggestedBranch, // the branch you named wins
    commit: task.commitSha,
    pushedRef: task.pushedRef,
    repairAttempts: task.repairAttempts,
    verificationSkipped: task.verificationSkipped === 1,
    sessionId: task.sessionId,
    runs: listRuns(ctx.db, task.id).map((r) => ({
      attempt: r.attempt,
      kind: r.kind,
      agent: r.agentType,
      status: r.status,
      startedAt: r.startedAt,
      log: r.logPath,
    })),
    verifications: listVerifications(ctx.db, task.id).map((v) => ({
      command: v.command,
      status: v.status,
      exitCode: v.exitCode,
      log: v.logPath,
    })),
    approvals: listApprovals(ctx.db, { taskId: task.id }).map((a) => ({
      id: `A${a.id}`,
      command: a.command,
      status: a.status,
      exitCode: a.resultExitCode,
    })),
    diffStat,
    dependsOn: listDependencies(ctx.db, task.id).map((id) => `${taskLabel(id)} (${getTask(ctx.db, id).status})`),
    evidence: evidenceSummary(ctx, task),
    ticket: ticketOfTask(ctx, task.id),
    pullRequest: getPullRequest(ctx.db, task.id)?.pr ?? null,
    nextPr: nextPrInfo(ctx, task),
  };
}

function nextPrInfo(ctx: OrcaContext, task: Task): TaskDetail['nextPr'] {
  const dep = waitsForPr(ctx, task);
  if (!dep || !task.stackedOn) return null;
  const notice = parseNotice(task);
  const base = task.baseBranch ?? getProjectConfigBase(ctx, task);
  return {
    after: taskLabel(task.stackedOn),
    waitsFor: taskLabel(dep.id),
    waitsForStatus: dep.status,
    earlierPrMerged: prMerged(ctx, dep, base),
    conflict: notice?.kind === 'stack_conflict' ? notice.text : null,
  };
}

const getProjectConfigBase = (ctx: OrcaContext, task: Task) => projectForTask(ctx, task).cfg.base_branch;

/** Changes vs. base, including uncommitted and untracked files. Read-only. */
function diffShortStat(ws: string, base: string): string | null {
  if (!existsSync(ws)) return null;
  try {
    return gitTry(ws, ['diff', '--shortstat', base, workingTreeHash(ws)]) || null;
  } catch {
    return null;
  }
}

/** Counts for the tmux status bar. */
export function statusCounts(tasks: Task[]): { running: number; waiting: number; review: number; failed: number } {
  const n = (statuses: TaskStatus[]) => tasks.filter((t) => statuses.includes(t.status)).length;
  return {
    running: n(['RUNNING', 'VERIFYING', 'REPAIRING']),
    waiting: n(['NEEDS_APPROVAL', 'BLOCKED', 'COMMITTED']),
    review: n(['REVIEW_READY']),
    failed: n(['FAILED']),
  };
}

export function lastRunLog(ctx: OrcaContext, taskId: number): string | null {
  return latestRun(ctx.db, taskId)?.logPath ?? null;
}

/** Scheduler-wide conditions: resource hold and paused agents. */
export function schedulerNotes(ctx: OrcaContext): { hold: string | null; pausedAgents: { agent: string; reason: string }[] } {
  return {
    hold: getSchedulerState(ctx.db, 'hold'),
    pausedAgents: [...listAgentPauses(ctx.db).values()].map((p) => ({ agent: p.agent, reason: p.reason })),
  };
}

function evidenceSummary(ctx: OrcaContext, task: Task): TaskDetail['evidence'] {
  if (!task.evidenceVerdict) return null;
  const dir = taskLogDir(ctx.paths, task.id);
  const ev = readEvidence(dir);
  return { verdict: task.evidenceVerdict, reasons: ev?.reasons ?? [], report: evidencePath(dir), card: ev?.card ?? null };
}

const resumeClock = (iso: string) => new Date(iso).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' });
