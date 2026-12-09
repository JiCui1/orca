// Pull request status (docs/outside-orca.md), read from a brain store that
// synced Bitbucket: matched to tasks by commit (proof) or branch.

import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { commitTask } from '../../src/actions/review.ts';
import { inbox } from '../../src/cli/inbox.ts';
import { activityLine, taskDetail } from '../../src/cli/views.ts';
import { getPullRequest, markPullRequestSeen } from '../../src/db/pull-requests.ts';
import { getTask } from '../../src/db/tasks.ts';
import { reconcileAll } from '../../src/scheduler/reconcile.ts';
import { parseBitbucketRemote } from '../../src/workspace/brain-pull-requests.ts';
import { fakeTask, makeEnv, runUntil, sh, type TestEnv } from '../helpers.ts';

interface FakePr {
  id: number;
  state: string;
  branch: string;
  commits?: string[];
  approved?: string[];
  changes?: string[];
  comments?: [author: string, body: string][];
  updated?: string;
}

const git = (cwd: string, ...args: string[]) => sh(cwd, 'git', args);

/** Writes a brain store (the tables orca reads) holding these pull requests of repository "shop". */
function brain(e: TestEnv, prs: FakePr[], opts: { syncedAt?: string; noMeta?: boolean } = {}): void {
  const path = join(e.root, 'brain.db');
  const db = new DatabaseSync(path);
  db.exec(`DROP TABLE IF EXISTS items; DROP TABLE IF EXISTS comments; DROP TABLE IF EXISTS item_meta; DROP TABLE IF EXISTS sync_runs;
    CREATE TABLE items (id TEXT PRIMARY KEY, source TEXT, project TEXT, type TEXT, title TEXT, body TEXT, status TEXT, people TEXT, created TEXT, updated TEXT, url TEXT);
    CREATE TABLE comments (item_id TEXT, position INTEGER, author TEXT, created TEXT, body TEXT);
    CREATE TABLE sync_runs (started_at TEXT);`);
  if (!opts.noMeta) db.exec('CREATE TABLE item_meta (item_id TEXT, key TEXT, value TEXT)');
  db.prepare('INSERT INTO sync_runs VALUES (?)').run(opts.syncedAt ?? new Date().toISOString());
  for (const p of prs) {
    const id = `shop#${p.id}`;
    db.prepare("INSERT INTO items VALUES (?, 'bitbucket', 'shop-brain', 'Pull request', ?, '', ?, '', '', ?, ?)").run(id, `PR ${p.id}`, p.state, p.updated ?? '2026-01-01T00:00:00+00:00', `https://bitbucket.org/acme/shop/pull-requests/${p.id}`);
    if (opts.noMeta) continue;
    const meta: Record<string, string> = { source_branch: p.branch, target_branch: 'main', commits: (p.commits ?? []).join('\n'), approved_by: (p.approved ?? []).join('\n'), changes_requested_by: (p.changes ?? []).join('\n') };
    for (const [k, v] of Object.entries(meta)) if (v) db.prepare('INSERT INTO item_meta VALUES (?, ?, ?)').run(id, k, v);
    (p.comments ?? []).forEach(([author, body], i) => db.prepare('INSERT INTO comments VALUES (?, ?, ?, ?, ?)').run(id, i, author, '2026-01-01T00:00:00Z', body));
  }
  db.close();
  e.ctx.settings.triage.brain_db = path;
}

async function committed(e: TestEnv) {
  const t = await runUntil(e, fakeTask(e, [{ write: { 'src/a.txt': 'good\n' } }]).id, ['REVIEW_READY']);
  const sha = commitTask(e.ctx, t.id, 'Make a good');
  return { t, sha };
}

/** A task you committed and pushed to feature/x yourself, on a repository whose remote is Bitbucket. */
async function pushed(e: TestEnv) {
  const { t, sha } = await committed(e);
  git(e.repo, 'push', '-q', 'origin', `${sha}:refs/heads/feature/x`);
  git(e.repo, 'remote', 'set-url', 'origin', 'https://jo@bitbucket.org/acme/shop.git');
  return { t, sha };
}

