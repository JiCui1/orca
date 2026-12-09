// Pull request status (docs/outside-orca.md, "pull requests"). After the git
// pass, orca looks in your brain store (which syncs Bitbucket) for the pull
// requests of tasks whose branch reached the remote:
//   COMMITTED, and a pull request holds the task's own commit -> PUSHED (proof)
//   PUSHED / DONE (committed): merged, declined, approved, changes requested,
//   new comments -> recorded on the task, shown, notified; never acted on.
// Read-only: no token, no network; orca never touches a pull request.
// Comment text is untrusted: shown to you (and to orca chat, as data).

import { recordEvent } from '../db/events.ts';
import { getPullRequest, type PrRecord, type PullRequest, savePullRequest } from '../db/pull-requests.ts';
import { listTasks, transitionTask } from '../db/tasks.ts';
import type { Task } from '../domain/types.ts';
import { type BrainPullRequests, openBrainPullRequests, parseBitbucketRemote } from '../workspace/brain-pull-requests.ts';
import { gitTry } from '../workspace/git.ts';
import { workBranchFor } from '../workspace/worktree.ts';
import { type OrcaContext, projectForTask } from './context.ts';

const FINAL: readonly PullRequest['state'][] = ['MERGED', 'DECLINED', 'SUPERSEDED'];

/** The branch a task's pull request would come from, or null (e.g. pushed straight to the base branch). */
function sourceBranch(task: Task, remote: string, base: string): string | null {
  const branch = task.pushedRef ? task.pushedRef.replace(new RegExp(`^${remote.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/`), '') : workBranchFor(task);
  return branch && branch !== base ? branch : null;
}

/** Why a pull request needs you now, or null. Seen (orca pr) hides it until it changes again. */
export function prAttention(rec: PrRecord | null): string | null {
  const pr = rec?.pr;
  if (!pr || pr.state === 'NONE' || pr.state === 'MERGED' || pr.state === 'SUPERSEDED') return null;
  if (rec.seenAt && Date.parse(pr.updatedOn ?? '') <= Date.parse(rec.seenAt)) return null;
  if (pr.state === 'DECLINED') return `PR #${pr.id} was declined`;
  if (pr.changesRequested?.length) return `PR #${pr.id}: changes requested by ${pr.changesRequested.join(', ')}`;
  if (pr.commentCount) return `PR #${pr.id}: ${pr.commentCount} comment${pr.commentCount === 1 ? '' : 's'}`;
  if (pr.approvals?.length) return `PR #${pr.id} approved by ${pr.approvals.join(', ')}: merge it on Bitbucket`;
  return null;
}

/** One line on the pull request, for the activity line and orca pr. */
export function prLine(pr: PullRequest): string {
  if (pr.state === 'NONE') return 'no pull request yet';
  const head = `PR #${pr.id}`;
  if (pr.state === 'MERGED') return `${head} merged into ${pr.target ?? 'its target'}`;
  if (pr.state === 'DECLINED') return `${head} declined`;
  if (pr.state === 'SUPERSEDED') return `${head} superseded`;
  const bits = [`${head} open into ${pr.target ?? '?'}`];
  if (pr.approvals?.length) bits.push(`approved by ${pr.approvals.join(', ')}`);
  if (pr.changesRequested?.length) bits.push(`changes requested by ${pr.changesRequested.join(', ')}`);
  if (pr.commentCount) bits.push(`${pr.commentCount} comment${pr.commentCount === 1 ? '' : 's'}`);
  return bits.join(', ');
}

