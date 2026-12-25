// Task rows. All status changes go through `transitionTask`, which checks
// the state machine, updates with a compare-and-set on the old status, and
// records an event, all in one transaction.

import { assertTransition, type TaskStatus } from '../domain/task-states.ts';
import type { AgentType, BlockedReason, Task } from '../domain/types.ts';
import { camelRow, type Db, now, transaction } from './database.ts';
import { addDependencies } from './dependencies.ts';
import { recordEvent } from './events.ts';

export interface NewTask {
  projectId: number;
  title: string;
  description?: string;
  acceptanceCriteria?: string;
  priority?: number;
  agentType: AgentType;
  /** Task ids this task waits for. Non-empty -> starts QUEUED. */
  dependsOn?: readonly number[];
  planId?: number;
  /** Existing branch to start from instead of the base branch. */
  startRef?: string;
  /** Base branch for this task when not the project's (see Task.baseBranch). */
  baseBranch?: string;
  /** Branch name to push under (see Task.pushBranch). */
  pushBranch?: string;
  /** Starts the next PR after this task's (see Task.stackedOn). */
  stackedOn?: number;
  /** Works directly on the base branch (see Task.onBase). */
  onBase?: boolean;
  /** pushBranch was named by orca in the repository's convention (not by the human). */
  branchAuto?: boolean;
  /** Go to review without running tests (the human asked). */
  skipTests?: boolean;
  /** Typed acceptance criteria (JSON), see src/verification/criteria.ts. */
  criteriaJson?: string;
  /** Scope globs (JSON). */
  scopeJson?: string;
}

export function insertTask(db: Db, t: NewTask): Task {
  return transaction(db, () => insertTaskRow(db, t));
}

