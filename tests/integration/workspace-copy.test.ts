// copy_files directories (vendor, node_modules) are cloned from the main
// checkout as real, independent directories; they must be gitignored.

import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { cleanTask } from '../../src/actions/cleanup.ts';
import { suggestCopyFiles } from '../../src/actions/projects.ts';
import { commitTask } from '../../src/actions/review.ts';
import { cancelTask } from '../../src/actions/tasks.ts';
import { statusPorcelain } from '../../src/workspace/git.ts';
import { editProject, fakeTask, makeEnv, makeRepo, runUntil, sh, tempDir } from '../helpers.ts';

function withDeps() {
  const env = makeEnv();
  writeFileSync(join(env.repo, '.gitignore'), 'deps/\n');
  sh(env.repo, 'git', ['add', '.gitignore']);
  sh(env.repo, 'git', ['commit', '-qm', 'ignore deps']);
  mkdirSync(join(env.repo, 'deps', 'pkg'), { recursive: true });
  writeFileSync(join(env.repo, 'deps', 'pkg', 'lib.txt'), 'library\n');
  symlinkSync('pkg/lib.txt', join(env.repo, 'deps', 'link'));
  editProject(env, (cfg) => (cfg.workspace.copy_files = ['deps']));
  return env;
}

describe('copying dependency directories into worktrees', () => {
  it('clones them as real directories the task can change without touching the main checkout', async () => {
    const env = withDeps();
    const t = fakeTask(env, [{ write: { 'src/a.txt': 'good\n', 'deps/pkg/lib.txt': 'changed in task\n' } }]);
    const done = await runUntil(env, t.id, ['REVIEW_READY']);
    const ws = done.workspacePath!;

    expect(lstatSync(join(ws, 'deps')).isSymbolicLink()).toBe(false);
    expect(readlinkSync(join(ws, 'deps', 'link'))).toBe('pkg/lib.txt'); // symlinks inside are kept as symlinks
    expect(readFileSync(join(ws, 'deps', 'pkg', 'lib.txt'), 'utf8')).toBe('changed in task\n');
    expect(readFileSync(join(env.repo, 'deps', 'pkg', 'lib.txt'), 'utf8')).toBe('library\n');
    expect(existsSync(join(ws, 'deps.orca-copying'))).toBe(false);
    expect(statusPorcelain(ws)).toBe('?? src/a.txt'); // the copy is not a change

    commitTask(env.ctx, t.id, 'only the task');
    expect(sh(ws, 'git', ['show', '--name-only', '--format=', 'HEAD'])).toBe('src/a.txt');
    await cancelTask(env.ctx, t.id);
    cleanTask(env.ctx, t.id);
    expect(existsSync(ws)).toBe(false);
    expect(readFileSync(join(env.repo, 'deps', 'pkg', 'lib.txt'), 'utf8')).toBe('library\n');
  });

  it('refuses directories git does not ignore', async () => {
    const env = makeEnv();
    mkdirSync(join(env.repo, 'stuff'));
    writeFileSync(join(env.repo, 'stuff', 'x.txt'), 'x\n');
    editProject(env, (cfg) => (cfg.workspace.copy_files = ['stuff']));
    const t = fakeTask(env, [{ write: { 'src/a.txt': 'good\n' } }]);
    const blocked = await runUntil(env, t.id, ['BLOCKED']);
    expect(blocked.blockedReason).toBe('workspace_error');
    expect(blocked.blockedDetail).toMatch(/does not ignore/);
  });

  it('suggests .env for Laravel and ignored dependency directories', () => {
    const { repo } = makeRepo(tempDir());
    writeFileSync(join(repo, '.gitignore'), '/vendor\nnode_modules/\n.env\n');
    for (const d of ['vendor', 'node_modules', 'other']) mkdirSync(join(repo, d));
    writeFileSync(join(repo, '.env'), 'APP_KEY=x\n');
    expect(suggestCopyFiles(repo, [])).toEqual(['vendor', 'node_modules']); // not Laravel: no .env
    writeFileSync(join(repo, 'artisan'), '');
    expect(suggestCopyFiles(repo, ['.env.testing'])).toEqual(['.env.testing', '.env', 'vendor', 'node_modules']);
  });
});
