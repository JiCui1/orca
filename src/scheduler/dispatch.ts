// Picking tasks and starting agent runs.
//
// Claiming is atomic: READY/REPAIRING -> RUNNING is a compare-and-set in
// SQLite, and the runs table allows only one 'running' row per task. A task
// therefore can never be dispatched twice, even by two schedulers.

import { renameSync, rmSync } from 'node:fs';
import { platform } from 'node:os';
import { dirname, join } from 'node:path';
import { commandAffected, commandToString, verificationFingerprint } from '../config/project-config.ts';
import { trustedTestRules } from '../policy/command-policy.ts';
import { taskLogDir } from '../config/paths.ts';
import { listAgentPauses } from '../db/agents.ts';
import { hasEvent, recordEvent } from '../db/events.ts';
import { insertRun, setRunProcess } from '../db/runs.ts';
import { blockTask, getTask, listTasks, transitionTask, updateTask } from '../db/tasks.ts';
import { ACTIVE, SCHEDULABLE } from '../domain/task-states.ts';
import type { AgentType, Task } from '../domain/types.ts';
import { workspaceEnv } from '../runners/env.ts';
import { projectEnv } from '../workspace/node-version.ts';
import { agentGuides, initialPrompt, type WorkerTesting } from '../runners/prompt.ts';
import { agentRules, readPlaybook } from '../config/playbook.ts';
import { processStartTime, runLogged, spawnDetached } from '../supervisor/process.ts';
import { workingTreeHash } from '../workspace/git.ts';
import { directoryCopies } from '../workspace/worktree.ts';
import { type OrcaContext, projectForTask, rulesFor } from './context.ts';
import { continuationOf, continuedFrom } from './dependencies.ts';
import type { RunTracker } from './tracker.ts';
import { prepareTestDb } from './test-db-step.ts';
import { prepareScratch } from '../workspace/scratch.ts';
import { mainCheckoutBlocker, prepareWorkspace } from './workspace.ts';

/** Effective priority: +1 per hour waiting, so low priority work is never starved. */
export function effectivePriority(task: Task, nowMs = Date.now()): number {
  const waitedHours = (nowMs - Date.parse(task.updatedAt)) / 3_600_000;
  return task.priority + Math.max(0, waitedHours);
}

/**
 * Tasks that may start now, in order. Respects the global, per-project and
 * per-agent limits, skips disabled or paused agents, and starts at most
 * `max_starts_per_tick` per tick.
 */
export function pickTasks(ctx: OrcaContext): Task[] {
  const s = ctx.settings;
  const active = listTasks(ctx.db, { statuses: ACTIVE });
  const perProject = new Map<number, number>();
  const perAgent = new Map<AgentType, number>();
  for (const t of active) {
    perProject.set(t.projectId, (perProject.get(t.projectId) ?? 0) + 1);
    if (t.status === 'RUNNING') perAgent.set(t.agentType, (perAgent.get(t.agentType) ?? 0) + 1);
  }
  let free = Math.min(s.scheduler.max_concurrent_agents - active.length, s.scheduler.max_starts_per_tick);
  const paused = listAgentPauses(ctx.db);
  const candidates = listTasks(ctx.db, { statuses: SCHEDULABLE })
    .filter((t) => s.agents.enabled.includes(t.agentType) && !paused.has(t.agentType))
    .sort((a, b) => effectivePriority(b) - effectivePriority(a) || a.id - b.id);
  const picked: Task[] = [];
  const projectLimit = new Map<number, number>();
  for (const t of candidates) {
    if (free <= 0) break;
    if (!projectLimit.has(t.projectId)) {
      const { cfg } = projectForTask(ctx, t);
      projectLimit.set(t.projectId, Math.min(cfg.max_concurrency, s.scheduler.max_concurrent_per_project));
    }
    const used = perProject.get(t.projectId) ?? 0;
    if (used >= (projectLimit.get(t.projectId) ?? 1)) continue;
    // Works directly on the base branch: waits (READY) until your checkout is free, instead of failing.
    if (t.onBase && !t.workspacePath && !continuationOf(ctx, t)) {
      const p = projectForTask(ctx, t);
      const why = mainCheckoutBlocker(ctx, t, p.cfg);
      if (why) {
        const note = `waiting for your checkout (works directly on ${p.cfg.base_branch}): ${why}`;
        if (t.currentActivity !== note) updateTask(ctx.db, t.id, { currentActivity: note });
        continue;
      }
    }
    const agentUsed = perAgent.get(t.agentType) ?? 0;
    if (agentUsed >= (s.agents.max_concurrent[t.agentType] ?? Infinity)) continue;
    perProject.set(t.projectId, used + 1);
    perAgent.set(t.agentType, agentUsed + 1);
    picked.push(t);
    free--;
  }
  return picked;
}

