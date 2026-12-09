// Which Node.js a task's worktree uses (vite+ / `vp`). Projects often pin
// an old Node (.nvmrc, package.json engines). By default orca's worktrees
// use the current LTS instead; `workspace.node_version` in the project
// config picks another version, or "project" to keep the project's own pin.
//
// Two ways, both outside the repository's tracked files:
// - VP_NODE_VERSION in the environment of everything orca runs there
//   (agents, setup, tests, approved commands, the panel's terminal);
// - an untracked .node-version in orca's worktrees (never the main
//   checkout), for shells you open there yourself. It is listed in the
//   repo's .git/info/exclude so it never shows in diffs or gets committed.
//   Skipped when the project tracks its own .node-version.

import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { ProjectConfig } from '../config/project-config.ts';
import { git, gitTry } from './git.ts';

type NodeCfg = Pick<ProjectConfig, 'workspace'>;

/** The version spec to use ("lts", "26", "18.20.8"), or null to keep the project's own. */
export function nodeSpec(cfg: NodeCfg): string | null {
  const v = cfg.workspace.node_version.trim();
  return v === 'project' || !v ? null : v;
}

/** Environment that selects the Node version for vite+ shims. */
export function nodeEnv(cfg: NodeCfg): Record<string, string> {
  const spec = nodeSpec(cfg);
  return spec ? { VP_NODE_VERSION: spec } : {};
}

/** The project's verification env plus the Node selection (an explicit VP_NODE_VERSION in it wins). */
export function projectEnv(cfg: Pick<ProjectConfig, 'workspace' | 'verification'>): Record<string, string> {
  return { ...nodeEnv(cfg), ...cfg.verification.env };
}

/** Resolves a spec to an exact version with vp (e.g. "lts" -> "26.13.0"); null if vp is missing or fails. */
function resolveVersion(spec: string): string | null {
  const r = spawnSync('vp', ['env', 'exec', '--node', spec, 'node', '-p', 'process.versions.node'], { encoding: 'utf8', timeout: 120_000 });
  const v = r.status === 0 ? r.stdout.trim().split('\n').at(-1) : null;
  return v && /^\d+\.\d+\.\d+$/.test(v) ? v : null;
}

const EXCLUDE_LINE = '/.node-version';

/**
 * Writes .node-version into an orca worktree. Returns the version written,
 * or why it was skipped.
 */
export function pinWorktreeNode(cfg: NodeCfg, worktree: string): { version: string } | { skipped: string } {
  const spec = nodeSpec(cfg);
  if (!spec) return { skipped: 'node_version: project' };
  if (gitTry(worktree, ['ls-files', '--error-unmatch', '.node-version']) !== null) return { skipped: 'the project tracks .node-version' };
  const file = join(worktree, '.node-version');
  if (existsSync(file) && !isOurs(worktree)) return { skipped: 'an untracked .node-version already exists' };
  const version = resolveVersion(spec);
  if (!version) return { skipped: `vp could not resolve Node "${spec}" (is vite+ installed?)` };
  excludeFromGit(worktree);
  writeFileSync(file, `${version}\n`);
  return { version };
}

/** True when .node-version is already hidden by our exclude line (so we wrote it earlier). */
function isOurs(worktree: string): boolean {
  return readExclude(worktree).split('\n').includes(EXCLUDE_LINE);
}

function excludePath(worktree: string): string {
  // info/exclude is shared by all worktrees of a repository.
  return resolve(worktree, git(worktree, ['rev-parse', '--git-path', 'info/exclude']));
}

function readExclude(worktree: string): string {
  const p = excludePath(worktree);
  return existsSync(p) ? readFileSync(p, 'utf8') : '';
}

function excludeFromGit(worktree: string): void {
  const current = readExclude(worktree);
  if (current.split('\n').includes(EXCLUDE_LINE)) return;
  const sep = current && !current.endsWith('\n') ? '\n' : '';
  mkdirSync(dirname(excludePath(worktree)), { recursive: true });
  appendFileSync(excludePath(worktree), `${sep}# orca: Node version pin in orca worktrees (workspace.node_version)\n${EXCLUDE_LINE}\n`);
}
