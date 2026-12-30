// The MCP server: tools work, and the safety boundary holds (no tool can
// approve, confirm, commit or push; retry only what isn't a test decision).

import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it } from 'vitest';
import { getTask } from '../../src/db/tasks.ts';
import { buildMcpServer } from '../../src/mcp/server.ts';
import { workspaceEnv } from '../../src/runners/env.ts';
import { fakeTask, makeEnv, makeRepo, runUntil } from '../helpers.ts';
import { loadProject } from '../../src/actions/projects.ts';
import { site, withHerd } from '../herd-fake.ts';
import { samePath } from '../../src/workspace/herd.ts';

async function connect(env: ReturnType<typeof makeEnv>) {
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await buildMcpServer(env.ctx).connect(serverT);
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(clientT);
  return client;
}

function text(res: unknown): unknown {
  const content = (res as { content: { text: string }[] }).content;
  return JSON.parse(content[0]!.text) as unknown;
}

describe('MCP server', () => {
  it('exposes only read + create/cancel tools', async () => {
    const client = await connect(makeEnv());
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual([
      'orca_add_project',
      'orca_approvals',
      'orca_cancel_task',
      'orca_check_plan',
      'orca_conflicts',
      'orca_create_plan',
      'orca_create_project',
      'orca_create_task',
      'orca_draft',
      'orca_end_preview',
      'orca_find_sessions',
      'orca_find_tasks',
      'orca_finish_task',
      'orca_inbox',
      'orca_intake',
      'orca_mark_checked',
      'orca_move_to_main',
      'orca_plan',
      'orca_plans',
      'orca_playbook',
      'orca_preview_task',
      'orca_projects',
      'orca_reject_task',
      'orca_remove_project',
      'orca_retry_task',
      'orca_session',
      'orca_status',
      'orca_task',
      'orca_task_log',
      'orca_triage',
      'orca_triage_mark',
      'orca_trust',
    ]);
    for (const forbidden of ['approve', 'commit', 'push', 'confirm', 'clean', 'deny', 'verify', 'skip', 'pause', 'resume']) {
      expect(names.some((n) => n.includes(forbidden))).toBe(false);
    }
  });

  it('adds a project when the human asks in chat: auto tests, commands from the stack', async () => {
    const env = makeEnv();
    const client = await connect(env);
    const { repo } = makeRepo(join(env.root, 'other'));
    mkdirSync(join(repo, 'sub'));
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ scripts: { test: 'vitest run', evil: 'rm -rf ~' } }));
    const res = text(await client.callTool({ name: 'orca_add_project', arguments: { path: repo, name: 'brain', aliases: ['br'], description: 'The brain app', agent: 'claude' } })) as {
      added: string;
      base: string;
      aliases: string[];
      agent: string;
      tests: { mode: string; commands: string[] };
    };
    expect(res).toMatchObject({ added: 'brain', aliases: ['br'], agent: 'claude', tests: { mode: 'auto', commands: ['npm test'] } });
    expect(loadProject(env.ctx, 'br').cfg.description).toBe('The brain app');

    const call = async (args: Record<string, unknown>) => (await client.callTool({ name: 'orca_add_project', arguments: args })) as { isError?: boolean; content: { text: string }[] };
    expect((await call({ path: repo, name: 'brain2' })).content[0]!.text).toContain('already registered as project brain');
    // A registered project whose folder was deleted doesn't block adding others.
    const gone = makeRepo(join(env.root, 'gone')).repo;
    expect((await call({ path: gone, name: 'gone' })).isError).toBeFalsy();
    rmSync(gone, { recursive: true, force: true });
    const next = makeRepo(join(env.root, 'next')).repo;
    expect((await call({ path: next, name: 'next' })).isError).toBeFalsy();
    expect((await call({ path: join(repo, 'sub') })).isError).toBe(true); // not a repository top folder
    expect((await call({ path: env.root, name: '../escape' })).isError).toBe(true); // names can't leave the projects folder
    // No way to pass verification commands, auto mode or setup commands.
    const schema = (await client.listTools()).tools.find((t) => t.name === 'orca_add_project')!.inputSchema as { properties: Record<string, unknown> };
    expect(Object.keys(schema.properties).sort()).toEqual(['agent', 'aliases', 'description', 'name', 'path']);
  });

  it('rejects work in review with feedback: the agent resumes with it', async () => {
    const env = makeEnv();
    const t = await runUntil(env, fakeTask(env, [{ write: { 'src/a.txt': 'good\n' } }]).id, ['REVIEW_READY']);
    const client = await connect(env);
    const res = text(await client.callTool({ name: 'orca_reject_task', arguments: { id: `T${t.id}`, feedback: 'Keep it additive.' } })) as { status: string };
    expect(res.status).toBe('READY');
    expect(getTask(env.ctx.db, t.id).pendingFeedback).toContain('Keep it additive.');
    const again = (await client.callTool({ name: 'orca_reject_task', arguments: { id: `T${t.id}`, feedback: 'more' } })) as { content: { text: string }[] };
    expect(again.content[0]!.text).toContain('only tasks in review or done');
  });

  it('retries a stopped task when asked; test decisions stay the human\'s', async () => {
    const env = makeEnv();
    const lazy = await runUntil(env, fakeTask(env, [{ text: 'nothing to do' }]).id, ['BLOCKED']);
    const client = await connect(env);
    const res = text(await client.callTool({ name: 'orca_retry_task', arguments: { id: `T${lazy.id}`, message: 'Write src/a.txt.' } })) as { status: string };
    expect(res.status).toBe('READY');
    expect(getTask(env.ctx.db, lazy.id).pendingFeedback).toContain('Write src/a.txt.');

    const waiting = makeEnv({ confirm: false });
    const t = await runUntil(waiting, fakeTask(waiting, [{ write: { 'src/a.txt': 'good\n' } }]).id, ['BLOCKED']);
    const refused = (await (await connect(waiting)).callTool({ name: 'orca_retry_task', arguments: { id: `T${t.id}` } })) as { content: { text: string }[] };
    expect(refused.content[0]!.text).toContain("can't be retried from chat");
    expect(getTask(waiting.ctx.db, t.id).status).toBe('BLOCKED');
  });

  it('moves a stopped task into the main checkout when asked, and refuses while that checkout has changes', async () => {
    const env = makeEnv();
    const t = await runUntil(env, fakeTask(env, [{ write: { 'src/a.txt': 'good\n' } }]).id, ['REVIEW_READY']);
    const client = await connect(env);
    writeFileSync(join(env.repo, 'notes.txt'), 'mine\n');
    const refused = (await client.callTool({ name: 'orca_move_to_main', arguments: { id: `T${t.id}` } })) as { isError?: boolean; content: { text: string }[] };
    expect(refused.content[0]!.text).toContain('uncommitted changes');
    rmSync(join(env.repo, 'notes.txt'));
    const moved = text(await client.callTool({ name: 'orca_move_to_main', arguments: { id: `T${t.id}` } })) as { moved: boolean; path: string };
    expect(moved).toMatchObject({ moved: true, path: env.repo });
    expect(getTask(env.ctx.db, t.id).workspacePath).toBe(env.repo);
  });

  it('previews a task on the local site when asked, and ends it when the human is done', async () => {
    const env = makeEnv();
    const herd = withHerd(env, [site(env)]);
    const t = await runUntil(env, fakeTask(env, [{ write: { 'src/a.txt': 'good\n' } }]).id, ['REVIEW_READY']);
    const client = await connect(env);
    const on = text(await client.callTool({ name: 'orca_preview_task', arguments: { id: `T${t.id}` } })) as { url: string; previewing: string };
    expect(on).toMatchObject({ url: 'https://demo.test', previewing: 'T1' });
    expect(samePath(herd.sites()[0]!.path, t.workspacePath!)).toBe(true);
    const status = text(await client.callTool({ name: 'orca_status', arguments: {} })) as { previews: { url: string; task: string }[] };
    expect(status.previews).toEqual([{ url: 'https://demo.test', task: 'T1', servesInsteadOf: env.repo }]);
    const off = text(await client.callTool({ name: 'orca_end_preview', arguments: {} })) as { servesAgain: string };
    expect(off.servesAgain).toBe(env.repo);
    expect(samePath(herd.sites()[0]!.path, env.repo)).toBe(true);
    const again = (await client.callTool({ name: 'orca_end_preview', arguments: {} })) as { isError?: boolean; content: { text: string }[] };
    expect(again.content[0]!.text).toContain('nothing is being previewed');
  });

  it('creates tasks and reports status and details', async () => {
    const env = makeEnv();
    const client = await connect(env);
    const created = text(await client.callTool({ name: 'orca_create_task', arguments: { project: 'demo', title: 'Add a thing', description: 'details' } })) as { id: string };
    expect(created.id).toMatch(/^T\d+$/);

    const status = text(await client.callTool({ name: 'orca_status', arguments: {} })) as { tasks: { id: string; status: string }[] };
    expect(status.tasks.map((t) => t.id)).toContain(created.id);

    const detail = text(await client.callTool({ name: 'orca_task', arguments: { id: created.id } })) as { title: string };
    expect(detail.title).toBe('Add a thing');
  });

  it('lists pending approvals read-only and returns errors as tool errors', async () => {
    const env = makeEnv();
    const t = fakeTask(env, [{ deny: ['composer require x/y'] }]);
    await runUntil(env, t.id, ['NEEDS_APPROVAL']);
    const client = await connect(env);
    const approvals = text(await client.callTool({ name: 'orca_approvals', arguments: {} })) as { command: string }[];
    expect(approvals.map((a) => a.command)).toEqual(['composer require x/y']);
    expect(getTask(env.ctx.db, t.id).status).toBe('NEEDS_APPROVAL');

    const bad = await client.callTool({ name: 'orca_task', arguments: { id: 'T999' } });
    expect(bad.isError).toBe(true);
  });
});

