// Core domain types shared across modules. These mirror the SQLite rows
// (see src/db/migrations) but use camelCase. Keep this file free of logic.

import type { TaskStatus } from './task-states.ts';

export type AgentType = 'opencode' | 'claude' | 'fake';

/** Why a task is BLOCKED. Every BLOCKED task needs a human decision. */
export type BlockedReason =
  | 'verify_unconfirmed' // project test/verify setup not confirmed by human
  | 'verify_manual' // project runs tests only with the human's OK (verification.mode: manual)
  | 'repair_limit' // verification kept failing after max repair attempts
  | 'rate_limit' // agent hit a provider usage limit; human picks wait or switch
  | 'agent_error' // agent crashed or reported an error
  | 'agent_committed' // agent created commits itself (not allowed)
  | 'no_changes' // agent finished without modifying anything
  | 'timeout' // agent exceeded agent_timeout_minutes
  | 'interrupted' // orca lost track of the run (e.g. crash) and cannot tell the outcome
  | 'workspace_error' // worktree could not be created or is inconsistent
  | 'dependency_failed'; // a task this one depends on failed or was canceled

export interface ProjectRow {
  id: number;
  name: string;
  configPath: string;
  verifyConfirmedFingerprint: string | null;
  verifyConfirmedAt: string | null;
  /** 'you' or 'orca' (projects.auto_confirm_tests): orca re-checks its own confirmation in each worktree. */
  verifyConfirmedBy: 'you' | 'orca' | null;
  /** Set by `orca project remove` when the project has task history (archived, hidden). */
  removedAt?: string | null;
  createdAt: string;
}

export interface Task {
  id: number;
  projectId: number;
  title: string;
  description: string;
  acceptanceCriteria: string;
  priority: number;
  status: TaskStatus;
  agentType: AgentType;
  blockedReason: BlockedReason | null;
  blockedDetail: string | null;
  /** Message to send to the agent on its next (resumed) run. */
  pendingFeedback: string | null;
  repairAttempts: number;
  /** Fix rounds the reviewer's findings sent it back for (evidence.review_fixes). */
  reviewFixes: number;
  /** Fix rounds the whole-plan review sent this (the plan's last) task back for (evidence.plan_review_fixes). */
  planReviewFixes: number;
  /** Harness session id of the current agent conversation, for resume. */
  sessionId: string | null;
  workspacePath: string | null;
  /**
   * Set when the task works in the main checkout (workspacePath is the
   * repository itself): the branch to switch back to when it is done.
   */
  homeBranch: string | null;
  /** Existing branch the task starts from instead of the base branch (continuing earlier work). */
  startRef: string | null;
  /** Branch the task starts from and is compared against, when not the project's base_branch (e.g. master for a hotfix). */
  baseBranch: string | null;
  /** Branch name the human chose (e.g. hotfix/x): the task works on it locally and pushes it under that name. Named by orca in the repo's convention when the human didn't (branchAuto = 1); older tasks: orca/T<id>. */
  pushBranch: string | null;
  /** 1: works directly on the base branch in the human's checkout (personal projects), no new branch. */
  onBase: 0 | 1;
  /** Next PR of a feature: the task whose PR must merge before this one is committed (null: none, or merged). */
  stackedOn: number | null;
  /** Tree of stackedOn's work this task is built on. */
  stackTree: string | null;
  /** 1: pushBranch was named by orca in the repository's convention, not by the human. */
  branchAuto: 0 | 1;
  /** 1 when the human asked for no test run: the task goes to review unverified. */
  skipTests: 0 | 1;
  /** CONTINUED tasks: the task that carries this one's work on in the same worktree and branch. */
  continuedIn: number | null;
  branchName: string | null;
  baseCommit: string | null;
  /** Git tree hash of the worktree contents that passed verification (or was sent to review unverified). */
  verifiedTree: string | null;
  /** Tree hash the human approved for one verification run (`orca verify`). */
  verifyApprovedTree: string | null;
  /** 1 when the human sent the task to review without running tests (`orca skip-verify`). */
  verificationSkipped: 0 | 1;
  suggestedBranch: string | null;
  commitSha: string | null;
  pushedRef: string | null;
  /** Acceptance criteria with check types (JSON Criterion[]); null: plain-text criteria only (docs/verification.md). */
  criteriaJson: string | null;
  /** Path globs the change should stay inside (JSON string[]), or null. */
  scopeJson: string | null;
  /** Tree hash of the worktree when the first run started: the "before" side of the evidence diff. */
  startTree: string | null;
  /** Verdict of the latest evidence report (verified, verified_notes, needs_eyes, not_done). */
  evidenceVerdict: 'verified' | 'verified_notes' | 'needs_eyes' | 'not_done' | null;
  /** What orca noticed in git that you did outside orca and it can't settle alone (JSON TaskNotice), or null. */
  notice: string | null;
  /** Plan (group of tasks for one request) this task belongs to, if any. */
  planId: number | null;
  /** Short human-readable "what is it doing right now". */
  currentActivity: string | null;
  createdAt: string;
  updatedAt: string;
}

export type RunStatus = 'running' | 'completed' | 'failed' | 'timed_out' | 'canceled' | 'interrupted';

export interface Run {
  id: number;
  taskId: number;
  attempt: number;
  kind: 'start' | 'resume';
  agentType: AgentType;
  sessionId: string | null;
  pid: number | null;
  /** `ps -o lstart` of the process, used to detect PID reuse. */
  processStart: string | null;
  logPath: string;
  stderrPath: string;
  status: RunStatus;
  exitCode: number | null;
  errorSummary: string | null;
  startedAt: string;
  heartbeatAt: string | null;
  completedAt: string | null;
}

export type ApprovalStatus = 'pending' | 'approved' | 'denied';

/** A command the agent tried to run that the policy did not allow. */
export interface Approval {
  id: number;
  taskId: number;
  runId: number;
  tool: string;
  command: string;
  status: ApprovalStatus;
  resultExitCode: number | null;
  resultLogPath: string | null;
  createdAt: string;
  decidedAt: string | null;
  /** The model's first look (JSON, policy/command-review.ts); null: not reviewed. */
  review: string | null;
}

export type VerificationStatus = 'running' | 'passed' | 'failed' | 'timed_out';

export interface Verification {
  id: number;
  taskId: number;
  runId: number | null;
  command: string;
  status: VerificationStatus;
  exitCode: number | null;
  logPath: string;
  startedAt: string;
  completedAt: string | null;
}

export interface OrcaEvent {
  id: number;
  taskId: number | null;
  runId: number | null;
  type: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

/** Display id used everywhere in the CLI: task 12 -> "T12". */
export function taskLabel(id: number): string {
  return `T${id}`;
}

/** Parses "T12", "t12" or "12" into 12. Throws on anything else. */
export function parseTaskId(input: string): number {
  const m = /^[Tt]?(\d+)$/.exec(input.trim());
  if (!m?.[1]) throw new Error(`invalid task id "${input}" (expected e.g. T12)`);
  return Number(m[1]);
}
