// Thin wrapper over the git CLI. Always argument arrays, never shell strings.

import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export class GitError extends Error {}

/** Runs git and returns trimmed stdout. Throws GitError on non-zero exit. */
export function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = process.env): string {
  const r = spawnSync('git', args, { cwd, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.error) throw new GitError(`git ${args[0]}: ${r.error.message}`);
  if (r.status !== 0) {
    throw new GitError(`git ${args.join(' ')} failed: ${(r.stderr || r.stdout).trim()}`);
  }
  return r.stdout.trim();
}

/**
 * git commands that talk to a remote (ls-remote, clone) with a time limit
 * and no interactive prompts: a missing login fails instead of hanging.
 */
export function gitNetwork(cwd: string, args: string[], timeoutMs = 60_000): string {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  if (!env.GIT_SSH_COMMAND) env.GIT_SSH_COMMAND = 'ssh -o BatchMode=yes';
  const r = spawnSync('git', args, { cwd, env, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 });
  if (r.error) throw new GitError(`git ${args[0]}: ${r.error.message}`);
  if (r.status !== 0) throw new GitError(`git ${args[0]} failed: ${(r.stderr || r.stdout).trim()}`);
  return r.stdout.trim();
}

/** Like git() but returns null instead of throwing. */
export function gitTry(cwd: string, args: string[]): string | null {
  try {
    return git(cwd, args);
  } catch {
    return null;
  }
}

export function isGitRepo(path: string): boolean {
  return gitTry(path, ['rev-parse', '--git-dir']) !== null;
}

export function revParse(cwd: string, ref: string): string | null {
  return gitTry(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
}

export function branchExists(cwd: string, branch: string): boolean {
  return gitTry(cwd, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]) !== null;
}

/** True for a repository's main working tree (as opposed to a linked worktree). */
export function isMainWorktree(path: string): boolean {
  const dir = gitTry(path, ['rev-parse', '--path-format=absolute', '--git-dir']);
  const common = gitTry(path, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  return dir !== null && dir === common;
}

/** `git status --porcelain` output; empty string means clean. */
export function statusPorcelain(cwd: string): string {
  return git(cwd, ['status', '--porcelain', '--untracked-files=all']);
}

/**
 * Hash of the full working tree contents (tracked + untracked, honoring
 * .gitignore) without touching the real index. Used to prove the code that
 * gets committed is exactly the code that passed verification.
 *
 * Starts from a copy of the worktree's real index so git's stat cache skips
 * unchanged files (fast on big repos); `add -A` then makes the copy match
 * the working tree exactly. Falls back to HEAD if the copy fails.
 */
export function workingTreeHash(cwd: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'orca-index-'));
  const tmpIndex = join(dir, 'index');
  const env = { ...process.env, GIT_INDEX_FILE: tmpIndex };
  try {
    try {
      const real = git(cwd, ['rev-parse', '--path-format=absolute', '--git-path', 'index']);
      if (!existsSync(real)) throw new Error('no index');
      copyFileSync(real, tmpIndex);
      git(cwd, ['add', '-A'], env);
    } catch {
      rmSync(tmpIndex, { force: true });
      git(cwd, ['read-tree', 'HEAD'], env);
      git(cwd, ['add', '-A'], env);
    }
    return git(cwd, ['write-tree'], env);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function isValidBranchName(name: string): boolean {
  if (!name || name.startsWith('-')) return false;
  return spawnSync('git', ['check-ref-format', '--branch', name]).status === 0;
}

export function remoteUrl(cwd: string, remote: string): string | null {
  return gitTry(cwd, ['remote', 'get-url', remote]);
}

/**
 * Where new work on `branch` should start: the local branch or the
 * remote-tracking one (`<remote>/<branch>`), whichever is newer. If the
 * local branch is behind the remote (you haven't pulled), the remote one
 * wins; if it has unpushed commits or diverged, the local one wins.
 * Null if neither exists.
 */
export function resolveBaseRef(repo: string, branch: string, remote: string): { ref: string; sha: string } | null {
  const local = revParse(repo, `refs/heads/${branch}`);
  const remoteRef = `${remote}/${branch}`;
  const tracking = revParse(repo, `refs/remotes/${remoteRef}`);
  if (local && tracking) {
    const behind = local !== tracking && gitTry(repo, ['merge-base', '--is-ancestor', local, tracking]) !== null;
    return behind ? { ref: remoteRef, sha: tracking } : { ref: branch, sha: local };
  }
  if (local) return { ref: branch, sha: local };
  if (tracking) return { ref: remoteRef, sha: tracking };
  const other = revParse(repo, branch); // a tag or other ref name
  return other ? { ref: branch, sha: other } : null;
}
