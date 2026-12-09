// Where the work of an earlier (non-orca) session is now, so a new task can
// continue it: committed on a branch, already merged into the base branch,
// or still uncommitted in the main checkout (which a task can't see).
// Read-only git queries.

import type { ProjectConfig } from '../config/project-config.ts';
import { branchExists, gitTry, revParse } from '../workspace/git.ts';
import { isAncestor } from '../workspace/merge-check.ts';
import { currentBranch } from '../workspace/main-checkout.ts';
import type { SessionInfo } from './claude.ts';

export interface SessionWork {
  branch: string | null;
  /** Branch exists locally / on the remote. */
  local: boolean;
  remote: boolean;
  /** Branch is fully merged into the base branch. */
  mergedIntoBase: boolean;
  /** Commits on the branch that the base branch doesn't have. */
  commitsAhead: number;
  /** Current branch of the main checkout. */
  mainCheckoutBranch: string | null;
  /** Files the session changed that are uncommitted in the main checkout right now. */
  uncommitted: string[];
  /** What to do, in one sentence. */
  advice: string;
  /** Pass as start_from when creating the task, if it should continue the branch. */
  startFrom: string | null;
}

/** Files with uncommitted changes (staged, unstaged or untracked), relative to the repo root. */
function uncommittedFiles(repo: string): string[] {
  const changed = gitTry(repo, ['diff', '--name-only', 'HEAD']) ?? '';
  const untracked = gitTry(repo, ['ls-files', '--others', '--exclude-standard']) ?? '';
  return `${changed}\n${untracked}`.split('\n').filter(Boolean);
}

export function sessionWork(cfg: ProjectConfig, s: SessionInfo): SessionWork {
  const repo = cfg.repository;
  const base = cfg.base_branch;
  const branch = s.branch && s.branch !== 'HEAD' ? s.branch : null;
  const onBase = branch === null || branch === base;
  const local = branch !== null && branchExists(repo, branch);
  const remote = branch !== null && revParse(repo, `refs/remotes/${cfg.remote}/${branch}`) !== null;
  const tip = branch ? (revParse(repo, `refs/heads/${branch}`) ?? revParse(repo, `refs/remotes/${cfg.remote}/${branch}`)) : null;
  const baseSha = revParse(repo, `refs/heads/${base}`) ?? revParse(repo, `refs/remotes/${cfg.remote}/${base}`);
  const mergedIntoBase = !onBase && tip !== null && baseSha !== null && isAncestor(repo, tip, baseSha);
  const commitsAhead = !onBase && tip && baseSha ? Number(gitTry(repo, ['rev-list', '--count', `${baseSha}..${tip}`]) ?? 0) : 0;

  // filesChanged is relative to the session's cwd, which may be a folder inside the repo.
  const prefix = s.cwd === repo ? '' : `${s.cwd.slice(repo.length + 1)}/`;
  const relFiles = new Set(s.filesChanged.map((f) => `${prefix}${f}`));
  const mainCheckoutBranch = currentBranch(repo);
  const uncommitted = uncommittedFiles(repo).filter((f) => relFiles.has(f));

  let advice: string;
  let startFrom: string | null = null;
  if (uncommitted.length) {
    advice = `${uncommitted.length} of the files it changed have uncommitted changes in the main checkout (on ${mainCheckoutBranch ?? 'a detached HEAD'}): ${uncommitted.slice(0, 5).join(', ')}. A task can't see uncommitted work: ask the human to commit (and push) it first, or confirm the changes are unrelated.`;
  } else if (onBase) {
    advice = `The session worked on ${base} directly; start from the base branch (no start_from).`;
  } else if (!local && !remote) {
    advice = `Branch ${branch} no longer exists; start from the base branch and describe what to redo.`;
  } else if (mergedIntoBase) {
    advice = `Branch ${branch} is already merged into ${base}; start from the base branch (no start_from).`;
  } else {
    startFrom = branch;
    advice = `Branch ${branch} has ${commitsAhead} commit(s) not in ${base}${remote ? '' : ' (local only, not pushed)'}; continue it with start_from "${branch}".`;
  }
  return { branch, local, remote, mergedIntoBase, commitsAhead, mainCheckoutBranch, uncommitted, advice, startFrom };
}
