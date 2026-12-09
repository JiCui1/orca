// Single-scheduler lock: ~/.orca/scheduler.lock holds the pid of the running
// `orca run`. A stale lock (dead pid) is taken over.

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export function acquireLock(path: string): () => void {
  mkdirSync(dirname(path), { recursive: true });
  if (existsSync(path)) {
    const pid = Number(readFileSync(path, 'utf8').trim());
    if (pid && pid !== process.pid && isAlive(pid)) {
      throw new Error(`another orca scheduler is running (pid ${pid}); stop it first: orca scheduler stop`);
    }
  }
  try {
    writeFileSync(path, String(process.pid), { flag: 'wx' });
  } catch {
    // stale file: replace it
    rmSync(path, { force: true });
    writeFileSync(path, String(process.pid), { flag: 'wx' });
  }
  return () => {
    if (existsSync(path) && readFileSync(path, 'utf8').trim() === String(process.pid)) rmSync(path, { force: true });
  };
}

/** Pid of the running scheduler, or null. */
export function lockOwner(path: string): number | null {
  if (!existsSync(path)) return null;
  const pid = Number(readFileSync(path, 'utf8').trim());
  return pid && isAlive(pid) ? pid : null;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