/** insertTask without its own transaction, for callers that create several tasks atomically. */
export function insertTaskRow(db: Db, t: NewTask): Task {
  const deps = [...new Set(t.dependsOn ?? [])];
  const ts = now();
  const row = db
    .prepare(
      `INSERT INTO tasks (project_id, title, description, acceptance_criteria, priority, status, agent_type, plan_id, start_ref, base_branch, push_branch, branch_auto, stacked_on, on_base, skip_tests, criteria_json, scope_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
    )
    .get(t.projectId, t.title, t.description ?? '', t.acceptanceCriteria ?? '', t.priority ?? 0, deps.length ? 'QUEUED' : 'READY', t.agentType, t.planId ?? null, t.startRef ?? null, t.baseBranch ?? null, t.pushBranch ?? null, t.branchAuto ? 1 : 0, t.stackedOn ?? null, t.onBase ? 1 : 0, t.skipTests ? 1 : 0, t.criteriaJson ?? null, t.scopeJson ?? null, ts, ts);
  const task = camelRow<Task>(row);
  addDependencies(db, task.id, deps);
  recordEvent(db, 'task.created', { taskId: task.id, payload: { title: t.title, agent: t.agentType, dependsOn: deps, plan: t.planId ?? null, startFrom: t.startRef ?? null, base: t.baseBranch ?? null, branch: t.pushBranch ?? null, branchAuto: Boolean(t.branchAuto), skipTests: Boolean(t.skipTests) } });
  return task;
}

export function getTask(db: Db, id: number): Task {
  const r = db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
  if (!r) throw new Error(`task T${id} not found`);
  return camelRow<Task>(r);
}

export function listTasks(db: Db, opts: { statuses?: readonly TaskStatus[]; projectId?: number; planId?: number } = {}): Task[] {
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (opts.statuses?.length) {
    where.push(`status IN (${opts.statuses.map(() => '?').join(',')})`);
    params.push(...opts.statuses);
  }
  if (opts.projectId !== undefined) {
    where.push('project_id = ?');
    params.push(opts.projectId);
  }
  if (opts.planId !== undefined) {
    where.push('plan_id = ?');
    params.push(opts.planId);
  }
  const sql = `SELECT * FROM tasks ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id`;
  return db
    .prepare(sql)
    .all(...params)
    .map((r) => camelRow<Task>(r));
}

/** Fields that can be written alongside a transition or on their own. */
export type TaskPatch = Partial<
  Pick<
    Task,
    | 'agentType'
    | 'blockedReason'
    | 'blockedDetail'
    | 'pendingFeedback'
    | 'repairAttempts'
    | 'reviewFixes'
    | 'planReviewFixes'
    | 'sessionId'
    | 'workspacePath'
    | 'homeBranch'
    | 'branchName'
    | 'baseCommit'
    | 'verifiedTree'
    | 'verifyApprovedTree'
    | 'verificationSkipped'
    | 'suggestedBranch'
    | 'commitSha'
    | 'pushedRef'
    | 'currentActivity'
    | 'continuedIn'
    | 'startTree'
    | 'evidenceVerdict'
    | 'notice'
    | 'stackedOn'
    | 'stackTree'
  >
>;

const COLUMN: Record<keyof TaskPatch, string> = {
  agentType: 'agent_type',
  blockedReason: 'blocked_reason',
  blockedDetail: 'blocked_detail',
  pendingFeedback: 'pending_feedback',
  repairAttempts: 'repair_attempts',
  reviewFixes: 'review_fixes',
  planReviewFixes: 'plan_review_fixes',
  sessionId: 'session_id',
  workspacePath: 'workspace_path',
  homeBranch: 'home_branch',
  branchName: 'branch_name',
  baseCommit: 'base_commit',
  verifiedTree: 'verified_tree',
  verifyApprovedTree: 'verify_approved_tree',
  verificationSkipped: 'verification_skipped',
  suggestedBranch: 'suggested_branch',
  commitSha: 'commit_sha',
  pushedRef: 'pushed_ref',
  currentActivity: 'current_activity',
  continuedIn: 'continued_in',
  startTree: 'start_tree',
  evidenceVerdict: 'evidence_verdict',
  notice: 'notice',
  stackedOn: 'stacked_on',
  stackTree: 'stack_tree',
};

function patchSql(patch: TaskPatch): { sets: string[]; values: (string | number | null)[] } {
  const sets: string[] = [];
  const values: (string | number | null)[] = [];
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    sets.push(`${COLUMN[k as keyof TaskPatch]} = ?`);
    values.push(v as string | number | null);
  }
  return { sets, values };
}

/** Updates non-status fields. */
export function updateTask(db: Db, id: number, patch: TaskPatch): void {
  const { sets, values } = patchSql(patch);
  if (!sets.length) return;
  db.prepare(`UPDATE tasks SET ${sets.join(', ')}, updated_at = ? WHERE id = ?`).run(...values, now(), id);
}

/**
 * Moves a task to `to` if it is currently in one of `from` (defaults to any
 * state that may legally reach `to`). Returns false if another writer got
 * there first (compare-and-set), so callers never double-act.
 */
export function transitionTask(
  db: Db,
  id: number,
  to: TaskStatus,
  opts: { from?: readonly TaskStatus[]; patch?: TaskPatch; event?: Record<string, unknown> } = {},
): boolean {
  return transaction(db, () => {
    const current = getTask(db, id);
    if (opts.from && !opts.from.includes(current.status)) return false;
    assertTransition(current.status, to);
    // Clear blocked info when leaving BLOCKED unless the patch sets it.
    const patch: TaskPatch = to === 'BLOCKED' ? { ...opts.patch } : { blockedReason: null, blockedDetail: null, ...opts.patch };
    const { sets, values } = patchSql(patch);
    const res = db
      .prepare(`UPDATE tasks SET status = ?, ${[...sets, 'updated_at = ?'].join(', ')} WHERE id = ? AND status = ?`)
      .run(to, ...values, now(), id, current.status);
    if (res.changes !== 1) return false;
    recordEvent(db, 'task.status', { taskId: id, payload: { from: current.status, to, ...opts.event } });
    return true;
  });
}

/** Convenience: move a task to BLOCKED with a reason the human will see. */
export function blockTask(db: Db, id: number, reason: BlockedReason, detail: string): boolean {
  return transitionTask(db, id, 'BLOCKED', {
    patch: { blockedReason: reason, blockedDetail: detail, currentActivity: null },
    event: { reason, detail },
  });
}

export interface TaskSearch {
  /** Every word must appear in the title, description or acceptance criteria (case-insensitive). */
  text?: string;
  projectIds?: readonly number[];
  statuses?: readonly TaskStatus[];
  /** ISO timestamp: only tasks updated at or after it. */
  updatedSince?: string;
  limit?: number;
}

/** Most recently updated first. Includes finished tasks unless statuses says otherwise. */
export function searchTasks(db: Db, q: TaskSearch): Task[] {
  const where: string[] = [];
  const params: (string | number)[] = [];
  for (const word of (q.text ?? '').split(/\s+/).filter(Boolean)) {
    const like = `%${word.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    where.push(`(title LIKE ? ESCAPE '\\' OR description LIKE ? ESCAPE '\\' OR acceptance_criteria LIKE ? ESCAPE '\\')`);
    params.push(like, like, like);
  }
  if (q.projectIds?.length) {
    where.push(`project_id IN (${q.projectIds.map(() => '?').join(',')})`);
    params.push(...q.projectIds);
  }
  if (q.statuses?.length) {
    where.push(`status IN (${q.statuses.map(() => '?').join(',')})`);
    params.push(...q.statuses);
  }
  if (q.updatedSince) {
    where.push('updated_at >= ?');
    params.push(q.updatedSince);
  }
  const sql = `SELECT * FROM tasks ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY updated_at DESC, id DESC LIMIT ?`;
  return db
    .prepare(sql)
    .all(...params, q.limit ?? 20)
    .map((r) => camelRow<Task>(r));
}
