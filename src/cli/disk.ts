// Disk usage report for `orca disk`: task worktrees, orphaned worktree
// folders (no task owns them), and logs.

import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { listTasks } from '../db/tasks.ts';
import type { TaskStatus } from '../domain/task-states.ts';
import type { OrcaContext } from '../scheduler/context.ts';

export interface DiskEntry {
  path: string;
  task: string | null;
  status: TaskStatus | null;
  updatedAt: string | null;
}

/**
 * Worktree folders under workspace_root. A folder is an orphan when no task
 * records it as its workspace (e.g. left behind by an older orca database).
 */
export function workspaceFolders(ctx: OrcaContext): { owned: DiskEntry[]; orphans: DiskEntry[] } {
  const byPath = new Map(listTasks(ctx.db).filter((t) => t.workspacePath).map((t) => [t.workspacePath as string, t]));
  const owned: DiskEntry[] = [];
  const orphans: DiskEntry[] = [];
  const root = ctx.settings.workspace_root;
  for (const project of existsSync(root) ? readdirSync(root) : []) {
    let dirs: string[];
    try {
      dirs = readdirSync(join(root, project)).filter((d) => /^T\d+$/.test(d));
    } catch {
      continue; // not a directory
    }
    for (const d of dirs) {
      const path = join(root, project, d);
      const t = byPath.get(path);
      if (t) owned.push({ path, task: `T${t.id}`, status: t.status, updatedAt: t.updatedAt });
      else orphans.push({ path, task: null, status: null, updatedAt: null });
    }
  }
  return { owned, orphans };
}

/** Log directories of tasks, for the size summary. */
export function logFolders(ctx: OrcaContext): string[] {
  const dir = ctx.paths.logsDir;
  return existsSync(dir) ? readdirSync(dir).map((d) => join(dir, d)) : [];
}
