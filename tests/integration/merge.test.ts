// orca merge (actions/merge.ts): personal projects merge a task's branch
// into the base branch with a merge commit and push it; automatic finish
// does the same for plain verified branch work. orca chat finishes reviewed
// tasks (orca_finish_task), a stack in one go. Work projects refuse.

import { describe, expect, it } from 'vitest';
import { finishBlocker, finishTask, mergeBlocker, mergeTask } from '../../src/actions/merge.ts';
import { createTask } from '../../src/actions/tasks.ts';
import { getTask } from '../../src/db/tasks.ts';
import { git } from '../../src/workspace/git.ts';
import { buildMcpServer } from '../../src/mcp/server.ts';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { editProject, makeEnv, runUntil, sh } from '../helpers.ts';

const work = (file: string, review = '{"criteria": [{"n": 1, "verdict": "met", "where": "src/a.txt:1"}], "concerns": []}') =>
  `Do it.\n\`\`\`fake-agent\n${JSON.stringify([{ write: { 'src/a.txt': 'good\n', [file]: 'new\n' } }])}\n\`\`\`\n\`\`\`fake-review\n${review}\n\`\`\`\n`;

function personal(autoFinish: boolean) {
  const env = makeEnv({
    settings: (s) => {
      s.projects.direct_roots = [s.workspace_root.replace(/\/workspaces$/, '')];
      s.projects.auto_finish = autoFinish;
      s.drafts.model = '';
    },
  });
  editProject(env, (cfg) => (cfg.finish.after = []));
  return env;
}

async function chat(env: ReturnType<typeof makeEnv>) {
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await buildMcpServer(env.ctx).connect(serverT);
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(clientT);
  return client;
}
const text = (res: unknown): unknown => JSON.parse((res as { content: { text: string }[] }).content[0]!.text) as unknown;

const branchTask = (env: ReturnType<typeof makeEnv>, file = 'feature.txt') =>
  createTask(env.ctx, { project: 'demo', title: 'Add the feature', agent: 'fake', description: work(file), checks: [{ text: 'a.txt is good', check: 'review' }], branch: 'feature/thing' });

describe('orca merge', () => {
  it('automatic finish merges plain verified branch work into main with a merge commit, and pushes main', async () => {
    const env = personal(true);
    const t = branchTask(env);
    const done = await runUntil(env, t.id, ['PUSHED', 'REVIEW_READY', 'BLOCKED']);
    expect(done.status).toBe('PUSHED');
    expect(git(env.origin, ['log', '-1', '--format=%s', 'main'])).toBe("Merge branch 'feature/thing'");
    expect(git(env.origin, ['log', '-1', '--format=%P', 'main']).split(' ')).toHaveLength(2);
    expect(git(env.origin, ['show', 'main:feature.txt'])).toBe('new');
    expect(git(env.repo, ['branch', '--show-current'])).toBe('main');
  });

  it('by hand: commits with your message, merges, pushes', async () => {
    const env = personal(false);
    const t = branchTask(env);
    await runUntil(env, t.id, ['REVIEW_READY']);
    const r = await mergeTask(env.ctx, t.id, { message: 'Add the feature' });
    expect(r.done.join('\n')).toContain('merged feature/thing into main');
    expect(getTask(env.ctx.db, t.id).status).toBe('PUSHED');
    expect(git(env.origin, ['log', '-1', '--format=%s', 'main^2'])).toBe('Add the feature');
    expect(git(env.repo, ['log', '-1', '--format=%s', 'main'])).toBe("Merge branch 'feature/thing'"); // your checkout is on main: merged there
  });

  it('conflicts change nothing', async () => {
    const env = personal(false);
    const t = branchTask(env, 'clash.txt');
    await runUntil(env, t.id, ['REVIEW_READY']);
    sh(env.repo, 'sh', ['-c', 'echo mine > clash.txt && git add clash.txt && git commit -qm mine']);
    const before = git(env.repo, ['rev-parse', 'main']);
    await expect(mergeTask(env.ctx, t.id, { message: 'x' })).rejects.toThrow('nothing was merged');
    expect(git(env.repo, ['rev-parse', 'main'])).toBe(before);
    expect(git(env.repo, ['status', '--porcelain'])).toBe('');
  });

  it('work projects merge through pull requests', async () => {
    const env = makeEnv();
    const t = branchTask(env);
    await runUntil(env, t.id, ['REVIEW_READY']);
    expect(mergeBlocker(env.ctx, getTask(env.ctx.db, t.id))).toContain('pull requests');
  });
});

