// Steps of one feature (a chain of single dependencies): only the last step
// asks for review. Earlier steps pass quietly (no notification, preview,
// inbox item or automatic finish); the last step's review card says how each
// earlier step came out, and automatic finish commits the whole feature once.

import { describe, expect, it } from 'vitest';
import { createTask } from '../../src/actions/tasks.ts';
import { inbox } from '../../src/cli/inbox.ts';
import { activityLine } from '../../src/cli/views.ts';
import { listEvents } from '../../src/db/events.ts';
import { getTask } from '../../src/db/tasks.ts';
import { taskLogDir } from '../../src/config/paths.ts';
import { readEvidence } from '../../src/verification/evidence.ts';
import { git } from '../../src/workspace/git.ts';
import { editProject, makeEnv, runUntil } from '../helpers.ts';

const REVIEW = '{"criteria": [{"n": 1, "verdict": "met", "where": "src/a.txt:1"}], "concerns": []}';
const work = (write: Record<string, string>) => `Do it.\n\`\`\`fake-agent\n${JSON.stringify([{ write }])}\n\`\`\`\n\`\`\`fake-review\n${REVIEW}\n\`\`\`\n`;

function step(env: ReturnType<typeof makeEnv>, title: string, write: Record<string, string>, dependsOn: number[] = []) {
  return createTask(env.ctx, { project: 'demo', title, agent: 'fake', description: work(write), checks: [{ text: 'a.txt is good', check: 'review' }], dependsOn });
}

function watchNotes(env: ReturnType<typeof makeEnv>): string[] {
  const notes: string[] = [];
  (env.ctx as { notify: (t: string, b: string) => void }).notify = (title) => notes.push(title);
  return notes;
}

describe('steps of one feature', () => {
  it('earlier steps pass quietly; the last step is reviewed as the whole feature', async () => {
    const env = makeEnv();
    const notes = watchNotes(env);
    const a = step(env, 'model', { 'src/a.txt': 'good\n', 'model.txt': '1\n' });
    const b = step(env, 'api', { 'src/a.txt': 'good\n', 'api.txt': '2\n' }, [a.id]);
    const c = step(env, 'page', { 'src/a.txt': 'good\n', 'page.txt': '3\n' }, [b.id]);

    // While the next step waits for a slot, a passed step is not waiting on you.
    await runUntil(env, a.id, ['REVIEW_READY', 'CONTINUED']);
    const passed = getTask(env.ctx.db, a.id);
    if (passed.status === 'REVIEW_READY') {
      expect(inbox(env.ctx).filter((i) => i.task === 'T' + a.id)).toEqual([]);
      expect(activityLine(env.ctx, passed)).toContain(`T${b.id} carries it on`);
    }

    const last = await runUntil(env, c.id, ['REVIEW_READY']);
    expect(getTask(env.ctx.db, a.id).status).toBe('CONTINUED');
    expect(getTask(env.ctx.db, b.id).status).toBe('CONTINUED');
    for (const t of [a, b]) expect(listEvents(env.ctx.db, t.id).some((e) => e.type === 'step.passed')).toBe(true);
    expect(notes.filter((n) => n.includes('ready for review'))).toEqual([`orca T${c.id} ready for review`]);
    expect(inbox(env.ctx).filter((i) => i.kind === 'review').map((i) => i.task)).toEqual([`T${c.id}`]);
    expect(activityLine(env.ctx, last)).toContain(`whole feature (T${a.id}, T${b.id} and this)`);
    const card = readEvidence(taskLogDir(env.ctx.paths, c.id))!.card!;
    expect(card.checked.filter((l) => l.startsWith('earlier step'))).toHaveLength(2);
  });

  it('a personal project commits and pushes the whole feature once, at the last step', async () => {
    const env = makeEnv({
      settings: (s) => {
        s.projects.direct_roots = [s.workspace_root.replace(/\/workspaces$/, '')];
        s.projects.auto_finish = true;
        s.drafts.model = '';
      },
    });
    editProject(env, (cfg) => (cfg.finish.after = []));
    const a = step(env, 'Add the model', { 'src/a.txt': 'good\n', 'model.txt': '1\n' });
    const b = step(env, 'Add the page', { 'src/a.txt': 'good\n', 'page.txt': '2\n' }, [a.id]);
    const done = await runUntil(env, b.id, ['PUSHED', 'REVIEW_READY', 'BLOCKED']);
    expect(done.status).toBe('PUSHED');
    expect(getTask(env.ctx.db, a.id)).toMatchObject({ status: 'CONTINUED', commitSha: null });
    expect(git(env.origin, ['log', '--format=%s', 'main']).split('\n')[0]).toBe('Add the page');
    expect(git(env.origin, ['show', '--name-only', '--format=', 'main']).split('\n').sort()).toEqual(['model.txt', 'page.txt', 'src/a.txt']);
  });
});