/** What changed between two checks, phrased for a notification ("→" marks ones worth a pop-up). */
function describe(id: string, before: PullRequest | undefined, pr: PullRequest): string[] {
  if (pr.state === 'NONE') return [];
  const head = `${id}: PR #${pr.id}`;
  if (!before || before.state === 'NONE' || before.id !== pr.id) {
    if (FINAL.includes(pr.state)) return [`${head} → ${prLine(pr).replace(`PR #${pr.id} `, '')}`];
    return [`${head} open on Bitbucket (into ${pr.target ?? '?'})`];
  }
  const out: string[] = [];
  if (before.state !== pr.state) out.push(`${head} → ${prLine(pr).replace(`PR #${pr.id} `, '')}`);
  const newApprovals = (pr.approvals ?? []).filter((a) => !before.approvals?.includes(a));
  if (pr.state === 'OPEN' && newApprovals.length) out.push(`${head} → approved by ${newApprovals.join(', ')}`);
  const newRequests = (pr.changesRequested ?? []).filter((a) => !before.changesRequested?.includes(a));
  if (pr.state === 'OPEN' && newRequests.length) out.push(`${head} → changes requested by ${newRequests.join(', ')} (orca pr ${id})`);
  const more = (pr.commentCount ?? 0) - (before.commentCount ?? 0);
  if (pr.state === 'OPEN' && more > 0) out.push(`${head} → ${more} new comment${more === 1 ? '' : 's'} (orca pr ${id})`);
  return out;
}

const watched = (t: Task): boolean =>
  (t.status === 'COMMITTED' && Boolean(t.commitSha)) || t.status === 'PUSHED' || (t.status === 'DONE' && Boolean(t.commitSha));

const STALE_HOURS = 24;

/** Reads brain for each watched task. Returns what changed, and problems (no brain, brain behind). */
export function checkPullRequests(ctx: OrcaContext, opts: { nowMs?: number } = {}): { changes: string[]; problems: string[] } {
  const changes: string[] = [];
  const problems: string[] = [];
  const nowMs = opts.nowMs ?? Date.now();
  const watchMs = ctx.settings.pull_requests.watch_days * 86_400_000;
  const work = listTasks(ctx.db, { statuses: ['COMMITTED', 'PUSHED', 'DONE'] })
    .filter(watched)
    .map((t) => ({ t, rec: getPullRequest(ctx.db, t.id) }))
    .filter(({ rec }) => !rec || (!FINAL.includes(rec.pr.state) && nowMs - Date.parse(rec.watchingSince) < watchMs))
    .flatMap(({ t, rec }) => {
      const { cfg } = projectForTask(ctx, t);
      const repo = parseBitbucketRemote(gitTry(cfg.repository, ['remote', 'get-url', cfg.remote]) ?? '');
      return repo ? [{ t, rec, repo, branch: sourceBranch(t, cfg.remote, t.baseBranch ?? cfg.base_branch), remote: cfg.remote }] : [];
    });
  if (!work.length) return { changes, problems };

  let brain: BrainPullRequests;
  try {
    brain = openBrainPullRequests(ctx.settings.triage.brain_db);
  } catch (err) {
    return { changes, problems: [`pull requests: ${err instanceof Error ? err.message : String(err)}`] };
  }
  try {
    const age = brain.syncedAt ? (nowMs - Date.parse(brain.syncedAt)) / 3_600_000 : Infinity;
    if (age > STALE_HOURS) problems.push(`pull requests: brain last synced ${brain.syncedAt ? `${Math.round(age)}h ago` : 'never'}, so they may be behind (brain sync; docs/outside-orca.md)`);
    for (const { t, rec, repo, branch, remote } of work) {
      const id = `T${t.id}`;
      const before = rec?.pr;
      const found = brain.find(repo, { commit: t.commitSha, branch });
      const pr: PullRequest = found?.pr ?? { state: 'NONE' };

      // Proof: one of the pull request's commits is the task's own commit, so it reached the remote.
      if (t.status === 'COMMITTED' && found?.byCommit) {
        const ref = `${remote}/${branch ?? `pull-request-${pr.id}`}`;
        if (transitionTask(ctx.db, t.id, 'PUSHED', { from: ['COMMITTED'], patch: { pushedRef: ref, notice: null, currentActivity: null }, event: { ref, sha: t.commitSha, outside: true, pr: pr.id } })) {
          recordEvent(ctx.db, 'outside.pushed', { taskId: t.id, payload: { ref, sha: t.commitSha, pr: pr.id ?? null } });
          changes.push(`${id}: its commit is in PR #${pr.id} on Bitbucket → PUSHED`);
        }
      }
      const said = describe(id, before, pr);
      if (said.length) recordEvent(ctx.db, 'pr.changed', { taskId: t.id, payload: { id: pr.id ?? null, state: pr.state, url: pr.url ?? null } });
      changes.push(...said);
      savePullRequest(ctx.db, t.id, pr);
    }
  } finally {
    brain.close();
  }
  return { changes, problems };
}
