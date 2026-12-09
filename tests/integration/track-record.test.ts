// Step 5 of docs/verification.md: every verdict is compared with what the
// human did; suggestions for more freedom need a record behind them and are
// never applied by orca.

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { commitTask, markDone } from '../../src/actions/review.ts';
import { createTask, rejectTask } from '../../src/actions/tasks.ts';
import { trackRecord } from '../../src/actions/track-record.ts';
import { listOutcomes } from '../../src/db/outcomes.ts';
import { loadProjectConfig } from '../../src/config/project-config.ts';
import { getProjectByName } from '../../src/db/projects.ts';
import { makeEnv, runUntil, type TestEnv } from '../helpers.ts';

const REVIEW_MET = JSON.stringify({ criteria: [{ n: 1, verdict: 'met', where: 'src/a.txt:1' }], concerns: [] });

function verifiedTask(e: TestEnv) {
  const description = `Do it.\n\`\`\`fake-agent\n${JSON.stringify([{ write: { 'src/a.txt': 'good\n' } }, { write: { 'src/a.txt': 'good again\n' } }])}\n\`\`\`\n\`\`\`fake-review\n${REVIEW_MET}\n\`\`\`\n`;
  return createTask(e.ctx, { project: 'demo', title: 'make a good', description, agent: 'fake', checks: [{ text: 'a is good', check: 'review' }] });
}

describe('track record', () => {
  it('records accepted as is, edited and rejected, per verdict', async () => {
    const e = makeEnv();
    const a = verifiedTask(e);
    await runUntil(e, a.id, ['REVIEW_READY']);
    markDone(e.ctx, a.id); // accepted as is

    const b = verifiedTask(e);
    const bDone = await runUntil(e, b.id, ['REVIEW_READY']);
    writeFileSync(join(bDone.workspacePath!, 'src/a.txt'), 'good, fixed by me\n');
    commitTask(e.ctx, b.id, 'fix', { force: true }); // accepted after your edit

    const c = verifiedTask(e);
    await runUntil(e, c.id, ['REVIEW_READY']);
    rejectTask(e.ctx, c.id, 'not what I meant'); // rejected

    expect(listOutcomes(e.ctx.db).map((o) => [o.taskId, o.verdict, o.outcome, o.edited])).toEqual([
      [a.id, 'verified', 'accepted', 0],
      [b.id, 'verified', 'accepted', 1],
      [c.id, 'verified', 'rejected', 0],
    ]);
    const r = trackRecord(e.ctx, 'demo');
    expect(r.verdicts).toEqual([{ verdict: 'verified', decisions: 3, asIs: 1, edited: 1, rejected: 1, canceled: 0 }]);
    expect(r.verifiedRight).toEqual({ right: 1, of: 3 });
    expect(r.suggestions[0]?.text).toContain('needs at least 10');
  });

  it('suggests allowing a command only after 5 approvals and no denials, and never changes the policy itself', async () => {
    const e = makeEnv();
    const row = getProjectByName(e.ctx.db, 'demo')!;
    const t = verifiedTask(e);
    await runUntil(e, t.id, ['REVIEW_READY']);
    const run = e.ctx.db.prepare('SELECT id FROM runs WHERE task_id = ?').get(t.id) as { id: number };
    const add = (status: string) => e.ctx.db.prepare("INSERT INTO approvals (task_id, run_id, tool, command, status, created_at) VALUES (?, ?, 'bash', 'npm run lint -- --fix', ?, datetime('now'))").run(t.id, run.id, status);
    for (let i = 0; i < 4; i++) add('approved');
    expect(trackRecord(e.ctx, 'demo').suggestions.some((s) => s.kind === 'freedom')).toBe(false);
    add('approved');
    expect(trackRecord(e.ctx, 'demo').suggestions.find((s) => s.kind === 'freedom')?.text).toContain('`npm run lint, npm run lint *` 5 times');
    expect(loadProjectConfig(row.configPath).policy.allow).not.toContain('npm run lint');
    add('denied');
    expect(trackRecord(e.ctx, 'demo').suggestions.some((s) => s.kind === 'freedom')).toBe(false);
  });
});