describe('pull requests, from brain', () => {
  it('follows a pushed task: opened, changes requested with comments (inbox until seen), merged; then stops', async () => {
    const e = makeEnv();
    const { t } = await pushed(e);
    brain(e, [{ id: 7, state: 'OPEN', branch: 'feature/x' }]);
    const first = await reconcileAll(e.ctx, { fetch: false });
    expect(getTask(e.ctx.db, t.id)).toMatchObject({ status: 'PUSHED', pushedRef: 'origin/feature/x' });
    expect(first.changes).toContain(`T${t.id}: PR #7 open on Bitbucket (into main)`);
    expect(first.problems).toEqual([]);
    expect(inbox(e.ctx)).toEqual([]);

    brain(e, [{ id: 7, state: 'OPEN', branch: 'feature/x', changes: ['Ahsan'], comments: [['Ahsan', 'src/a.txt: Use the existing helper']] }]);
    const second = await reconcileAll(e.ctx, { fetch: false });
    expect(second.changes).toEqual([`T${t.id}: PR #7 → changes requested by Ahsan (orca pr T${t.id})`, `T${t.id}: PR #7 → 1 new comment (orca pr T${t.id})`]);
    expect(activityLine(e.ctx, getTask(e.ctx.db, t.id))).toContain('changes requested by Ahsan');
    expect(taskDetail(e.ctx, getTask(e.ctx.db, t.id)).pullRequest?.comments).toEqual([{ author: 'Ahsan', text: 'src/a.txt: Use the existing helper', at: '2026-01-01T00:00:00Z' }]);
    expect(inbox(e.ctx)).toMatchObject([{ task: `T${t.id}`, kind: 'pull-request', what: 'PR #7: changes requested by Ahsan' }]);
    markPullRequestSeen(e.ctx.db, t.id);
    expect(inbox(e.ctx)).toEqual([]);
    expect((await reconcileAll(e.ctx, { fetch: false })).changes).toEqual([]); // nothing twice

    brain(e, [{ id: 7, state: 'MERGED', branch: 'feature/x', updated: '2026-01-02T00:00:00+00:00' }]);
    expect((await reconcileAll(e.ctx, { fetch: false })).changes).toEqual([`T${t.id}: PR #7 → merged into main`]);
    expect(activityLine(e.ctx, getTask(e.ctx.db, t.id))).toBe(`PR #7 merged into main (orca pr T${t.id})`);
    brain(e, [{ id: 7, state: 'DECLINED', branch: 'feature/x' }]);
    await reconcileAll(e.ctx, { fetch: false });
    expect(getPullRequest(e.ctx.db, t.id)?.pr.state).toBe('MERGED'); // final: not read again
  });

  it("a pull request holding the task's own commit proves it was pushed: COMMITTED → PUSHED, whatever the branch", async () => {
    const e = makeEnv();
    const { t, sha } = await committed(e);
    git(e.repo, 'remote', 'set-url', 'origin', 'git@bitbucket.org:acme/shop.git');
    brain(e, [{ id: 9, state: 'MERGED', branch: 'renamed', commits: ['f'.repeat(40), sha] }]);
    const { changes } = await reconcileAll(e.ctx, { fetch: false });
    expect(changes).toContain(`T${t.id}: its commit is in PR #9 on Bitbucket → PUSHED`);
    expect(getTask(e.ctx.db, t.id)).toMatchObject({ status: 'PUSHED', pushedRef: `origin/${getTask(e.ctx.db, t.id).branchName}` });
  });

  it('same branch name but other commits proves nothing: the task stays COMMITTED', async () => {
    const e = makeEnv();
    const { t } = await committed(e);
    git(e.repo, 'remote', 'set-url', 'origin', 'git@bitbucket.org:acme/shop.git');
    brain(e, [{ id: 9, state: 'OPEN', branch: getTask(e.ctx.db, t.id).branchName!, commits: ['a'.repeat(40)] }]);
    await reconcileAll(e.ctx, { fetch: false });
    expect(getTask(e.ctx.db, t.id).status).toBe('COMMITTED');
    expect(getPullRequest(e.ctx.db, t.id)?.pr).toMatchObject({ state: 'OPEN', id: 9 });
  });

  it('brain missing, too old, or without pull request details: told in sync, nothing changes', async () => {
    const e = makeEnv();
    const { t } = await pushed(e);
    e.ctx.settings.triage.brain_db = join(e.root, 'nope.db');
    expect((await reconcileAll(e.ctx, { fetch: false })).problems[0]).toMatch(/no brain store/);
    brain(e, [{ id: 7, state: 'OPEN', branch: 'feature/x' }], { noMeta: true });
    expect((await reconcileAll(e.ctx, { fetch: false })).problems[0]).toMatch(/no pull request details yet/);
    expect(getPullRequest(e.ctx.db, t.id)).toBeNull();
    brain(e, [{ id: 7, state: 'OPEN', branch: 'feature/x' }], { syncedAt: '2020-01-01T00:00:00Z' });
    const old = await reconcileAll(e.ctx, { fetch: false });
    expect(old.problems[0]).toMatch(/brain last synced \d+h ago/);
    expect(getPullRequest(e.ctx.db, t.id)?.pr.state).toBe('OPEN'); // still read
  });

  it('a non-Bitbucket remote is never looked up', async () => {
    const e = makeEnv();
    const { t } = await committed(e); // remote ../origin.git
    e.ctx.settings.triage.brain_db = join(e.root, 'nope.db');
    expect((await reconcileAll(e.ctx, { fetch: false })).problems).toEqual([]);
    expect(getPullRequest(e.ctx.db, t.id)).toBeNull();
  });
});

describe('parseBitbucketRemote', () => {
  it('reads workspace and repository from https and ssh remotes; ignores other hosts', () => {
    expect(parseBitbucketRemote('https://me@bitbucket.org/acme-co/shop-site.git')).toEqual({ workspace: 'acme-co', slug: 'shop-site' });
    expect(parseBitbucketRemote('git@bitbucket.org:acme/shop.git')).toEqual({ workspace: 'acme', slug: 'shop' });
    expect(parseBitbucketRemote('ssh://git@bitbucket.org/acme/shop')).toEqual({ workspace: 'acme', slug: 'shop' });
    expect(parseBitbucketRemote('https://github.com/acme/shop.git')).toBeNull();
    expect(parseBitbucketRemote('../origin.git')).toBeNull();
  });
});