describe('orca finish', () => {
  it('a task on main: commits with a drafted message and pushes main', async () => {
    const env = personal(false);
    const t = createTask(env.ctx, { project: 'demo', title: 'Tweak the sky', agent: 'fake', description: work('sky.txt'), checks: [{ text: 'a.txt is good', check: 'review' }] });
    await runUntil(env, t.id, ['REVIEW_READY']);
    const r = await finishTask(env.ctx, t.id);
    expect(r.done.join('\n')).toContain('pushed origin/main');
    expect(getTask(env.ctx.db, t.id).status).toBe('PUSHED');
    expect(git(env.origin, ['log', '-1', '--format=%s', 'main'])).toBe('Tweak the sky');
  });

  it('a task on its own branch: merged like orca merge', async () => {
    const env = personal(false);
    const t = branchTask(env);
    await runUntil(env, t.id, ['REVIEW_READY']);
    await finishTask(env.ctx, t.id);
    expect(git(env.origin, ['log', '-1', '--format=%s', 'main'])).toBe("Merge branch 'feature/thing'");
  });

  it('work projects: pull requests', async () => {
    const env = makeEnv();
    const t = branchTask(env);
    await runUntil(env, t.id, ['REVIEW_READY']);
    expect(finishBlocker(env.ctx, getTask(env.ctx.db, t.id))).toContain('pull requests');
  });

  it('orca chat finishes a reviewed stack in one go: each next PR moves onto main unchanged, no second check', async () => {
    const env = personal(false);
    const one = await runUntil(env, createTask(env.ctx, { project: 'demo', title: 'Night sky', agent: 'fake', description: work('sky.txt') }).id, ['REVIEW_READY']);
    const two = await runUntil(env, createTask(env.ctx, { project: 'demo', title: 'Light pass', agent: 'fake', description: work('light.txt'), dependsOn: [one.id], nextPr: true }).id, ['REVIEW_READY']);
    const three = await runUntil(env, createTask(env.ctx, { project: 'demo', title: 'Polish', agent: 'fake', description: work('polish.txt'), dependsOn: [two.id], nextPr: true }).id, ['REVIEW_READY']);
    const client = await chat(env);
    const res = text(await client.callTool({ name: 'orca_finish_task', arguments: { ids: [`T${one.id}`, `T${two.id}`, `T${three.id}`] } })) as { finished: { id: string }[]; stopped?: string };
    expect(res.stopped).toBeUndefined();
    expect(res.finished.map((f) => f.id)).toEqual([`T${one.id}`, `T${two.id}`, `T${three.id}`]);
    for (const t of [one, two, three]) expect(getTask(env.ctx.db, t.id).status).toBe('PUSHED');
    expect(git(env.origin, ['show', 'main:polish.txt'])).toBe('new');
    expect(git(env.origin, ['log', '--format=%s', '--first-parent', 'main']).split('\n').slice(0, 3)).toEqual([expect.stringContaining('Merge branch'), expect.stringContaining('Merge branch'), 'Night sky']);
  });

  it('orca chat can\'t finish work projects', async () => {
    const env = makeEnv();
    const t = branchTask(env);
    await runUntil(env, t.id, ['REVIEW_READY']);
    const res = text(await (await chat(env)).callTool({ name: 'orca_finish_task', arguments: { ids: [`T${t.id}`] } })) as { finished: unknown[]; stopped: string };
    expect(res.finished).toEqual([]);
    expect(res.stopped).toContain('pull requests');
    expect(getTask(env.ctx.db, t.id).status).toBe('REVIEW_READY');
  });
});
