// Process management. Three kinds of processes:
//
// 1. Agent processes: started detached in their own process group, with
//    stdout/stderr going straight to log files. They survive an orca crash,
//    and orca can read their result from the log file afterwards.
// 2. Short commands (verification, approved commands, setup): run attached
//    with a timeout, output appended to a log file.
// 3. Interactive programs (the coordinator chat): foreground, terminal attached.
//
// Safety: orca only signals process groups it started, and checks the
// recorded start time first so a reused PID never gets killed.

import { spawn, spawnSync } from 'node:child_process';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import { dirname } from 'node:path';

export interface SpawnSpec {
  cmd: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

/**
 * Environment with PWD pointing at the process's real working directory.
 * Important: some harnesses (OpenCode) resolve relative paths against
 * $PWD, so inheriting orca's own PWD would make an agent write files in the
 * directory orca was started from instead of its worktree.
 */
export function envFor(spec: { cwd: string; env: NodeJS.ProcessEnv }): NodeJS.ProcessEnv {
  return { ...spec.env, PWD: spec.cwd };
}

export interface DetachedProcess {
  pid: number;
  /** Resolves with the exit code (null if killed by a signal) while orca is alive. */
  exited: Promise<number | null>;
}

/** Starts a detached process group writing to the given log files. */
export function spawnDetached(spec: SpawnSpec, stdoutPath: string, stderrPath: string): DetachedProcess {
  mkdirSync(dirname(stdoutPath), { recursive: true });
  const out = openSync(stdoutPath, 'a');
  const err = openSync(stderrPath, 'a');
  try {
    const child = spawn(spec.cmd, spec.args, {
      cwd: spec.cwd,
      env: envFor(spec),
      detached: true,
      stdio: ['ignore', out, err],
    });
    if (child.pid === undefined) throw new Error(`failed to start ${spec.cmd}`);
    const exited = new Promise<number | null>((resolve) => {
      child.on('exit', (code) => resolve(code));
      child.on('error', () => resolve(127));
    });
    child.unref();
    return { pid: child.pid, exited };
  } finally {
    closeSync(out);
    closeSync(err);
  }
}

/** Start time of a process as reported by ps, or null if it does not exist. */
export function processStartTime(pid: number): string | null {
  const r = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8' });
  const s = r.stdout.trim();
  return r.status === 0 && s ? s : null;
}

/** Command line of a process as reported by ps, or null if it does not exist. */
export function processCommand(pid: number): string | null {
  const r = spawnSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' });
  const s = r.stdout.trim();
  return r.status === 0 && s ? s : null;
}

/** True if the pid is alive and (when known) is still the same process. */
export function isProcessAlive(pid: number, expectedStart: string | null): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  if (expectedStart === null) return true;
  return processStartTime(pid) === expectedStart;
}

/** SIGTERM the process group, wait up to graceMs, then SIGKILL it. */
export async function stopProcessGroup(pid: number, expectedStart: string | null, graceMs = 10_000): Promise<void> {
  if (!isProcessAlive(pid, expectedStart)) return;
  signalGroup(pid, 'SIGTERM');
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid, null)) return;
    await new Promise((r) => setTimeout(r, 200));
  }
  signalGroup(pid, 'SIGKILL');
}

function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal); // negative pid = whole process group
  } catch {
    // already gone
  }
}

export interface CommandResult {
  exitCode: number | null;
  timedOut: boolean;
}

/** Process groups of short commands started by runLogged that are still running. */
const activeCommands = new Set<number>();

/** Stops every running short command (used when the scheduler shuts down). */
export async function stopActiveCommands(): Promise<void> {
  await Promise.all([...activeCommands].map((pid) => stopProcessGroup(pid, null, 5_000)));
}

/**
 * Runs a command to completion with a timeout, appending its output to
 * logPath. `shell: true` is only used for commands written or approved by
 * the human; everything orca builds itself uses argument arrays.
 */
export function runLogged(
  spec: SpawnSpec & { shell?: boolean },
  logPath: string,
  timeoutMs: number,
): Promise<CommandResult> {
  mkdirSync(dirname(logPath), { recursive: true });
  const fd = openSync(logPath, 'a');
  return new Promise((resolve) => {
    const child = spec.shell
      ? spawn('/bin/sh', ['-c', spec.cmd], { cwd: spec.cwd, env: envFor(spec), detached: true, stdio: ['ignore', fd, fd] })
      : spawn(spec.cmd, spec.args, { cwd: spec.cwd, env: envFor(spec), detached: true, stdio: ['ignore', fd, fd] });
    let timedOut = false;
    if (child.pid) activeCommands.add(child.pid);
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid) void stopProcessGroup(child.pid, null, 5_000);
    }, timeoutMs);
    const done = (code: number | null) => {
      if (child.pid) activeCommands.delete(child.pid);
      clearTimeout(timer);
      closeSync(fd);
      resolve({ exitCode: code, timedOut });
    };
    child.on('exit', (code) => done(code));
    child.on('error', () => done(127));
  });
}

/**
 * Runs an interactive program in the foreground (the terminal is handed
 * over), e.g. the coordinator chat. Resolves with its exit code.
 */
export function runInteractive(spec: SpawnSpec): Promise<number | null> {
  return new Promise((resolve) => {
    const child = spawn(spec.cmd, spec.args, { cwd: spec.cwd, env: envFor(spec), stdio: 'inherit' });
    child.on('exit', (code) => resolve(code));
    child.on('error', (err) => {
      process.stderr.write(`orca: could not start ${spec.cmd}: ${err.message}\n`);
      resolve(127);
    });
  });
}
