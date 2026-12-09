// Earlier Claude Code sessions (outside orca): search, "where is the work
// now", and continuing a branch with a task (start_from).

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { commitTask, planPush, pushTask } from '../../src/actions/review.ts';
import { createTask } from '../../src/actions/tasks.ts';
import { findSessions, sessionView } from '../../src/cli/sessions.ts';
import { encodeProjectDir } from '../../src/sessions/claude.ts';
import { git } from '../../src/workspace/git.ts';
import { makeEnv, runUntil, type TestEnv } from '../helpers.ts';

const ID = '11111111-2222-3333-4444-555555555555';

function writeSession(env: TestEnv, opts: { id?: string; branch: string; title: string; prompt: string; file: string }) {
  const dir = join(env.root, 'claude', 'projects', encodeProjectDir(env.repo));
  mkdirSync(dir, { recursive: true });
  const base = { cwd: env.repo, gitBranch: opts.branch, sessionId: opts.id ?? ID, timestamp: '2026-11-01T10:00:00Z' };
  const lines = [
    { type: 'ai-title', aiTitle: opts.title },
    { ...base, type: 'user', message: { role: 'user', content: opts.prompt } },
    { ...base, type: 'user', isMeta: true, message: { role: 'user', content: 'meta noise' } },
    { ...base, type: 'user', message: { role: 'user', content: '<command-name>/clear</command-name>' } },
    { ...base, type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Edit', input: { file_path: join(env.repo, opts.file) } }] } },
    { ...base, type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Write', input: { file_path: '/elsewhere/plan.md' } }] } },
    { ...base, type: 'assistant', message: { content: [{ type: 'text', text: 'Done: the loader eases out now.' }] } },
  ];
  writeFileSync(join(dir, `${opts.id ?? ID}.jsonl`), `${lines.map((l) => JSON.stringify(l)).join('\n')}\nnot json\n`);
}

/** Creates `branch` with one commit changing `file`, back on main afterwards. */
function commitOnBranch(env: TestEnv, branch: string, file: string, text: string, push = false) {
  git(env.repo, ['checkout', '-q', '-b', branch]);
  mkdirSync(join(env.repo, file, '..'), { recursive: true });
  writeFileSync(join(env.repo, file), text);
  git(env.repo, ['add', '.']);
  git(env.repo, ['commit', '-qm', `work on ${branch}`]);
  if (push) git(env.repo, ['push', '-q', 'origin', branch]);
  git(env.repo, ['checkout', '-q', 'main']);
}

let saved: string | undefined;
beforeEach(() => (saved = process.env.CLAUDE_CONFIG_DIR));
afterEach(() => {
  if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = saved;
});

function envWithSessions(): TestEnv {
  const env = makeEnv();
  process.env.CLAUDE_CONFIG_DIR = join(env.root, 'claude');
  return env;
}

describe('earlier sessions', () => {
  it('are found by words in title, prompts, branch or files, and summarized', () => {
    const env = envWithSessions();
    writeSession(env, { branch: 'feature/loader', title: 'Rates loader GSAP animation', prompt: 'animate the auto rates loader', file: 'src/Loader.vue' });
    commitOnBranch(env, 'feature/loader', 'src/Loader.vue', 'v1\n');

    expect(findSessions(env.ctx, { text: 'loader animation' }).map((s) => s.id)).toEqual([ID]);
    expect(findSessions(env.ctx, { project: 'demo', text: 'Loader.vue' })).toHaveLength(1);
    expect(findSessions(env.ctx, { text: 'checkout page' })).toEqual([]);

    const s = sessionView(env.ctx, ID);
    expect(s.project).toBe('demo');
    expect(s.prompts).toEqual(['animate the auto rates loader']); // meta and slash commands skipped
    expect(s.filesChanged).toEqual(['src/Loader.vue']); // files outside the repo dropped
    expect(s.lastReplies.at(-1)).toContain('eases out');
    expect(s.work.startFrom).toBe('feature/loader');
    expect(s.work.advice).toContain('local only');
  });

  it('say when the work is merged, or still uncommitted in the main checkout', () => {
    const env = envWithSessions();
    writeSession(env, { branch: 'feature/loader', title: 'loader', prompt: 'loader', file: 'src/Loader.vue' });
    commitOnBranch(env, 'feature/loader', 'src/Loader.vue', 'v1\n');
    git(env.repo, ['merge', '-q', '--no-ff', '-m', 'merge', 'feature/loader']);
    expect(sessionView(env.ctx, ID).work.advice).toContain('already merged into main');

    writeFileSync(join(env.repo, 'src/Loader.vue'), 'v2, not committed\n');
    const w = sessionView(env.ctx, ID).work;
    expect(w.uncommitted).toEqual(['src/Loader.vue']);
    expect(w.advice).toContain('commit');
    expect(w.startFrom).toBeNull();
  });

  it('exclude sessions that were orca agent runs', () => {
    const env = envWithSessions();
    writeSession(env, { branch: 'main', title: 'loader', prompt: 'loader', file: 'src/a.txt' });
    env.ctx.db.prepare('UPDATE tasks SET session_id = ? WHERE 0').run(ID); // no-op: no tasks yet
    expect(findSessions(env.ctx, { text: 'loader' })).toHaveLength(1);
    createTask(env.ctx, { project: 'demo', title: 'x', agent: 'fake' });
    env.ctx.db.prepare('UPDATE tasks SET session_id = ?').run(ID);
    expect(findSessions(env.ctx, { text: 'loader' })).toEqual([]);
  });
});

describe('start_from', () => {
  it('starts the task from the branch and pushes back onto it as a fast-forward', async () => {
    const env = makeEnv();
    commitOnBranch(env, 'feature/loader', 'src/Loader.vue', 'v1\n', true);
    const t = createTask(env.ctx, {
      project: 'demo',
      title: 'continue loader',
      agent: 'fake',
      startFrom: 'origin/feature/loader',
      description: `\`\`\`fake-agent\n${JSON.stringify([{ write: { 'src/a.txt': 'good\n' } }])}\n\`\`\``,
    });
    expect(t.startRef).toBe('feature/loader');
    const done = await runUntil(env, t.id, ['REVIEW_READY']);
    expect(readFileSync(join(done.workspacePath!, 'src/Loader.vue'), 'utf8')).toBe('v1\n'); // has the earlier work
    expect(done.baseCommit).toBe(git(env.repo, ['rev-parse', 'feature/loader'])); // diff shows only the new work

    commitTask(env.ctx, t.id, 'more loader work');
    const plan = planPush(env.ctx, t.id);
    expect(plan.branch).toBe('feature/loader');
    expect(plan.updatesExisting).toBe(true);
    pushTask(env.ctx, t.id, plan);
    expect(git(env.origin, ['rev-parse', 'feature/loader'])).toBe(plan.sha);
  });

  it('refuses unknown branches, the base branch, dependencies with a branch, and pushing onto other existing branches', async () => {
    const env = makeEnv();
    expect(() => createTask(env.ctx, { project: 'demo', title: 'x', startFrom: 'feature/nope' })).toThrow('not found');
    expect(() => createTask(env.ctx, { project: 'demo', title: 'x', startFrom: 'feature/x', dependsOn: [1] })).toThrow('not both');

    commitOnBranch(env, 'feature/other', 'other.txt', 'x\n', true);
    const t = createTask(env.ctx, {
      project: 'demo',
      title: 'unrelated',
      agent: 'fake',
      description: `\`\`\`fake-agent\n${JSON.stringify([{ write: { 'src/a.txt': 'good\n' } }])}\n\`\`\``,
    });
    await runUntil(env, t.id, ['REVIEW_READY']);
    commitTask(env.ctx, t.id, 'msg');
    expect(() => pushTask(env.ctx, t.id, planPush(env.ctx, t.id, 'feature/other'))).toThrow('already exists');
    expect(() => createTask(env.ctx, { project: 'demo', title: 'x', startFrom: 'main' })).toThrow('base branch');
  });
});
