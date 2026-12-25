// Outcome tracking (actions/outcome-signals.ts, actions/calibration.ts): who
// decided, the reviewer's confidence then, and what happened afterwards
// (reverted, fixed soon after, a failed check-later), so "verified" and each
// confidence range can be checked against reality.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { calibration } from '../../src/actions/calibration.ts';
import { detectSignals } from '../../src/actions/outcome-signals.ts';
import { markChecked, markDone } from '../../src/actions/review.ts';
import { createTask } from '../../src/actions/tasks.ts';
import { trackRecord } from '../../src/actions/track-record.ts';
import { listOutcomes, listSignals } from '../../src/db/outcomes.ts';
import { git } from '../../src/workspace/git.ts';
import { makeEnv, runUntil, type TestEnv } from '../helpers.ts';

const DAY = 86_400_000;
const review = (confidence: number) => `{"criteria": [{"n": 1, "verdict": "met", "where": "src/a.txt:1"}], "concerns": [], "confidence": ${confidence}}`;
const description = (confidence: number, text = 'good\n') => `Do it.\n\`\`\`fake-agent\n${JSON.stringify([{ write: { 'src/a.txt': text } }])}\n\`\`\`\n\`\`\`fake-review\n${review(confidence)}\n\`\`\`\n`;

function personal(): TestEnv {
  return makeEnv({
    settings: (s) => {
      s.projects.direct_roots = [s.workspace_root.replace(/\/workspaces$/, '')];
      s.projects.auto_finish = true;
      s.drafts.model = '';
    },
  });
}

async function finishedByOrca(env: TestEnv, confidence = 90, text = 'good\n') {
  const t = createTask(env.ctx, { project: 'demo', title: 'Make a good', agent: 'fake', description: description(confidence, text), checks: [{ text: 'a.txt is good', check: 'review' }] });
  return runUntil(env, t.id, ['PUSHED']);
}

const commitInRepo = (env: TestEnv, file: string, text: string, message: string) => {
  mkdirSync(join(env.repo, file, '..'), { recursive: true });
  writeFileSync(join(env.repo, file), text);
  git(env.repo, ['add', '-A']);
  git(env.repo, ['commit', '-qm', message]);
  git(env.repo, ['push', '-q', 'origin', 'main']);
};

describe('outcome tracking', () => {
  it("orca's own finish is recorded as orca's, with the confidence; pending a week, then held up", async () => {
    const env = personal();
    const t = await finishedByOrca(env, 88);
    expect(listOutcomes(env.ctx.db)).toMatchObject([{ taskId: t.id, decidedBy: 'orca', confidence: 88, outcome: 'accepted' }]);
    expect(calibration(env.ctx.db)).toMatchObject({ byOrca: 1, pending: 1, verdicts: [] });
    const later = calibration(env.ctx.db, undefined, Date.now() + 8 * DAY);
    expect(later.verdicts).toEqual([{ label: 'verified', of: 1, held: 1 }]);
    expect(later.confidence).toEqual([{ label: '75-89', of: 1, held: 1 }]);
  });

  it('reverted, or fixed soon after in the same files: it did not hold up, and says why', async () => {
    const env = personal();
    const t = await finishedByOrca(env, 92);
    commitInRepo(env, 'README.md', 'docs\n', 'Unrelated docs fix'); // other files: not about this task
    expect(detectSignals(env.ctx)).toBe(0);
    git(env.repo, ['revert', '--no-edit', t.commitSha!]);
    git(env.repo, ['push', '-q', 'origin', 'main']);
    expect(detectSignals(env.ctx)).toBe(1);
    commitInRepo(env, 'src/a.txt', 'good!\n', 'Fix a.txt edge case');
    expect(detectSignals(env.ctx)).toBe(1);
    expect(detectSignals(env.ctx)).toBe(0); // once
    expect(listSignals(env.ctx.db).map((s) => s.kind).sort()).toEqual(['fixed_soon', 'reverted']);
    const c = calibration(env.ctx.db);
    expect(c.verdicts).toEqual([{ label: 'verified', of: 1, held: 0 }]);
    expect(c.confidence).toEqual([{ label: '90+', of: 1, held: 0 }]);
    expect(c.misses[0]!.why.join(' | ')).toMatch(/reverted: \w+ Revert "Make a good" \| fixed soon after: \w+ Fix a.txt edge case/);
  });

  it('a failed check-later counts against it; your own unchanged accept holds up right away', async () => {
    const env = makeEnv();
    const t = createTask(env.ctx, { project: 'demo', title: 'Make a good', agent: 'fake', description: description(70), checks: [{ text: 'a.txt is good', check: 'review' }] });
    await runUntil(env, t.id, ['REVIEW_READY']);
    markDone(env.ctx, t.id);
    expect(calibration(env.ctx.db).verdicts[0]).toMatchObject({ of: 1, held: 1 });
    markChecked(env.ctx, t.id, 'the email never arrived');
    expect(calibration(env.ctx.db).misses[0]).toMatchObject({ task: `T${t.id}`, confidence: 70, why: ['a check-later failed: the email never arrived'] });
    expect(trackRecord(env.ctx, 'demo').verifiedRight).toEqual({ right: 0, of: 1 });
  });

  it('one fix counts against one task: the latest one that touched those files', async () => {
    const env = personal();
    const first = await finishedByOrca(env, 90);
    const second = await finishedByOrca(env, 90, 'good\nbetter\n');
    commitInRepo(env, 'src/a.txt', 'good\nbest\n', 'Fix a.txt');
    detectSignals(env.ctx);
    expect(listSignals(env.ctx.db).map((s) => [s.taskId, s.kind])).toEqual([[second.id, 'fixed_soon']]);
    expect(first.id).not.toBe(second.id);
  });
});
