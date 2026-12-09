// Setting up a new project (orca project create / orca_create_project):
// only inside allowed folders, clone or init + remote + one empty commit,
// registered with auto tests, never pushed.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createProject, resolveRoot, validRemoteUrl } from '../../src/actions/project-create.ts';
import { loadProject } from '../../src/actions/projects.ts';
import { buildMcpServer } from '../../src/mcp/server.ts';
import { makeEnv, makeRepo } from '../helpers.ts';

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

/** An env whose allowed project folder is <root>/work, and a fake host URL that maps to a local bare repo. */
function setup() {
  const env = makeEnv();
  const work = join(env.root, 'work');
  mkdirSync(work);
  env.ctx.settings.projects.roots = [work];
  const bare = join(env.root, 'host', 'notes.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
  // git@example.test:me/notes.git -> the local bare repo, without any network.
  vi.stubEnv('GIT_CONFIG_COUNT', '1');
  vi.stubEnv('GIT_CONFIG_KEY_0', `url.file://${bare}.insteadOf`);
  vi.stubEnv('GIT_CONFIG_VALUE_0', 'git@example.test:me/notes.git');
  return { env, work, bare, url: 'git@example.test:me/notes.git' };
}

describe('project create', () => {
  beforeEach(() => {
    for (const k of ['AUTHOR', 'COMMITTER']) {
      vi.stubEnv(`GIT_${k}_NAME`, 'Test');
      vi.stubEnv(`GIT_${k}_EMAIL`, 'test@example.com');
    }
  });
  afterEach(() => vi.unstubAllEnvs());

  it('accepts only https, ssh and git@ remote URLs', () => {
    for (const ok of ['git@github.com:me/notes.git', 'git@bitbucket.org:team/app.git', 'https://github.com/me/notes.git', 'ssh://git@host.com/me/x.git']) expect(validRemoteUrl(ok)).toBe(true);
    for (const bad of ['/tmp/x.git', 'file:///tmp/x.git', 'ext::sh -c touch% /tmp/pwned', '--upload-pack=touch /tmp/x', 'http://github.com/me/x.git', 'git@host:../../etc', 'https://github.com/a b', 'https://host.com/']) expect(validRemoteUrl(bad)).toBe(false);
  });

  it('only creates inside the folders listed in settings', () => {
    expect(() => resolveRoot([], 'work')).toThrow(/projects.roots/);
    expect(() => resolveRoot(['/a/work', '/a/self'], 'Desktop')).toThrow(/work, self/);
    expect(resolveRoot(['/a/work', '/a/self'], 'Self')).toBe('/a/self');
    const { env } = setup();
    expect(() => createProject(env.ctx, { in: 'work', folder: '../escape' })).toThrow(/invalid folder name/);
    expect(() => createProject(env.ctx, { in: 'work', folder: 'x', remote: '/tmp/local.git' })).toThrow(/remote URL/);
  });

  it('new empty remote: git init, origin, one empty commit, auto tests, nothing pushed', () => {
    const { env, work, bare, url } = setup();
    const r = createProject(env.ctx, { in: 'work', folder: 'notes', remote: url, aliases: ['nt'] });
    expect(r.how).toBe('initialized');
    expect(r.path).toBe(join(work, 'notes'));
    expect(git(r.path, 'config', 'remote.origin.url')).toBe(url); // as given (get-url would apply the test's insteadOf)
    expect(git(r.path, 'log', '--format=%s')).toBe('Initial commit');
    expect(git(r.path, 'ls-files')).toBe(''); // the commit is empty
    expect(git(bare, 'for-each-ref')).toBe(''); // never pushed
    expect(r.next[0]).toContain(`git -C ${r.path} push -u origin main`);
    const { cfg } = loadProject(env.ctx, 'nt');
    expect(cfg).toMatchObject({ name: 'notes', base_branch: 'main', verification: { mode: 'auto' } });
  });

  it('remote with branches: clones it', () => {
    const { env, bare, url } = setup();
    const { repo } = makeRepo(join(env.root, 'seed'));
    git(repo, 'push', '-q', bare, 'main');
    const r = createProject(env.ctx, { in: 'work', folder: 'notes', remote: url });
    expect(r.how).toBe('cloned');
    expect(existsSync(join(r.path, 'README.md'))).toBe(true);
    expect(loadProject(env.ctx, 'notes').cfg.base_branch).toBe('main');
  });

  it('never touches an existing folder, and leaves nothing behind when registering fails', () => {
    const { env, work } = setup();
    mkdirSync(join(work, 'taken'));
    expect(() => createProject(env.ctx, { in: 'work', folder: 'taken' })).toThrow(/already exists/);
    expect(() => createProject(env.ctx, { in: 'work', folder: 'other', name: 'demo' })).toThrow(/already exists/); // project name in use
    expect(existsSync(join(work, 'other'))).toBe(false);
  });

  it('works from orca chat through MCP', async () => {
    const { env, url } = setup();
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    await buildMcpServer(env.ctx).connect(serverT);
    const client = new Client({ name: 'test', version: '0' });
    await client.connect(clientT);
    const tool = (await client.listTools()).tools.find((t) => t.name === 'orca_create_project')!;
    expect(tool.description).toContain('"work"');
    expect(Object.keys((tool.inputSchema as { properties: object }).properties).sort()).toEqual(['agent', 'aliases', 'description', 'folder', 'in', 'name', 'remote']);
    const res = (await client.callTool({ name: 'orca_create_project', arguments: { in: 'work', folder: 'notes', remote: url } })) as { content: { text: string }[] };
    expect(JSON.parse(res.content[0]!.text)).toMatchObject({ added: 'notes', how: 'initialized', tests: { mode: 'auto' } });
  });
});
