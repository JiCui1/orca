// The change a task made: the diff between the tree it started from and
// the worktree now (uncommitted files included), with added and removed
// lines per file. Read-only; the input for the integrity checks.

import { git, workingTreeHash } from '../workspace/git.ts';

export interface FileChange {
  path: string;
  /** A added, M modified, D deleted (renames show as D + A). */
  status: 'A' | 'M' | 'D';
  added: string[];
  removed: string[];
  binary: boolean;
}

export interface TaskDiff {
  from: string;
  to: string;
  files: FileChange[];
  insertions: number;
  deletions: number;
}

const MAX_LINES_PER_FILE = 5000;

export function treeDiff(cwd: string, from: string, to: string): TaskDiff {
  const files = new Map<string, FileChange>();
  for (const line of git(cwd, ['diff', '--no-renames', '--name-status', from, to]).split('\n').filter(Boolean)) {
    const [s = 'M', path = ''] = line.split('\t');
    files.set(path, { path, status: s === 'A' ? 'A' : s === 'D' ? 'D' : 'M', added: [], removed: [], binary: false });
  }
  for (const line of git(cwd, ['diff', '--no-renames', '--numstat', from, to]).split('\n').filter(Boolean)) {
    const [a, , path = ''] = line.split('\t');
    const f = files.get(path);
    if (f && a === '-') f.binary = true;
  }
  let current: FileChange | undefined;
  for (const line of git(cwd, ['diff', '--no-renames', '--no-color', '-U0', from, to]).split('\n')) {
    const header = /^diff --git a\/(.*) b\/(.*)$/.exec(line);
    if (header) {
      current = files.get(header[2]!) ?? files.get(header[1]!);
      continue;
    }
    if (!current || line.startsWith('+++') || line.startsWith('---')) continue;
    if (line.startsWith('+') && current.added.length < MAX_LINES_PER_FILE) current.added.push(line.slice(1));
    else if (line.startsWith('-') && current.removed.length < MAX_LINES_PER_FILE) current.removed.push(line.slice(1));
  }
  const list = [...files.values()];
  return {
    from,
    to,
    files: list,
    insertions: list.reduce((n, f) => n + f.added.length, 0),
    deletions: list.reduce((n, f) => n + f.removed.length, 0),
  };
}

/** What the task changed so far: its start tree vs the worktree now. */
export function taskDiff(worktree: string, startTree: string): TaskDiff {
  return treeDiff(worktree, startTree, workingTreeHash(worktree));
}
