// Validates the branches a human chose for a task (through the CLI or the
// coordinator): where it starts (base / start_from) and the name its work
// is pushed under. Names come from the human, but are still checked: they
// must be valid, exist where they should, and never be the base branch.

import type { ProjectConfig } from '../config/project-config.ts';
import type { Db } from '../db/database.ts';
import { listTasks } from '../db/tasks.ts';
import { FINISHED } from '../domain/task-states.ts';
import { conventionBranch } from '../workspace/branches.ts';
import { isValidBranchName, resolveBaseRef } from '../workspace/git.ts';

export interface BranchChoice {
  /** Branch to start from and compare against instead of the project's base_branch (e.g. master for a hotfix). */
  base?: string;
  /** Existing branch to continue (earlier work). */
  startFrom?: string;
  /** New branch name to push the work under (e.g. hotfix/acme-qc-mail). */
  branch?: string;
}

export interface TaskBranches {
  baseBranch?: string;
  startRef?: string;
  pushBranch?: string;
  branchAuto?: boolean;
  onBase?: boolean;
}

/** True when the project works directly on its base branch (personal projects): workspace.direct, else settings projects.direct_roots. */
export function worksOnBase(settings: { projects: { direct_roots: readonly string[] } }, cfg: ProjectConfig): boolean {
  if (cfg.workspace.direct !== undefined) return cfg.workspace.direct;
  return settings.projects.direct_roots.some((r) => cfg.repository === r || cfg.repository.startsWith(`${r.replace(/\/+$/, '')}/`));
}

/**
 * For a project that works on its base branch: a task with no branch of its
 * own (or the base branch named) works on the base branch; a named branch,
 * a start branch, a base override or dependencies keep the usual rules.
 */
export function directChoice<T extends BranchChoice & { newPr?: boolean; nextPr?: boolean }>(direct: boolean, cfg: ProjectConfig, choice: T, depsOnBase: readonly boolean[]): { choice: T; onBase: boolean } {
  // A next step of a feature on the base branch continues there too (one dependency, same PR); anything else with dependencies gets a branch.
  const deps = depsOnBase.length && !(depsOnBase.length === 1 && depsOnBase[0] && !choice.newPr && !choice.nextPr);
  if (!direct || choice.startFrom || deps || (choice.base && stripRemote(cfg, choice.base) !== cfg.base_branch)) return { choice, onBase: false };
  if (choice.branch && stripRemote(cfg, choice.branch) !== cfg.base_branch) return { choice, onBase: false };
  return { choice: { ...choice, branch: undefined, base: undefined }, onBase: true };
}

/**
 * Names the branch of a task the human didn't name, in the repository's own
 * convention (features/ACME-1202-..., bugfixes/qa-118-...), so work never
 * sits on an orca/T<id> branch. Continuing a branch keeps that branch.
 * `alsoTaken`: names given to tasks created in the same batch.
 */
export function nameTaskBranch(db: Db, cfg: ProjectConfig, projectId: number, branches: TaskBranches, task: { title: string; description?: string; ticket?: string }, alsoTaken: Iterable<string> = []): TaskBranches {
  if (branches.pushBranch || branches.startRef || branches.onBase) return branches;
  return { ...branches, pushBranch: conventionBranch(cfg.repository, cfg.remote, task, takenBranches(db, projectId, alsoTaken)), branchAuto: true };
}

/** Branch names given to the project's unfinished tasks (they may not exist in git yet), plus `also`. */
export function takenBranches(db: Db, projectId: number, also: Iterable<string> = []): Set<string> {
  return new Set([...also, ...listTasks(db, { projectId }).filter((t) => !FINISHED.includes(t.status)).flatMap((t) => (t.pushBranch ? [t.pushBranch] : []))]);
}

const stripRemote = (cfg: ProjectConfig, name: string) => name.trim().replace(new RegExp(`^${cfg.remote}/`), '');

/**
 * Checks a task's branch choices. `depBases` are the base branches of the
 * tasks it depends on: a dependent task builds on their commits, so it must
 * have the same base.
 */
export function checkTaskBranches(cfg: ProjectConfig, choice: BranchChoice, depBases: string[]): TaskBranches {
  let baseBranch: string | undefined;
  if (choice.base) {
    const b = stripRemote(cfg, choice.base);
    if (!isValidBranchName(b)) throw new Error(`invalid base branch "${choice.base}"`);
    if (!resolveBaseRef(cfg.repository, b, cfg.remote)) throw new Error(`base branch "${b}" not found in ${cfg.repository} (locally or as ${cfg.remote}/${b})`);
    if (b !== cfg.base_branch) baseBranch = b;
  }
  const base = baseBranch ?? cfg.base_branch;
  const other = depBases.find((d) => d !== base);
  if (other) throw new Error(`a dependency starts from ${other}, this task from ${base}; dependent tasks must share a base branch`);

  const startRef = choice.startFrom ? checkStartBranch({ ...cfg, base_branch: base }, choice.startFrom, depBases.length) : undefined;
  // Continuing a branch pushes back onto it, so it can't be the project's base either.
  if (startRef === cfg.base_branch) throw new Error(`${startRef} is the project's base branch; orca never pushes onto it`);

  let pushBranch: string | undefined;
  if (choice.branch) {
    const b = stripRemote(cfg, choice.branch);
    if (!isValidBranchName(b) || b.startsWith('orca/')) throw new Error(`invalid branch name "${choice.branch}"`);
    if (b === base || b === cfg.base_branch) throw new Error(`${b} is a base branch; orca never pushes onto it. Pick a new name like hotfix/<what>`);
    if (b !== startRef && resolveBaseRef(cfg.repository, b, cfg.remote)) {
      throw new Error(`branch "${b}" already exists; pick a new name, or continue it with start_from "${b}"`);
    }
    if (b !== startRef) pushBranch = b;
  }
  return { baseBranch, startRef, pushBranch };
}

/**
 * Validates a branch to start a task from (continuing earlier work) and
 * returns its name without a "<remote>/" prefix. It must exist locally or
 * as a remote-tracking branch; it can't be combined with dependencies.
 */
export function checkStartBranch(cfg: ProjectConfig, name: string, dependencyCount: number): string {
  if (dependencyCount > 0) throw new Error('a task starts either from a branch or from its dependencies, not both');
  const branch = stripRemote(cfg, name);
  if (!isValidBranchName(branch)) throw new Error(`invalid branch name "${name}"`);
  if (branch === cfg.base_branch) throw new Error(`${branch} is the base branch; tasks start from it by default (leave start_from empty)`);
  if (!resolveBaseRef(cfg.repository, branch, cfg.remote)) {
    throw new Error(`branch "${branch}" not found in ${cfg.repository} (locally or as ${cfg.remote}/${branch}); if it was never committed or pushed, commit or push it first`);
  }
  return branch;
}
