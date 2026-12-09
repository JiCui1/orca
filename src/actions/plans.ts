// Plans: several tasks created together for one request (usually by the
// coordinator), with dependencies between them given by key. Creation is
// all-or-nothing: everything is validated first, then inserted in one
// transaction.

import { transaction } from '../db/database.ts';
import { recordEvent } from '../db/events.ts';
import { getPlan, insertPlan, type Plan } from '../db/plans.ts';
import { getTask, insertTaskRow, listTasks } from '../db/tasks.ts';
import { FINISHED } from '../domain/task-states.ts';
import { type AgentType, parseTaskId, type Task } from '../domain/types.ts';
import type { OrcaContext } from '../scheduler/context.ts';
import { loadProject } from './projects.ts';
import { checkTaskBranches, directChoice, nameTaskBranch, takenBranches, worksOnBase } from './task-branches.ts';
import { conventionBranch } from '../workspace/branches.ts';
import { type Criterion, criteriaColumns } from '../verification/criteria.ts';
import { checkSpec, enforceSpec, type SpecFinding, type SpecInput } from '../verification/spec-check.ts';
import { markTriaged } from './triage.ts';
import { cancelTask } from './tasks.ts';

export interface PlanTaskInput {
  /** Short id used by other tasks of this plan in depends_on, e.g. "model". */
  key: string;
  project: string;
  title: string;
  description: string;
  acceptanceCriteria?: string;
  /** Acceptance criteria with how each is checked (docs/verification.md). */
  checks?: Criterion[];
  /** Path globs the change should stay inside. */
  scope?: string[];
  /** The tracker item this task was delegated from (triage). */
  ticket?: string;
  priority?: number;
  agent?: AgentType;
  /** Keys of EARLIER tasks in this plan, or existing task ids like "T12". */
  dependsOn?: string[];
  /** Existing branch to continue from instead of the base branch. */
  startFrom?: string;
  /** Start from (and compare against) this branch instead of the project's base_branch, e.g. master for a hotfix. */
  base?: string;
  /** New branch name to push the work under, following the repo's convention (e.g. hotfix/x). */
  branch?: string;
  /** Go to review without running tests (only when the human asks). */
  skipTests?: boolean;
  /** Starts the next PR after its single dependency's (scheduler/stack.ts). */
  newPr?: boolean;
}

export interface PlanInput {
  title: string;
  goal?: string;
  tasks: PlanTaskInput[];
}

export const MAX_PLAN_TASKS = 30;
const KEY_RE = /^[a-z][a-z0-9_-]{0,39}$/i;

/** The spec check's view of a plan task. */
export const specInput = (t: Pick<PlanTaskInput, 'title' | 'description' | 'checks' | 'acceptanceCriteria' | 'scope'>): SpecInput => ({
  title: t.title,
  description: t.description,
  checks: t.checks,
  criteriaText: t.acceptanceCriteria,
  scope: t.scope,
});

/**
 * Runs the spec check on a plan without creating anything (orca_check_plan),
 * and says which branch each task would work on: the name you gave, the
 * branch it continues (one dependency, same PR), or the one orca would name
 * in the repository's convention (a new PR).
 */
export function checkPlan(ctx: OrcaContext, input: Pick<PlanInput, 'tasks'>): { key: string; findings: SpecFinding[]; branch: string | null; branchHow: string }[] {
  const byKey = new Map<string, string | null>();
  const onBaseKeys = new Set<string>();
  const named: string[] = [];
  return input.tasks.map((t) => {
    const { row, cfg } = loadProject(ctx, t.project);
    const deps = t.dependsOn ?? [];
    let branch: string | null;
    let branchHow: string;
    if (directChoice(worksOnBase(ctx.settings, cfg), cfg, t, deps.map((ref) => onBaseKeys.has(ref) || refOnBase(ctx, ref))).onBase) {
      [branch, branchHow] = [cfg.base_branch, 'directly on the base branch (personal project)'];
      onBaseKeys.add(t.key);
    }
    else if (t.branch) [branch, branchHow] = [t.branch, 'named by you'];
    else if (t.startFrom) [branch, branchHow] = [t.startFrom, 'continues this existing branch'];
    else if (deps.length === 1 && !t.newPr) {
      const ref = deps[0]!;
      const dep = byKey.has(ref) ? byKey.get(ref)! : (() => {
        try {
          const d = getTask(ctx.db, parseTaskId(ref));
          return d.branchName ?? d.pushBranch;
        } catch {
          return null;
        }
      })();
      [branch, branchHow] = [dep, `continues ${ref}'s branch (same PR)`];
    } else {
      branch = conventionBranch(cfg.repository, cfg.remote, { title: t.title, description: t.description, ticket: t.ticket }, takenBranches(ctx.db, row.id, named));
      named.push(branch);
      branchHow = t.newPr ? "new PR: named in the repo's convention" : "named in the repo's convention";
    }
    byKey.set(t.key, branch);
    return { key: t.key, findings: checkSpec(ctx, cfg, row.id, specInput(t)), branch, branchHow };
  });
}

