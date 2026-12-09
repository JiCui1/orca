// Conflict detection between tasks of one project and against the base branch.

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { confirmTests } from '../../src/actions/projects.ts';
import { commitTask } from '../../src/actions/review.ts';
import { hasEvent } from '../../src/db/events.ts';
import { findConflicts } from '../../src/scheduler/conflicts.ts';
import { statusPorcelain } from '../../src/workspace/git.ts';
import { editProject, fakeTask, makeEnv, runUntil, sh, type TestEnv } from '../helpers.ts';

const LINES = 'one\ntwo\nthree\nfour\nfive\n';

/** Up to 4 tasks at once, no verification commands, lines.txt on main. */
function env4(): TestEnv {
  const env = makeEnv({
    confirm: false,
    settings: (s) => {
      s.scheduler.max_concurrent_agents = 4;
      s.scheduler.max_concurrent_per_project = 4;
      s.scheduler.max_starts_per_tick = 4;
    },
  });
  writeFileSync(join(env.repo, 'lines.txt'), LINES);
  sh(env.repo, 'git', ['add', 'lines.txt']);
  sh(env.repo, 'git', ['commit', '-qm', 'lines']);
  sh(env.repo, 'git', ['push', '-q', 'origin', 'main']);
  editProject(env, (cfg) => {
    cfg.max_concurrency = 4;
    cfg.verification.commands = [];
  });
  confirmTests(env.ctx, 'demo');
  return env;
}

const pairs = (env: TestEnv, taskId?: number) =>
  findConflicts(env.ctx, { taskId }).map((o) => ({ a: o.a, b: o.b, files: o.files, conflicts: o.conflicts }));

describe('conflict detection', () => {
  it('finds conflicting and cleanly-merging overlaps, and ignores disjoint work', async () => {
    const env = env4();
    const t1 = fakeTask(env, [{ write: { 'README.md': '# version A\n' } }]);
    const t2 = fakeTask(env, [{ write: { 'README.md': '# version B\n' } }]);
    const t3 = fakeTask(env, [{ write: { 'lines.txt': LINES.replace('one', 'ONE'), 'other.txt': 'x\n' } }]);
    const t4 = fakeTask(env, [{ write: { 'lines.txt': LINES.replace('five', 'FIVE') } }]);
    for (const t of [t1, t2, t3, t4]) await runUntil(env, t.id, ['REVIEW_READY']);

    const found = pairs(env);
    expect(found).toContainEqual({ a: `T${t1.id}`, b: `T${t2.id}`, files: ['README.md'], conflicts: ['README.md'] });
    expect(found).toContainEqual({ a: `T${t3.id}`, b: `T${t4.id}`, files: ['lines.txt'], conflicts: [] });
    expect(found).toHaveLength(2);
    expect(pairs(env, t3.id)).toHaveLength(1);

    // Whichever of T1/T2 reached review second was told about the conflict.
    expect(hasEvent(env.ctx.db, t1.id, 'task.conflicts') || hasEvent(env.ctx.db, t2.id, 'task.conflicts')).toBe(true);
    expect(hasEvent(env.ctx.db, t3.id, 'task.conflicts') || hasEvent(env.ctx.db, t4.id, 'task.conflicts')).toBe(false);

    // Read-only: worktrees and the main checkout are untouched.
    expect(statusPorcelain(env.repo)).toBe('');
    expect(readFileSync(join(env.repo, 'README.md'), 'utf8')).toBe('# test repo\n');
  });

  it('reports conflicts with commits that landed on the base branch', async () => {
    const env = env4();
    const t = fakeTask(env, [{ write: { 'README.md': '# from the task\n' } }]);
    await runUntil(env, t.id, ['REVIEW_READY']);
    expect(pairs(env)).toEqual([]);

    writeFileSync(join(env.repo, 'README.md'), '# changed on main\n');
    sh(env.repo, 'git', ['commit', '-qam', 'main moved']);
    sh(env.repo, 'git', ['push', '-q', 'origin', 'main']);
    expect(pairs(env)).toEqual([{ a: `T${t.id}`, b: 'main', files: ['README.md'], conflicts: ['README.md'] }]);
  });

  it('skips tasks that build on each other', async () => {
    const env = env4();
    const base = fakeTask(env, [{ write: { 'lines.txt': 'base task\n' } }]);
    await runUntil(env, base.id, ['REVIEW_READY']);
    commitTask(env.ctx, base.id, 'base work');
    const stacked = fakeTask(env, [{ write: { 'lines.txt': 'stacked task\n' } }], 'stacked', 0, [base.id]);
    await runUntil(env, stacked.id, ['REVIEW_READY']);
    expect(pairs(env)).toEqual([]);
  });
});
