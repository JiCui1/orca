// Pull request facts from your brain store (docs/outside-orca.md), read-only.
// brain syncs Bitbucket with its own token; orca reads what it stored: state,
// source branch, commit hashes, reviews (item_meta) and comments. No token,
// no network. Everything in it (titles, comments, names) is untrusted text.

import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type { PullRequest } from '../db/pull-requests.ts';

export interface BitbucketRepo {
  workspace: string;
  slug: string;
}

/** bitbucket.org/<workspace>/<repo> from an https or ssh remote URL; null for other hosts. */
export function parseBitbucketRemote(url: string): BitbucketRepo | null {
  const m = /^(?:https?:\/\/(?:[^@/]+@)?|ssh:\/\/(?:[^@/]+@)?|[^@/]+@)bitbucket\.org[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(url.trim());
  return m ? { workspace: m[1]!, slug: m[2]! } : null;
}

export interface BrainPullRequests {
  /** When brain last synced, or null. */
  syncedAt: string | null;
  /**
   * The newest pull request in `repo` holding `commit` (proof: one of its
   * commits, or its source commit), else the newest from `branch`.
   */
  find(repo: BitbucketRepo, q: { commit?: string | null; branch?: string | null }): { pr: PullRequest; byCommit: boolean } | null;
  close(): void;
}

interface Row {
  id: string;
  title: string;
  status: string;
  updated: string;
  url: string;
}

const lines = (v: string | undefined) => (v ?? '').split('\n').filter(Boolean);

/** Opens brain's store read-only. Throws with a reason when it can't be used. */
export function openBrainPullRequests(path: string): BrainPullRequests {
  if (!existsSync(path)) throw new Error(`no brain store at ${path} (settings: triage.brain_db)`);
  const db = new DatabaseSync(path, { readOnly: true });
  const hasMeta = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'item_meta'").get();
  if (!hasMeta) {
    db.close();
    throw new Error('brain has no pull request details yet (update brain, then brain sync)');
  }
  let syncedAt: string | null = null;
  try {
    syncedAt = (db.prepare('SELECT MAX(started_at) AS at FROM sync_runs').get() as { at: string | null }).at;
  } catch {
    // older brain: freshness unknown
  }
  const inRepo = "source = 'bitbucket' AND substr(id, 1, length(?) + 1) = ? || '#'";
  const byCommit = db.prepare(
    `SELECT id, title, status, updated, url FROM items i WHERE ${inRepo} AND EXISTS (SELECT 1 FROM item_meta m WHERE m.item_id = i.id AND ((m.key = 'commits' AND instr(m.value, ?) > 0) OR (m.key = 'source_commit' AND length(m.value) >= 7 AND substr(?, 1, length(m.value)) = m.value))) ORDER BY updated DESC LIMIT 1`,
  );
  const byBranch = db.prepare(`SELECT id, title, status, updated, url FROM items i WHERE ${inRepo} AND EXISTS (SELECT 1 FROM item_meta m WHERE m.item_id = i.id AND m.key = 'source_branch' AND m.value = ?) ORDER BY updated DESC LIMIT 1`);
  const meta = db.prepare('SELECT key, value FROM item_meta WHERE item_id = ?');
  const comments = db.prepare('SELECT author, created, body FROM comments WHERE item_id = ? ORDER BY position');

  function toPr(row: Row): PullRequest {
    const m = Object.fromEntries((meta.all(row.id) as { key: string; value: string }[]).map((r) => [r.key, r.value]));
    const all = comments.all(row.id) as { author: string; created: string; body: string }[];
    return {
      state: (['OPEN', 'MERGED', 'DECLINED', 'SUPERSEDED'].includes(row.status) ? row.status : 'OPEN') as PullRequest['state'],
      id: Number(row.id.slice(row.id.lastIndexOf('#') + 1)),
      title: row.title.slice(0, 200),
      url: row.url,
      target: m.target_branch,
      sourceCommit: m.source_commit,
      mergeCommit: m.merge_commit,
      approvals: lines(m.approved_by),
      changesRequested: lines(m.changes_requested_by),
      commentCount: all.length,
      comments: all.slice(-10).map((c) => ({ author: c.author.slice(0, 80), text: c.body.trim().slice(0, 600), at: c.created })),
      updatedOn: row.updated,
    };
  }

  return {
    syncedAt,
    find(repo, q) {
      const commit = q.commit && /^[0-9a-f]{7,40}$/.test(q.commit) ? q.commit : null;
      const hit = commit ? (byCommit.get(repo.slug, repo.slug, commit, commit) as Row | undefined) : undefined;
      if (hit) return { pr: toPr(hit), byCommit: true };
      const row = q.branch ? (byBranch.get(repo.slug, repo.slug, q.branch) as Row | undefined) : undefined;
      return row ? { pr: toPr(row), byCommit: false } : null;
    },
    close: () => db.close(),
  };
}