/**
 * Claims the task and starts its agent. Workspace creation and setup
 * commands can be slow, so this runs in the background (tracked in
 * `tracker`); failures move the task to BLOCKED.
 */
export function dispatch(ctx: OrcaContext, task: Task, tracker: RunTracker): boolean {
  const claimed = transitionTask(ctx.db, task.id, 'RUNNING', {
    from: SCHEDULABLE,
    patch: { currentActivity: 'preparing workspace' },
  });
  if (!claimed) return false;
  tracker.busy.add(task.id);
  startAgent(ctx, task.id, tracker)
    .catch((err: unknown) => {
      if (tracker.shuttingDown) return; // recovered as 'interrupted' on next start
      blockTask(ctx.db, task.id, 'workspace_error', err instanceof Error ? err.message : String(err));
      ctx.notify(`orca T${task.id} blocked`, 'could not start the agent');
    })
    .finally(() => tracker.busy.delete(task.id));
  return true;
}

async function startAgent(ctx: OrcaContext, taskId: number, tracker: RunTracker): Promise<void> {
  const task = getTask(ctx.db, taskId);
  const project = projectForTask(ctx, task);
  const runner = ctx.runnerFor(task.agentType);
  const unavailable = runner.unavailableReason(ctx.settings);
  if (unavailable) throw new Error(unavailable);

  const ws = prepareWorkspace(ctx, task, project.cfg);
  // The "before" side of the evidence diff: the worktree as the task's first
  // run finds it (no base commit yet = first run; older tasks fall back to it).
  const startTree = task.startTree ?? (task.baseCommit ? null : workingTreeHash(ws.path));
  updateTask(ctx.db, task.id, { workspacePath: ws.path, homeBranch: ws.homeBranch, branchName: ws.branch, baseCommit: task.baseCommit ?? ws.baseCommit, startTree });
  if (!ws.reused) recordEvent(ctx.db, 'workspace.created', { taskId, payload: { path: ws.path, branch: ws.branch, mainCheckout: ws.homeBranch !== null } });
  // The main checkout already has its dependencies and setup; only worktrees need them.
  for (const dir of ws.homeBranch ? [] : directoryCopies(project.cfg, ws.path)) {
    updateTask(ctx.db, task.id, { currentActivity: `copying ${dir.rel} from the main checkout` });
    await cloneDirectory(dir.from, dir.to, join(taskLogDir(ctx.paths, task.id), 'setup.log'), tracker);
  }
  // Setup runs until it succeeds once, even if a crash interrupted it before.
  if (!ws.homeBranch && !hasEvent(ctx.db, taskId, 'workspace.ready')) {
    await runSetupCommands(ctx, task, ws.path);
    recordEvent(ctx.db, 'workspace.ready', { taskId });
  }

  // The agent may run the tests itself: they must hit a test database (not your dev one) from the start.
  const testDb = prepareTestDb(ctx, task, project.cfg, ws.path);
  if (!testDb.ok) updateTask(ctx.db, task.id, { currentActivity: `${testDb.detail} (orca checks again before running tests)` });
  // Fewer prompts: the agent may run the tests orca vouches for (your confirmed commands; Laravel's runners on a confirmed test database).
  const confirmed = project.cfg.verification.mode === 'auto' && project.row.verifyConfirmedFingerprint === verificationFingerprint(project.cfg);
  const testRules = trustedTestRules({
    verification: confirmed ? project.cfg.verification.commands.map((c) => commandToString(c)) : [],
    laravelTestDb: testDb.ok && testDb.database !== null,
  });

  const kind = task.sessionId && task.pendingFeedback ? 'resume' : 'start';
  // The agent's scratch folder ($TMPDIR): emptied for a fresh start, kept when it resumes.
  const scratch = prepareScratch(ws.path, kind === 'start');
  const logDir = taskLogDir(ctx.paths, task.id);
  const attemptDir = join(logDir, `run-${Date.now()}`);
  const run = insertRun(ctx.db, {
    taskId,
    kind,
    agentType: task.agentType,
    sessionId: task.sessionId,
    logPath: join(attemptDir, 'agent.jsonl'),
    stderrPath: join(attemptDir, 'agent.stderr.log'),
  });
  const rctx = {
    task,
    project: project.cfg,
    settings: ctx.settings,
    workspace: ws.path,
    rules: rulesFor(ctx, project, testRules),
    env: workspaceEnv(projectEnv(project.cfg), { TMPDIR: scratch }),
    attempt: run.attempt,
  };
  const spec =
    kind === 'resume' && task.sessionId
      ? runner.buildResume(rctx, task.sessionId, task.pendingFeedback ?? '')
      : runner.buildStart(
          rctx,
          startMessage(ctx, task, ws.path, {
            commands: project.cfg.verification.commands.map((c) => commandToString(c)),
            auto: confirmed,
            affected: project.cfg.verification.commands.some((c) => commandAffected(c)),
            mayRun: testRules,
            testDb: testDb.ok ? testDb.database : null,
          }),
        );

  const proc = spawnDetached(spec, run.logPath, run.stderrPath);
  setRunProcess(ctx.db, run.id, proc.pid, processStartTime(proc.pid));
  tracker.watch(run.id, proc.exited);
  updateTask(ctx.db, taskId, { pendingFeedback: null, currentActivity: 'agent started' });
  recordEvent(ctx.db, 'agent.started', {
    taskId,
    runId: run.id,
    payload: { agent: task.agentType, kind, attempt: run.attempt, pid: proc.pid },
  });
}

