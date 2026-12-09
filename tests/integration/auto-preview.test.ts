// Automatic preview (actions/auto-preview.ts): a task reaching review is on
// the local site already, unless you're using the site or previewing yourself.

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { commitTask } from '../../src/actions/review.ts';
import { startPreview } from '../../src/actions/preview.ts';
import { getPreview } from '../../src/db/previews.ts';
import { listEvents } from '../../src/db/events.ts';
import { samePath } from '../../src/workspace/herd.ts';
import { editProject, fakeTask, makeEnv, runUntil } from '../helpers.ts';
import { site, withHerd } from '../herd-fake.ts';

const good = [{ write: { 'src/a.txt': 'good\n' } }];
const skipped = (env: ReturnType<typeof makeEnv>, id: number) => listEvents(env.ctx.db, id).find((e) => e.type === 'preview.auto')?.payload;

describe('automatic preview', () => {
  it('a worktree task in review is on the site; committing it gives the site back', async () => {
    const env = makeEnv();
    const herd = withHerd(env, [site(env)]);
    const t = await runUntil(env, fakeTask(env, good).id, ['REVIEW_READY']);
    expect(getPreview(env.ctx.db, t.projectId)).toMatchObject({ taskId: t.id, auto: 1 });
    expect(samePath(herd.sites()[0]!.path, t.workspacePath!)).toBe(true);
    commitTask(env.ctx, t.id, 'Make a good');
    await env.scheduler.tick();
    expect(getPreview(env.ctx.db, t.projectId)).toBeNull();
    expect(samePath(herd.sites()[0]!.path, env.repo)).toBe(true);
  });

  it("never replaces a preview you started, nor takes the site while your checkout has changes; off per project", async () => {
    const env = makeEnv();
    withHerd(env, [site(env)]);
    editProject(env, (cfg) => {
      cfg.preview.auto = false;
    });
    const a = await runUntil(env, fakeTask(env, good).id, ['REVIEW_READY']);
    expect(skipped(env, a.id)).toEqual({ skipped: 'preview.auto is off' });
    editProject(env, (cfg) => {
      cfg.preview.auto = true;
    });
    startPreview(env.ctx, a.id); // yours
    const b = await runUntil(env, fakeTask(env, good).id, ['REVIEW_READY']);
    expect(skipped(env, b.id)).toEqual({ skipped: `you are previewing T${a.id}` });
    expect(getPreview(env.ctx.db, a.projectId)).toMatchObject({ taskId: a.id, auto: 0 });

    const env2 = makeEnv();
    withHerd(env2, [site(env2)]);
    writeFileSync(join(env2.repo, 'notes.txt'), 'mine\n');
    const c = await runUntil(env2, fakeTask(env2, good).id, ['REVIEW_READY']);
    expect(skipped(env2, c.id)).toMatchObject({ skipped: expect.stringContaining('uncommitted changes') });
  });
});
