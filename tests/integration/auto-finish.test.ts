// Automatic finish (actions/auto-finish.ts): a personal project's plain
// "verified" task is committed, pushed (base branch, fast-forward) and
// followed by finish.after, by itself. Anything less waits for you.

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createTask } from '../../src/actions/tasks.ts';
import { inbox } from '../../src/cli/inbox.ts';
import { getTask } from '../../src/db/tasks.ts';
import { git } from '../../src/workspace/git.ts';
import { editProject, makeEnv, runUntil } from '../helpers.ts';

const verifiedTask = (review = '{"criteria": [{"n": 1, "verdict": "met", "where": "src/a.txt:1"}], "concerns": []}') =>
  `Do it.\n\`\`\`fake-agent\n${JSON.stringify([{ write: { 'src/a.txt': 'good\n' } }])}\n\`\`\`\n\`\`\`fake-review\n${review}\n\`\`\`\n`;

function personal(autoFinish: boolean, withNotes = false) {
  const env = makeEnv({
    settings: (s) => {
      s.projects.direct_roots = [s.workspace_root.replace(/\/workspaces$/, '')];
      s.projects.auto_finish = autoFinish;
      s.projects.auto_finish_with_notes = withNotes;
      s.drafts.model = ''; // template commit message: no model call in tests
    },
  });
  editProject(env, (cfg) => {
    cfg.finish.after = ['echo after > after-ran.txt'];
  });
  return env;
}

describe('automatic finish', () => {
  it('plain verified on a personal project: committed, pushed to main, finish.after run', async () => {
    const env = personal(true);
    const t = createTask(env.ctx, { project: 'demo', title: 'Make a good', agent: 'fake', description: verifiedTask(), checks: [{ text: 'a.txt is good', check: 'review' }] });
    const done = await runUntil(env, t.id, ['PUSHED', 'REVIEW_READY']);
    expect(done.status).toBe('PUSHED');
    expect(git(env.origin, ['log', '-1', '--format=%s', 'main'])).toBe('Make a good');
    expect(git(env.origin, ['rev-parse', 'main'])).toBe(done.commitSha);
    expect(existsSync(join(env.repo, 'after-ran.txt'))).toBe(true);
  });

  it('anything less than plain verified waits for you; off unless you opted in; work projects never', async () => {
    const env = personal(true);
    const eyes = createTask(env.ctx, { project: 'demo', title: 'Unclear', agent: 'fake', description: verifiedTask('{"criteria": [], "concerns": []}'), checks: [{ text: 'looks right', check: 'review' }] });
    expect((await runUntil(env, eyes.id, ['PUSHED', 'REVIEW_READY'])).status).toBe('REVIEW_READY');
    expect(getTask(env.ctx.db, eyes.id).evidenceVerdict).toBe('needs_eyes');

    const off = personal(false);
    const t2 = createTask(off.ctx, { project: 'demo', title: 'Make a good', agent: 'fake', description: verifiedTask(), checks: [{ text: 'a.txt is good', check: 'review' }] });
    expect((await runUntil(off, t2.id, ['PUSHED', 'REVIEW_READY'])).status).toBe('REVIEW_READY');

    const work = makeEnv({ settings: (s) => { s.projects.auto_finish = true; s.drafts.model = ''; } });
    const t3 = createTask(work.ctx, { project: 'demo', title: 'Make a good', agent: 'fake', description: verifiedTask(), checks: [{ text: 'a.txt is good', check: 'review' }] });
    expect((await runUntil(work, t3.id, ['PUSHED', 'REVIEW_READY'])).status).toBe('REVIEW_READY'); // branches and PRs stay yours
  });

  it('"verified, with notes": waits for you, unless auto_finish_with_notes; then its notes go on your check-later list', async () => {
    const noted = verifiedTask('{"criteria": [{"n": 1, "verdict": "met", "where": "src/a.txt:1"}], "concerns": [{"severity": "low", "what": "the retry wait is longer than the shutdown wait"}]}');
    const strict = personal(true);
    const a = createTask(strict.ctx, { project: 'demo', title: 'Make a good', agent: 'fake', description: noted, checks: [{ text: 'a.txt is good', check: 'review' }] });
    const waited = await runUntil(strict, a.id, ['PUSHED', 'REVIEW_READY']);
    expect(waited).toMatchObject({ status: 'REVIEW_READY', evidenceVerdict: 'verified_notes' });

    const env = personal(true, true);
    const t = createTask(env.ctx, { project: 'demo', title: 'Make a good', agent: 'fake', description: noted, checks: [{ text: 'a.txt is good', check: 'review' }] });
    expect((await runUntil(env, t.id, ['PUSHED', 'REVIEW_READY'])).status).toBe('PUSHED');
    const later = inbox(env.ctx).find((i) => i.kind === 'check-later' && i.task === `T${t.id}`);
    expect(later?.what).toContain('note: reviewer');
    expect(later?.what).toContain('the retry wait is longer than the shutdown wait');
  });
});
