// `orca preview`: re-linking the project's local site (Herd) to a task's
// worktree and back. A fake herd CLI keeps its sites in a JSON file.

import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { cleanTask, removeOrphan } from '../../src/actions/cleanup.ts';
import { moveToMainCheckout } from '../../src/actions/move-to-main.ts';
import { startPreview, stopPreview } from '../../src/actions/preview.ts';
import { cancelTask, createTask } from '../../src/actions/tasks.ts';
import { HUMAN_ONLY } from '../../src/cli/human-only.ts';
import { getPreview, previewOfTask } from '../../src/db/previews.ts';
import { actionsFor } from '../../src/panel/actions.ts';
import { buildPanelModel } from '../../src/panel/model.ts';
import { samePath } from '../../src/workspace/herd.ts';
import { editProject, fakeTask, makeEnv, runUntil } from '../helpers.ts';
import { site, withHerd } from '../herd-fake.ts';

const good = [{ write: { 'src/a.txt': 'good\n', 'resources/js/app.vue': '<template/>\n' } }];

describe('orca preview', () => {
  it("serves the project's site from a task's worktree, and back", async () => {
    const env = makeEnv();
    editProject(env, (cfg) => { cfg.preview.auto = false; }); // tests the manual preview
    const herd = withHerd(env, [site(env), site(env, { site: 'other', url: 'https://other.test', path: '/elsewhere' })]);
    const t = await runUntil(env, fakeTask(env, good).id, ['REVIEW_READY']);
    const ws = t.workspacePath!;

    const r = startPreview(env.ctx, t.id);
    expect(r).toMatchObject({ url: 'https://demo.test', site: 'demo', path: ws });
    expect(r.notes.join(' ')).toContain('front-end files changed (resources/js/app.vue)');
    expect(samePath(herd.sites()[0]!.path, ws)).toBe(true);
    expect(herd.sites()[1]!.path).toBe('/elsewhere'); // other sites untouched
    const link = herd.calls().find((c) => c.args[0] === 'link')!;
    expect(link.args).toEqual(['link', 'demo', '--no-interaction', '--no-ansi']);
    expect(samePath(link.cwd, ws)).toBe(true);
    expect(getPreview(env.ctx.db, t.projectId)).toMatchObject({ taskId: t.id, homePath: env.repo });
    expect(buildPanelModel(env.ctx).previews).toEqual([{ url: 'demo.test', task: 'T1' }]);
    expect(startPreview(env.ctx, t.id).notes).toEqual(['already previewing']);

    const back = stopPreview(env.ctx, t.projectId);
    expect(back.path).toBe(env.repo);
    expect(samePath(herd.sites()[0]!.path, env.repo)).toBe(true);
    expect(getPreview(env.ctx.db, t.projectId)).toBeNull();
    expect(HUMAN_ONLY.has('preview')).toBe(true);
  });

  it('switches between tasks and keeps your checkout as the way back', async () => {
    const env = makeEnv();
    const herd = withHerd(env, [site(env)]);
    const a = await runUntil(env, fakeTask(env, good).id, ['REVIEW_READY']);
    const b = await runUntil(env, fakeTask(env, [{ write: { 'src/a.txt': 'good\n' } }]).id, ['REVIEW_READY']);
    startPreview(env.ctx, a.id);
    const r = startPreview(env.ctx, b.id);
    expect(r.notes).toEqual(['T1 is no longer previewed']); // no front-end note: only src/a.txt changed
    expect(samePath(herd.sites()[0]!.path, b.workspacePath!)).toBe(true);
    expect(getPreview(env.ctx.db, b.projectId)).toMatchObject({ taskId: b.id, homePath: env.repo });
    stopPreview(env.ctx, b.projectId);
    expect(samePath(herd.sites()[0]!.path, env.repo)).toBe(true);
  });

  it('points the site back before the previewed worktree is removed or moved', async () => {
    const env = makeEnv();
    const herd = withHerd(env, [site(env)]);
    const t = await runUntil(env, fakeTask(env, good).id, ['REVIEW_READY']);
    startPreview(env.ctx, t.id);
    await cancelTask(env.ctx, t.id);
    cleanTask(env.ctx, t.id, { force: true });
    expect(samePath(herd.sites()[0]!.path, env.repo)).toBe(true);
    expect(previewOfTask(env.ctx.db, t.id)).toBeNull();

    const m = await runUntil(env, fakeTask(env, good).id, ['REVIEW_READY']);
    startPreview(env.ctx, m.id);
    moveToMainCheckout(env.ctx, m.id);
    expect(samePath(herd.sites()[0]!.path, env.repo)).toBe(true); // where the task now is
    expect(previewOfTask(env.ctx.db, m.id)).toBeNull();
  });

  it('points a site linked to the worktree by hand back before any removal (clean, orphan)', async () => {
    const env = makeEnv();
    const herd = withHerd(env, [site(env)]);
    const t = await runUntil(env, fakeTask(env, good).id, ['REVIEW_READY']);
    // No preview recorded: someone ran `herd link demo` in the worktree themselves.
    herd.set([site(env, { path: t.workspacePath! }), site(env, { site: 'other', url: 'https://other.test', path: '/elsewhere' })]);
    await cancelTask(env.ctx, t.id);
    cleanTask(env.ctx, t.id, { force: true });
    expect(samePath(herd.sites()[0]!.path, env.repo)).toBe(true);
    expect(herd.sites()[1]!.path).toBe('/elsewhere');

    // A folder no task owns any more (orca clean --orphans).
    const o = await runUntil(env, fakeTask(env, good).id, ['REVIEW_READY']);
    const folder = o.workspacePath!;
    startPreview(env.ctx, o.id);
    env.ctx.db.prepare('UPDATE tasks SET workspace_path = NULL WHERE id = ?').run(o.id);
    removeOrphan(env.ctx, folder);
    expect(existsSync(folder)).toBe(false);
    expect(samePath(herd.sites()[0]!.path, env.repo)).toBe(true);
    expect(previewOfTask(env.ctx.db, o.id)).toBeNull();
  });

  it("leaves sites that don't serve the project alone, and explains", async () => {
    const env = makeEnv();
    withHerd(env, [site(env, { path: '/somewhere/else' })]);
    const t = await runUntil(env, fakeTask(env, good).id, ['REVIEW_READY']);
    expect(() => startPreview(env.ctx, t.id)).toThrow(/no Herd site serves .*herd link/);
    editProject(env, (cfg) => (cfg.preview.site = 'demo'));
    expect(() => startPreview(env.ctx, t.id)).toThrow(/serves \/somewhere\/else, not demo; orca leaves it alone/);
    env.ctx.settings.preview.herd = join(env.root, 'no-herd-here');
    expect(() => startPreview(env.ctx, t.id)).toThrow('Laravel Herd not found');
  });

  it('follows the work when a dependent task continues in the previewed worktree', async () => {
    const env = makeEnv();
    const herd = withHerd(env, [site(env)]);
    const base = await runUntil(env, fakeTask(env, good).id, ['REVIEW_READY']);
    startPreview(env.ctx, base.id);
    const description = `\`\`\`fake-agent\n${JSON.stringify([{ write: { 'src/a.txt': 'good\n', 'more.txt': '2\n' } }])}\n\`\`\``;
    const child = createTask(env.ctx, { project: 'demo', title: 'next step', description, agent: 'fake', dependsOn: [base.id] });
    const done = await runUntil(env, child.id, ['REVIEW_READY']);
    expect(previewOfTask(env.ctx.db, child.id)).toMatchObject({ taskId: child.id });
    expect(samePath(herd.sites()[0]!.path, done.workspacePath!)).toBe(true); // same folder, still served
  });

  it('refuses a task in the main checkout: the site already shows it', async () => {
    const env = makeEnv({ mainCheckout: true });
    withHerd(env, [site(env)]);
    const t = await runUntil(env, fakeTask(env, good).id, ['REVIEW_READY']);
    expect(() => startPreview(env.ctx, t.id)).toThrow('already at https://demo.test');
  });

  it('offers b in the panel: preview, then end preview', async () => {
    const env = makeEnv();
    editProject(env, (cfg) => { cfg.preview.auto = false; }); // tests the manual preview
    const herd = withHerd(env, [site(env)]);
    const t = await runUntil(env, fakeTask(env, good).id, ['REVIEW_READY']);
    const row = () => buildPanelModel(env.ctx).rows.find((r) => r.taskId === t.id)!;
    const b = actionsFor(env.ctx, row()).find((a) => a.key === 'b')!;
    expect(b.label).toBe('preview');
    expect(await b.run('')).toMatch(/^https:\/\/demo\.test now shows T1; front-end files changed/);
    const end = actionsFor(env.ctx, row()).find((a) => a.key === 'b')!;
    expect(end.label).toBe('end preview');
    expect(await end.run('')).toBe('https://demo.test serves your checkout again');
    expect(samePath(herd.sites()[0]!.path, env.repo)).toBe(true);
  });
});
