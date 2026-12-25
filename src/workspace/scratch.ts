// The task's scratch folder (.orca-tmp/ in its folder, $TMPDIR for the
// agent): outputs, screenshots, logs and throwaway files the agent makes
// while checking its work. Inside the task folder, so OpenCode (which may not
// write outside it) can use it and deleting in it doesn't need you; ignored by
// git (the repository's info/exclude), so it never shows up as a change.

import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { gitTry } from './git.ts';

export const SCRATCH = '.orca-tmp';

/** Makes sure the folder exists and git ignores it; `fresh` empties it first (a new run). Returns its path. */
export function prepareScratch(workspace: string, fresh: boolean): string {
  const dir = join(workspace, SCRATCH);
  if (fresh) rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const common = gitTry(workspace, ['rev-parse', '--git-common-dir']);
  if (common) {
    const exclude = join(isAbsolute(common) ? common : join(workspace, common), 'info', 'exclude');
    const has = existsSync(exclude) && readFileSync(exclude, 'utf8').split('\n').some((l) => l.trim() === `/${SCRATCH}/`);
    if (!has) {
      mkdirSync(join(exclude, '..'), { recursive: true });
      appendFileSync(exclude, `${existsSync(exclude) && !readFileSync(exclude, 'utf8').endsWith('\n') ? '\n' : ''}/${SCRATCH}/\n`);
    }
  }
  return dir;
}
