// Project aliases, scanning folders for repos, default branch, task search.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { scanProjects, suggestVerifyCommands } from '../../src/actions/project-scan.ts';
import { addProject, defaultBranch, loadProject, setProjectAliases } from '../../src/actions/projects.ts';
import { createTask } from '../../src/actions/tasks.ts';
import { findTasks } from '../../src/cli/search.ts';
import { listProjects } from '../../src/db/projects.ts';
import { transitionTask } from '../../src/db/tasks.ts';
import { makeEnv, makeRepo, sh, tempDir } from '../helpers.ts';

describe('project aliases', () => {
  it('resolves name or alias, case-insensitively, everywhere a project is named', () => {
    const env = makeEnv();
    setProjectAliases(env.ctx, 'demo', ['nw', 'NorthX'], 'Northwind site');
    for (const name of ['demo', 'DEMO', 'nw', 'NW', 'northx']) expect(loadProject(env.ctx, name).cfg.name).toBe('demo');
    expect(loadProject(env.ctx, 'nw').cfg.description).toBe('Northwind site');
    const t = createTask(env.ctx, { project: 'NW', title: 'via alias' });
    expect(t.projectId).toBe(loadProject(env.ctx, 'demo').row.id);
    expect(() => loadProject(env.ctx, 'nope')).toThrow(/unknown project/);
  });

  it('refuses aliases or names that another project already uses', () => {
    const env = makeEnv();
    setProjectAliases(env.ctx, 'demo', ['nw']);
    const other = makeRepo(tempDir()).repo;
    expect(() => addProject(env.ctx, other, { name: 'nw' })).toThrow(/already exists \(alias of demo\)/);
    expect(() => addProject(env.ctx, other, { name: 'other', aliases: ['NW'] })).toThrow(/already used by project demo/);
    addProject(env.ctx, other, { name: 'other', aliases: ['oth'] });
    expect(() => setProjectAliases(env.ctx, 'other', ['demo'])).toThrow(/already used by project demo/);
  });
});

describe('project scan', () => {
  it('registers each git repo in a folder once, with suggested verify commands', () => {
    const env = makeEnv(); // registers env.repo as "demo"
    const folder = tempDir();
    const laravel = makeRepo(join(folder, 'l')).repo; // <folder>/l/repo
    writeFileSync(join(laravel, 'artisan'), '');
    const shop = makeRepo(tempDir()).repo;
    sh(folder, 'mv', [laravel, join(folder, 'Shop-API')]);
    sh(folder, 'mv', [shop, join(folder, 'web')]);
    sh(folder, 'rm', ['-rf', join(folder, 'l')]);
    writeFileSync(join(folder, 'web', 'package.json'), JSON.stringify({ scripts: { test: 'vitest run' } }));
    writeFileSync(join(folder, 'web', 'pnpm-lock.yaml'), '');
    mkdirSync(join(folder, 'notes'));

    expect(scanProjects(env.ctx, [folder], { dryRun: true }).added).toHaveLength(2);
    expect(listProjects(env.ctx.db)).toHaveLength(1);

    const res = scanProjects(env.ctx, [folder]);
    expect(res.added.map((a) => [a.name, a.verify, a.mode])).toEqual([
      ['shop-api', ['php artisan test'], 'auto'],
      ['web', ['pnpm test'], 'auto'], // tests run on their own (on a test database)
    ]);
    expect(res.skipped).toEqual([{ path: join(folder, 'notes'), reason: 'not a git repository' }]);
    expect(scanProjects(env.ctx, [folder]).skipped.filter((s) => s.reason === 'already registered')).toHaveLength(2);
  });

  it('suggests nothing for the npm placeholder test script', () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }));
    expect(suggestVerifyCommands(dir)).toEqual([]);
  });

  it('picks develop if it exists, else the remote default branch, else main', () => {
    const { repo } = makeRepo(tempDir());
    expect(defaultBranch(repo)).toBe('main');
    sh(repo, 'git', ['branch', 'release']);
    sh(repo, 'git', ['push', '-q', 'origin', 'release']);
    sh(repo, 'git', ['remote', 'set-head', 'origin', 'release']);
    expect(defaultBranch(repo)).toBe('release');
    sh(repo, 'git', ['push', '-q', 'origin', 'main:develop']); // develop only on the remote
    sh(repo, 'git', ['fetch', '-q', 'origin']);
    expect(defaultBranch(repo)).toBe('develop');
  });
});

describe('task search', () => {
  it('matches all words across title and description, by project alias, including finished tasks', () => {
    const env = makeEnv();
    setProjectAliases(env.ctx, 'demo', ['news']);
    const btn = createTask(env.ctx, { project: 'demo', title: 'Primary button colour', description: 'make the primary btn pink' });
    createTask(env.ctx, { project: 'demo', title: 'Footer links', description: 'pink footer' });
    createTask(env.ctx, { project: 'demo', title: '100% width_hero', description: '' });
    transitionTask(env.ctx.db, btn.id, 'CANCELED');

    const ids = (o: Parameters<typeof findTasks>[1]) => findTasks(env.ctx, o).map((t) => t.id);
    expect(ids({ text: 'primary pink', project: 'NEWS' })).toEqual([`T${btn.id}`]);
    expect(ids({ text: 'pink' })).toHaveLength(2);
    expect(ids({ text: 'pink', status: 'canceled' })).toEqual([`T${btn.id}`]);
    expect(ids({ text: '100%' })).toHaveLength(1);
    expect(ids({ text: '%' })).toHaveLength(1); // % is literal, not a wildcard
    expect(ids({ text: 'width_' })).toHaveLength(1);
    expect(ids({ text: 'nothing-like-this' })).toEqual([]);
    expect(() => findTasks(env.ctx, { status: 'FINISHED' })).toThrow(/unknown status/);
  });
});
