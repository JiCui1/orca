// Pull request status per task (docs/outside-orca.md), read from the host's
// API. Kept apart from the task row so a check doesn't count as the task
// changing (updated_at, idle days, sorting stay as they were).

import { type Db, now } from './database.ts';

export type PrState = 'OPEN' | 'MERGED' | 'DECLINED' | 'SUPERSEDED' | 'NONE';

export interface PrComment {
  author: string;
  text: string;
  at: string;
  /** Inline comments: the file and line they are on. */
  path?: string;
  line?: number;
}

export interface PullRequest {
  state: PrState;
  id?: number;
  title?: string;
  url?: string;
  /** Branch it merges into. */
  target?: string;
  /** Short hash of the source branch's commit the pull request shows. */
  sourceCommit?: string;
  mergeCommit?: string;
  approvals?: string[];
  changesRequested?: string[];
  commentCount?: number;
  /** The latest comments, newest last (untrusted: shown, never acted on). */
  comments?: PrComment[];
  updatedOn?: string;
}

export interface PrRecord {
  taskId: number;
  pr: PullRequest;
  watchingSince: string;
  checkedAt: string;
  seenAt: string | null;
}

interface Row {
  task_id: number;
  pr: string;
  watching_since: string;
  checked_at: string;
  seen_at: string | null;
}

const toRecord = (r: Row): PrRecord => ({ taskId: r.task_id, pr: JSON.parse(r.pr) as PullRequest, watchingSince: r.watching_since, checkedAt: r.checked_at, seenAt: r.seen_at });

export function getPullRequest(db: Db, taskId: number): PrRecord | null {
  const row = db.prepare('SELECT * FROM pull_requests WHERE task_id = ?').get(taskId) as Row | undefined;
  return row ? toRecord(row) : null;
}

export function savePullRequest(db: Db, taskId: number, pr: PullRequest): void {
  const at = now();
  db.prepare(
    'INSERT INTO pull_requests (task_id, pr, watching_since, checked_at) VALUES (?, ?, ?, ?) ON CONFLICT(task_id) DO UPDATE SET pr = excluded.pr, checked_at = excluded.checked_at',
  ).run(taskId, JSON.stringify(pr), at, at);
}

export function markPullRequestSeen(db: Db, taskId: number): void {
  db.prepare('UPDATE pull_requests SET seen_at = ? WHERE task_id = ?').run(now(), taskId);
}
