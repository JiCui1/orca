// Noticing what you did outside orca (docs/outside-orca.md). Every few
// minutes (settings scheduler.outside_check_minutes) orca fetches each
// project's remote and compares its unfinished tasks with what git shows:
//   you committed the task's work on its branch  -> COMMITTED (your commit)
//   the task's commit is on a remote branch       -> PUSHED (that branch)
//   the same changes are on the remote base branch under another commit
//     (squash / rebase merge)                     -> a notice: mark it done?
//   you edited files after the evidence report    -> a notice: orca recheck
//   its worktree is gone                          -> a notice
// Then pull requests, from your brain store (scheduler/pull-requests.ts): merged,
// declined, approved, changes requested, comments.
// Only facts git proves change a task's state; anything likely is a notice
// for you to confirm. Read-only for your work: `git fetch` updates
// remote-tracking refs, nothing else is written to your repository.

import { execFile, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { recordOutcome } from '../actions/track-record.ts';
import { taskLogDir } from '../config/paths.ts';
import { recordEvent } from '../db/events.ts';
import { listTasks, transitionTask, updateTask } from '../db/tasks.ts';
import type { Task } from '../domain/types.ts';
import { readEvidence } from '../verification/evidence.ts';
import { checkPullRequests } from './pull-requests.ts';
import { checkStacks } from './stack.ts';
import { git, gitTry, statusPorcelain, workingTreeHash } from '../workspace/git.ts';
import { currentBranch } from '../workspace/main-checkout.ts';
import { isAncestor } from '../workspace/merge-check.ts';
import { workBranchFor } from '../workspace/worktree.ts';
import { type OrcaContext, projectForTask } from './context.ts';
import type { RunTracker } from './tracker.ts';

export interface TaskNotice {
  kind: 'merged_likely' | 'edited' | 'partial_commit' | 'gone' | 'stack_conflict';
  text: string;
  ref?: string;
  at: string;
}

export const parseNotice = (task: Pick<Task, 'notice'>): TaskNotice | null => (task.notice ? (JSON.parse(task.notice) as TaskNotice) : null);

const WATCHED = ['REVIEW_READY', 'DONE', 'COMMITTED'] as const;

/** Tasks git can tell something new about (a DONE task only while uncommitted, with its worktree). */
const watchedTasks = (ctx: OrcaContext): Task[] =>
  listTasks(ctx.db, { statuses: [...WATCHED] }).filter((t) => t.status !== 'DONE' || (!t.commitSha && Boolean(t.workspacePath)));

/** `git fetch` without prompts; false when offline or the remote refuses (the last fetch's refs are used). */
function fetchRemote(repo: string, remote: string): Promise<boolean> {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  if (!env.GIT_SSH_COMMAND) env.GIT_SSH_COMMAND = 'ssh -o BatchMode=yes';
  return new Promise((resolve) => execFile('git', ['fetch', '--quiet', '--prune', remote], { cwd: repo, env, timeout: 60_000 }, (err) => resolve(!err)));
}

/** The remote branch holding `sha`: one whose tip is it, else one that contains it (merged). */
function remoteBranchWith(repo: string, remote: string, sha: string): string | null {
  const refs = (gitTry(repo, ['for-each-ref', '--contains', sha, '--format=%(objectname) %(refname:short)', `refs/remotes/${remote}/`]) ?? '')
    .split('\n')
    .filter(Boolean)
    .map((l) => l.split(' ') as [string, string])
    .filter(([, name]) => name !== `${remote}/HEAD` && name !== remote);
  return (refs.find(([tip]) => tip === sha) ?? refs[0])?.[1] ?? null;
}

/** True if the change base..tree is already contained in `target` (its reverse applies cleanly there). */
export function changeAlreadyIn(repo: string, base: string, tree: string, target: string): boolean {
  const patch = gitTry(repo, ['diff', '--binary', base, tree]);
  if (!patch) return false;
  const dir = mkdtempSync(join(tmpdir(), 'orca-merged-'));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: join(dir, 'index') };
    git(repo, ['read-tree', target], env);
    return spawnSync('git', ['apply', '--cached', '--reverse', '--check', '-'], { cwd: repo, env, input: `${patch}\n`, encoding: 'utf8' }).status === 0;
  } catch {
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const notice = (kind: TaskNotice['kind'], text: string, ref?: string): TaskNotice => ({ kind, text, ref, at: new Date().toISOString() });

/** Compares one task with git; returns what changed (for `orca sync`), or null. */
export function reconcileTask(ctx: OrcaContext, task: Task): string | null {
  const { cfg } = projectForTask(ctx, task);
  const repo = cfg.repository;
  const ws = task.workspacePath;
  const id = `T${task.id}`;
  let status = task.status;
  let sha = task.commitSha;
  let changed: string | null = null;
  let note: TaskNotice | null = null;
  const branch = workBranchFor(task);
  // A main-checkout task whose checkout you switched to another branch: its files say nothing about the task.
  const wsShowsTask = Boolean(ws && existsSync(ws) && (!task.homeBranch || currentBranch(ws) === branch));

  if (ws && !existsSync(ws) && status !== 'COMMITTED') {
    note = notice('gone', `its worktree ${ws} is gone: orca stop ${id} to close it, or orca retry ${id}`);
  }

  // 1. You committed the task's work yourself.
  if ((status === 'REVIEW_READY' || (status === 'DONE' && !sha)) && wsShowsTask && task.baseCommit && !task.stackedOn) {
    const head = gitTry(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
    if (head && head !== task.baseCommit && isAncestor(repo, task.baseCommit, head)) {
      if (statusPorcelain(ws!) === '') {
        if (status === 'REVIEW_READY') recordOutcome(ctx, task, 'accepted');
        if (transitionTask(ctx.db, task.id, 'COMMITTED', { from: [status], patch: { commitSha: head, notice: null, currentActivity: null }, event: { sha: head, outside: true } })) {
          recordEvent(ctx.db, 'outside.committed', { taskId: task.id, payload: { sha: head, branch } });
          changed = `${id}: you committed it (${head.slice(0, 10)} on ${branch}) → COMMITTED`;
          status = 'COMMITTED';
          sha = head;
        }
      } else {
        note = notice('partial_commit', `you committed on ${branch}, but its worktree still has uncommitted changes: commit the rest and orca notices`);
      }
    }
  }

  // 2. Its commit is on the remote (pushed, or merged into a remote branch).
  if (status === 'COMMITTED' && sha) {
    const ref = remoteBranchWith(repo, cfg.remote, sha);
    if (ref && transitionTask(ctx.db, task.id, 'PUSHED', { from: ['COMMITTED'], patch: { pushedRef: ref, notice: null, currentActivity: null }, event: { ref, sha, outside: true } })) {
      recordEvent(ctx.db, 'outside.pushed', { taskId: task.id, payload: { ref, sha } });
      return `${changed ? `${changed}; ` : `${id}: `}its commit is on ${ref} → PUSHED`;
    }
  }

  // 3. The same changes landed on the remote base branch another way (squash / rebase / by hand).
  const base = task.baseBranch ?? cfg.base_branch;
  const remoteBase = gitTry(repo, ['rev-parse', '--verify', '--quiet', `refs/remotes/${cfg.remote}/${base}`]);
  const tree = sha ? `${sha}^{tree}` : task.verifiedTree;
  if (!note && (status === 'REVIEW_READY' || status === 'COMMITTED') && remoteBase && task.baseCommit && tree && remoteBase !== task.baseCommit) {
    if (changeAlreadyIn(repo, task.baseCommit, tree, remoteBase)) {
      note = notice('merged_likely', `the same changes are on ${cfg.remote}/${base} (${remoteBase.slice(0, 10)}), probably merged as a squash or rebase: if so, mark it done (orca done ${id})`, `${cfg.remote}/${base}`);
    }
  }

  // 4. You edited it after the evidence report.
  if (!note && status === 'REVIEW_READY' && wsShowsTask) {
    const ev = readEvidence(taskLogDir(ctx.paths, task.id));
    const now = ev ? workingTreeHash(ws!) : null;
    if (ev && now && now !== ev.tree) {
      const files = (gitTry(repo, ['diff', '--name-only', ev.tree, now]) ?? '').split('\n').filter(Boolean);
      note = notice('edited', `you changed ${files.length} file${files.length === 1 ? '' : 's'} since the evidence (${files.slice(0, 3).join(', ')}${files.length > 3 ? ', ...' : ''}): orca recheck ${id} checks it again`);
    }
  }

  const before = parseNotice(task);
  if (before?.kind === 'stack_conflict' && !note) return changed; // scheduler/stack.ts owns that one
  if ((before?.kind ?? null) !== (note?.kind ?? null) || before?.text !== note?.text) {
    if (status === task.status) updateTask(ctx.db, task.id, { notice: note ? JSON.stringify(note) : null });
    if (note) recordEvent(ctx.db, 'outside.noticed', { taskId: task.id, payload: { kind: note.kind, ref: note.ref ?? null } });
    if (note && !changed) changed = `${id}: ${note.text}`;
  }
  return changed;
}

/** Fetches each project with watched tasks, reconciles them, then checks pull requests. Returns what changed. */
export async function reconcileAll(ctx: OrcaContext, opts: { fetch?: boolean } = {}): Promise<{ changes: string[]; offline: string[]; problems: string[] }> {
  const tasks = watchedTasks(ctx);
  const offline: string[] = [];
  if (opts.fetch !== false) {
    const projects = new Map(tasks.map((t) => [t.projectId, projectForTask(ctx, t).cfg]));
    for (const cfg of projects.values()) if (!(await fetchRemote(cfg.repository, cfg.remote))) offline.push(cfg.name);
  }
  const changes: string[] = [];
  for (const t of watchedTasks(ctx)) {
    try {
      const c = reconcileTask(ctx, t);
      if (c) changes.push(c);
    } catch {
      // one broken task must not stop the others
    }
  }
  changes.push(...checkStacks(ctx)); // next-PR tasks: the earlier PR changed or merged (needs the fetch above)
  let prs: { changes: string[]; problems: string[] };
  try {
    prs = checkPullRequests(ctx);
  } catch (err) {
    prs = { changes: [], problems: [`pull requests: ${err instanceof Error ? err.message : String(err)}`] };
  }
  return { changes: [...changes, ...prs.changes], offline, problems: prs.problems };
}

/** Called each tick: a background pass every scheduler.outside_check_minutes. */
export function maybeReconcile(ctx: OrcaContext, tracker: RunTracker): void {
  const minutes = ctx.settings.scheduler.outside_check_minutes;
  if (!minutes || tracker.reconciling || Date.now() - tracker.lastReconcileAt < minutes * 60_000) return;
  tracker.reconciling = true;
  tracker.lastReconcileAt = Date.now();
  void reconcileAll(ctx)
    .then(({ changes }) => {
      for (const c of changes) if (c.includes('→')) ctx.notify('orca noticed', c);
    })
    .catch(() => undefined)
    .finally(() => {
      tracker.reconciling = false;
    });
}
