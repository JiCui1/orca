// Starting and stopping the scheduler in the background (`orca scheduler
// start|stop|status`, and `orca chat`, which starts it when it is off).
//
// The background scheduler is just `orca run` in its own process group with
// output in ~/.orca/logs/scheduler.log. ~/.orca/scheduler.lock holds its pid
// (see scheduler/lock.ts), so a foreground `orca run` and a background one
// can never run at the same time. Stopping sends SIGTERM, which is exactly
// what Ctrl-C does to `orca run`: running agents keep going and are
// re-adopted on the next start.

import { existsSync, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { OrcaPaths } from '../config/paths.ts';
import { lockOwner } from '../scheduler/lock.ts';
import type { OrcaContext } from '../scheduler/context.ts';
import { isProcessAlive, processCommand, processStartTime, spawnDetached } from '../supervisor/process.ts';

const ORCA_BIN = fileURLToPath(new URL('../../bin/orca.js', import.meta.url));
/** scheduler.log is rotated to scheduler.log.1 at start once it is this big. */
const MAX_LOG_BYTES = 5 * 1024 * 1024;

export function schedulerLogPath(paths: OrcaPaths): string {
  return join(paths.logsDir, 'scheduler.log');
}

export interface SchedulerStatus {
  pid: number | null;
  /** Process start time as reported by ps. */
  since: string | null;
  log: string;
}

export function schedulerStatus(ctx: OrcaContext): SchedulerStatus {
  const pid = lockOwner(ctx.paths.lockFile);
  return { pid, since: pid ? processStartTime(pid) : null, log: schedulerLogPath(ctx.paths) };
}

/**
 * Starts `orca run` in the background unless a scheduler is already running.
 * Resolves once the new scheduler holds the lock.
 */
export async function startScheduler(ctx: OrcaContext, timeoutMs = 15_000): Promise<{ pid: number; started: boolean; log: string }> {
  const log = schedulerLogPath(ctx.paths);
  const existing = lockOwner(ctx.paths.lockFile);
  if (existing) return { pid: existing, started: false, log };

  mkdirSync(ctx.paths.logsDir, { recursive: true });
  rotate(log);
  // ORCA_SCHEDULER_BG: this one restarts itself when orca's code or settings change (code-version.ts).
  const env: NodeJS.ProcessEnv = { ...process.env, ORCA_HOME: ctx.paths.home, ORCA_SCHEDULER_BG: '1' };
  // Started from the coordinator or an agent: the scheduler is not one of them.
  delete env.ORCA;
  delete env.ORCA_COORDINATOR;
  const child = spawnDetached({ cmd: process.execPath, args: [ORCA_BIN, 'run'], cwd: ctx.paths.home, env }, log, log);

  let exited = false;
  void child.exited.then(() => (exited = true));
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const owner = lockOwner(ctx.paths.lockFile);
    if (owner === child.pid) return { pid: child.pid, started: true, log };
    if (exited || (owner !== null && owner !== child.pid)) break;
    await sleep(100);
  }
  const owner = lockOwner(ctx.paths.lockFile);
  if (owner !== null) return { pid: owner, started: owner === child.pid, log }; // lost a start race: someone else's is running
  throw new Error(`the scheduler did not start; see ${log}\n${tail(log)}`);
}

export interface StopResult {
  /** Pid that was asked to stop, or null when no scheduler was running. */
  pid: number | null;
  stopped: boolean;
  killed: boolean;
}

/**
 * Stops the running scheduler the same way Ctrl-C does, and waits for it to
 * finish shutting down (in-flight commands killed, final cleanup pass).
 * `force` kills it if it has not exited after `timeoutMs`.
 */
export async function stopScheduler(ctx: OrcaContext, opts: { timeoutMs?: number; force?: boolean } = {}): Promise<StopResult> {
  const pid = lockOwner(ctx.paths.lockFile);
  if (pid === null) return { pid: null, stopped: false, killed: false };
  // The lock is removed on a clean exit, so a live pid in it is normally the
  // scheduler. After a crash the pid could have been reused: check the command.
  if (!/\borca\b/.test(processCommand(pid) ?? '')) {
    throw new Error(`pid ${pid} in ${ctx.paths.lockFile} is not an orca process; not signaling it. Remove the lock file if no scheduler is running.`);
  }
  const started = processStartTime(pid);
  process.kill(pid, 'SIGTERM');
  if (await waitForExit(pid, started, opts.timeoutMs ?? 60_000)) return { pid, stopped: true, killed: false };
  if (!opts.force) return { pid, stopped: false, killed: false };
  process.kill(pid, 'SIGKILL');
  return { pid, stopped: await waitForExit(pid, started, 5_000), killed: true };
}

async function waitForExit(pid: number, started: string | null, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid, started)) return true;
    await sleep(200);
  }
  return !isProcessAlive(pid, started);
}

function rotate(log: string): void {
  if (existsSync(log) && statSync(log).size > MAX_LOG_BYTES) renameSync(log, `${log}.1`);
}

function tail(path: string, lines = 15): string {
  if (!existsSync(path)) return '';
  return readFileSync(path, 'utf8').trimEnd().split('\n').slice(-lines).join('\n');
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