describe('MCP plans and inbox', () => {
  it('creates a plan with dependencies by key and reports it', async () => {
    const env = makeEnv();
    const client = await connect(env);
    const res = text(
      await client.callTool({
        name: 'orca_create_plan',
        arguments: {
          title: 'Billing',
          tasks: [
            { key: 'model', project: 'demo', title: 'Add billing model', description: 'd' },
            { key: 'api', project: 'demo', title: 'Billing API', description: 'd', depends_on: ['model'] },
          ],
        },
      }),
    ) as { plan: string; tasks: { key: string; id: string; status: string }[] };
    expect(res.plan).toMatch(/^P\d+$/);
    expect(res.tasks.map((t) => t.status)).toEqual(['READY', 'QUEUED']);

    const plan = text(await client.callTool({ name: 'orca_plan', arguments: { id: res.plan } })) as { tasks: { id: string; dependsOn: string[] }[] };
    expect(plan.tasks[1]!.dependsOn).toEqual([res.tasks[0]!.id]);
    const plans = text(await client.callTool({ name: 'orca_plans', arguments: {} })) as { id: string; tasks: number }[];
    expect(plans).toEqual([expect.objectContaining({ id: res.plan, tasks: 2 })]);

    const bad = await client.callTool({
      name: 'orca_create_plan',
      arguments: { title: 'Bad', tasks: [{ key: 'a', project: 'demo', title: 'xyz', description: 'd', depends_on: ['b'] }, { key: 'b', project: 'demo', title: 'xyz', description: 'd' }] },
    });
    expect(bad.isError).toBe(true);
  });

  it('lists what the human must do, with commands', async () => {
    const env = makeEnv();
    const t = fakeTask(env, [{ deny: ['composer require x/y'] }]);
    await runUntil(env, t.id, ['NEEDS_APPROVAL']);
    const client = await connect(env);
    const items = text(await client.callTool({ name: 'orca_inbox', arguments: {} })) as { kind: string; commands: string[] }[];
    expect(items).toHaveLength(1);
    expect(items[0]!.kind).toBe('approve-command');
    expect(items[0]!.commands[0]).toMatch(/^orca approve-cmd A\d+$/);
  });
});

describe('MCP inside orca workers', () => {
  it('refuses to start when launched by an orca-managed agent', () => {
    const bin = join(import.meta.dirname, '..', '..', 'bin', 'orca.js');
    const r = spawnSync(process.execPath, [bin, 'mcp'], { env: workspaceEnv({}), encoding: 'utf8', input: '' });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('refusing to run inside an orca-managed agent');
  });
});