/** Whether an existing task (a "T12" ref) works on its base branch; false for anything else. */
function refOnBase(ctx: OrcaContext, ref: string): boolean {
  try {
    return Boolean(getTask(ctx.db, parseTaskId(ref)).onBase);
  } catch {
    return false;
  }
}

export function createPlan(ctx: OrcaContext, input: PlanInput): { plan: Plan; tasks: { key: string; task: Task; warnings: string[] }[] } {
  if (!input.title.trim()) throw new Error('a plan needs a title');
  if (!input.tasks.length || input.tasks.length > MAX_PLAN_TASKS) throw new Error(`a plan has 1-${MAX_PLAN_TASKS} tasks`);

  // Validate everything before writing anything.
  const seen = new Map<string, { projectId: number; base: string; onBase: boolean }>();
  const named: string[] = []; // branch names given to earlier tasks of this plan
  const resolved = input.tasks.map((t, i) => {
    const where = `task ${i + 1} ("${t.key}")`;
    if (!KEY_RE.test(t.key) || /^t\d+$/i.test(t.key)) throw new Error(`${where}: key must be a short name like "api" (not a task id)`);
    if (seen.has(t.key)) throw new Error(`${where}: duplicate key`);
    if (!t.title.trim()) throw new Error(`${where}: title is required`);
    const { row, cfg } = loadProject(ctx, t.project);
    const deps: ({ key: string } | { id: number })[] = [];
    const depBases: string[] = [];
    const depsOnBase: boolean[] = [];
    for (const ref of t.dependsOn ?? []) {
      const earlier = seen.get(ref);
      if (earlier) {
        if (earlier.projectId !== row.id) throw new Error(`${where}: depends on "${ref}" in another project`);
        deps.push({ key: ref });
        depBases.push(earlier.base);
        depsOnBase.push(earlier.onBase);
        continue;
      }
      if (input.tasks.some((o) => o.key === ref)) throw new Error(`${where}: "${ref}" must come before the tasks that depend on it`);
      const dep = getTask(ctx.db, parseTaskId(ref)); // throws for unknown refs
      if (dep.projectId !== row.id) throw new Error(`${where}: ${ref} belongs to another project`);
      if (dep.status === 'FAILED' || dep.status === 'CANCELED') throw new Error(`${where}: ${ref} is ${dep.status}`);
      deps.push({ id: dep.id });
      depBases.push(dep.baseBranch ?? cfg.base_branch);
      depsOnBase.push(Boolean(dep.onBase));
    }
    if (t.newPr && (deps.length !== 1 || t.startFrom)) throw new Error(`${where}: new_pr needs exactly one dependency (the last task of the previous PR) and no start_from`);
    const direct = directChoice(worksOnBase(ctx.settings, cfg), cfg, t, depsOnBase);
    const branches = nameTaskBranch(ctx.db, cfg, row.id, { ...checkTaskBranches(cfg, direct.choice, depBases), ...(direct.onBase ? { onBase: true } : {}) }, t, named);
    if (branches.pushBranch) named.push(branches.pushBranch);
    seen.set(t.key, { projectId: row.id, base: branches.baseBranch ?? cfg.base_branch, onBase: Boolean(branches.onBase) });
    const warnings = enforceSpec(checkSpec(ctx, cfg, row.id, specInput(t)), `${where}: `);
    return { t, projectId: row.id, agent: t.agent ?? cfg.default_agent, deps, branches, warnings };
  });

  return transaction(ctx.db, () => {
    const plan = insertPlan(ctx.db, input.title.trim(), input.goal ?? '');
    const ids = new Map<string, number>();
    const tasks = resolved.map(({ t, projectId, agent, deps, branches, warnings }) => {
      const task = insertTaskRow(ctx.db, {
        projectId,
        planId: plan.id,
        title: t.title,
        description: t.description,
        ...criteriaColumns({ checks: t.checks, scope: t.scope, text: t.acceptanceCriteria }),
        priority: t.priority,
        agentType: agent,
        dependsOn: deps.map((d) => ('id' in d ? d.id : (ids.get(d.key) as number))),
        stackedOn: t.newPr ? deps.map((d) => ('id' in d ? d.id : (ids.get(d.key) as number)))[0] : undefined,
        ...branches,
        skipTests: t.skipTests,
      });
      ids.set(t.key, task.id);
      if (warnings.length) recordEvent(ctx.db, 'spec.warnings', { taskId: task.id, payload: { warnings } });
      if (t.ticket) markTriaged(ctx, t.ticket, 'delegated', task.id);
      return { key: t.key, task, warnings };
    });
    recordEvent(ctx.db, 'plan.created', { payload: { plan: plan.id, title: plan.title, tasks: tasks.map((x) => x.task.id) } });
    return { plan, tasks };
  });
}

/** Cancels every unfinished task of the plan. */
export async function cancelPlan(ctx: OrcaContext, id: number): Promise<number[]> {
  getPlan(ctx.db, id);
  const canceled: number[] = [];
  for (const t of listTasks(ctx.db, { planId: id })) {
    if (FINISHED.includes(t.status)) continue;
    await cancelTask(ctx, t.id);
    canceled.push(t.id);
  }
  return canceled;
}
