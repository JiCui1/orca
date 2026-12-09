// Filesystem locations used by orca. Everything orca owns lives under
// ORCA_HOME (default ~/.orca). Tests point ORCA_HOME at a temp directory.

import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export interface OrcaPaths {
  home: string;
  db: string;
  settings: string;
  projectsDir: string;
  logsDir: string;
  lockFile: string;
}

export function expandHome(p: string): string {
  if (p === '~') return homedir();
  if (p.startsWith('~/')) return join(homedir(), p.slice(2));
  return p;
}

export function orcaPaths(home = process.env.ORCA_HOME ?? '~/.orca'): OrcaPaths {
  const root = resolve(expandHome(home));
  return {
    home: root,
    db: join(root, 'orca.db'),
    settings: join(root, 'settings.yaml'),
    projectsDir: join(root, 'projects'),
    logsDir: join(root, 'logs'),
    lockFile: join(root, 'scheduler.lock'),
  };
}

/** Directory for one task's logs: ~/.orca/logs/T12 */
export function taskLogDir(paths: OrcaPaths, taskId: number): string {
  return join(paths.logsDir, `T${taskId}`);
}
