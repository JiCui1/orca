// Worktrees use the Node version the project config picks (default: LTS),
// without touching the repository's tracked files.

import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { commitTask } from '../../src/actions/review.ts';
import { nodeEnv, pinWorktreeNode, projectEnv } from '../../src/workspace/node-version.ts';
import { git } from '../../src/workspace/git.ts';
import { editProject, fakeTask, makeEnv, runUntil, tempDir } from '../helpers.ts';

/** A stand-in `vp` that resolves any Node spec to 20.11.1. */
function fakeVp(): void {
  const bin = tempDir('orca-vp-');
  const vp = join(bin, 'vp');
  writeFileSync(vp, '#!/bin/sh\necho 20.11.1\n');
  chmodSync(vp, 0o755);
  vi.stubEnv('PATH', `${bin}:${process.env.PATH ?? ''}`);
}

describe('worktree Node version', () => {
  beforeEach(() => fakeVp());

  it('pins the chosen Node in orca worktrees, hidden from git, and passes it to everything orca runs', async () => {
    const env = makeEnv();
    editProject(env, (cfg) => (cfg.workspace.node_version = 'lts'));
    const t = await runUntil(env, fakeTask(env, [{ write: { 'src/a.txt': 'good\n' } }]).id, ['REVIEW_READY']);
    const ws = t.workspacePath!;
    expect(readFileSync(join(ws, '.node-version'), 'utf8')).toBe('20.11.1\n');
    expect(git(ws, ['status', '--porcelain'])).not.toContain('.node-version');
    commitTask(env.ctx, t.id, 'change a');
    expect(git(ws, ['show', '--name-only', '--format=', 'HEAD'])).toBe('src/a.txt');
    expect(existsSync(join(env.repo, '.node-version'))).toBe(false); // your checkout is untouched

    const cfg = { workspace: { node_version: 'lts' }, verification: { env: { DB_DATABASE: 'test' } } } as never;
    expect(projectEnv(cfg)).toEqual({ VP_NODE_VERSION: 'lts', DB_DATABASE: 'test' });
  });

  it('keeps the project own Node with "project", and never overrides a tracked .node-version', () => {
    const env = makeEnv();
    expect(nodeEnv({ workspace: { node_version: 'project' } } as never)).toEqual({});
    expect(pinWorktreeNode({ workspace: { node_version: 'project' } } as never, env.repo)).toEqual({ skipped: 'node_version: project' });
    writeFileSync(join(env.repo, '.node-version'), '18\n');
    git(env.repo, ['add', '.node-version']);
    git(env.repo, ['commit', '-qm', 'pin node']);
    expect(pinWorktreeNode({ workspace: { node_version: '26' } } as never, env.repo)).toEqual({ skipped: 'the project tracks .node-version' });
    expect(readFileSync(join(env.repo, '.node-version'), 'utf8')).toBe('18\n');
  });
});