/** First message for a fresh session; includes feedback if the agent was switched mid-task. */
function startMessage(ctx: OrcaContext, task: Task, workspace: string, testing: WorkerTesting): string {
  const prompt = initialPrompt(task, continuedFrom(ctx, task.id), agentGuides(workspace), agentRules(readPlaybook(ctx.paths, projectForTask(ctx, task).cfg.name)), testing);
  if (!task.pendingFeedback) return prompt;
  return `${prompt}\n\nThe worktree already contains work from a previous agent session. Review it with git diff, then:\n${task.pendingFeedback}`;
}

/**
 * Copies a directory from the main checkout into the worktree: an APFS
 * clone (`cp -c`) where possible, else a plain copy. Copies to a temporary
 * name first and renames at the end, so a crash never leaves a half copy
 * that looks complete.
 */
/**
 * Copy-on-write clone of a dependency directory into the worktree, via a
 * temporary name so a half-done copy is never mistaken for a real one.
 * When the scheduler is shutting down (which kills the copy) the partial
 * copy is removed and the slow fallback is not attempted.
 */
export async function cloneDirectory(from: string, to: string, logPath: string, tracker: RunTracker): Promise<void> {
  const tmp = `${to}.orca-copying`;
  rmSync(tmp, { recursive: true, force: true });
  const attempt = (flags: string[]) =>
    runLogged({ cmd: 'cp', args: [...flags, from, tmp], cwd: dirname(to), env: process.env }, logPath, 30 * 60_000);
  const fast = platform() === 'darwin' ? ['-cR'] : platform() === 'linux' ? ['-R', '--reflink=auto'] : ['-R'];
  let res = await attempt(fast);
  if (res.exitCode !== 0 && tracker.shuttingDown) {
    rmSync(tmp, { recursive: true, force: true });
    throw new Error('copy interrupted: orca is shutting down');
  }
  if (res.exitCode !== 0) {
    rmSync(tmp, { recursive: true, force: true });
    res = await attempt(['-R']); // e.g. not an APFS volume
  }
  if (res.exitCode !== 0) {
    rmSync(tmp, { recursive: true, force: true });
    throw new Error(`could not copy ${from}; see ${logPath}`);
  }
  renameSync(tmp, to);
}

export async function runSetupCommands(ctx: OrcaContext, task: Task, worktree: string): Promise<void> {
  const { cfg } = projectForTask(ctx, task);
  const env = workspaceEnv(projectEnv(cfg));
  const logPath = join(taskLogDir(ctx.paths, task.id), 'setup.log');
  for (const c of cfg.workspace.setup_commands) {
    updateTask(ctx.db, task.id, { currentActivity: `setup: ${commandToString(c)}` });
    const spec =
      typeof c === 'string' ? { cmd: c, args: [], cwd: worktree, env, shell: true } : { cmd: c.cmd, args: c.args, cwd: worktree, env };
    const res = await runLogged(spec, logPath, 30 * 60_000);
    if (res.exitCode !== 0) throw new Error(`setup command failed (${commandToString(c)}); see ${logPath}`);
  }
}
