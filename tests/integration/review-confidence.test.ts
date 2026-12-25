// The reviewer's confidence through the scheduler: a low score sends the
// work back once with the reviewer's reason, the re-review scores afresh,
// and the card shows both. It can hold a task back, never push it forward.

import { describe, expect, it } from 'vitest';
import { createTask } from '../../src/actions/tasks.ts';
import { taskLogDir } from '../../src/config/paths.ts';
import { getTask } from '../../src/db/tasks.ts';
import { reviewerBrain } from '../../src/scheduler/review-step.ts';
import { readEvidence } from '../../src/verification/evidence.ts';
import { makeEnv, runUntil } from '../helpers.ts';

const met = { n: 1, verdict: 'met', where: 'src/a.txt:1' };
const task = (reviews: object[]) =>
  `Make it good.\n\`\`\`fake-agent\n${JSON.stringify([{ write: { 'src/a.txt': 'good\n' } }, { write: { 'src/a.txt': 'good\n', 'src/b.txt': 'drained\n' } }])}\n\`\`\`\n\`\`\`fake-review\n${JSON.stringify(reviews)}\n\`\`\`\n`;

describe('reviewer confidence', () => {
  it('low, then fixed: one round back with the reason, the card shows 85 (was 30)', async () => {
    const env = makeEnv();
    const t = createTask(env.ctx, { project: 'demo', title: 'good', agent: 'fake', checks: [{ text: 'a.txt is good', check: 'review' }], description: task([
      { criteria: [met], concerns: [], confidence: 30, confidence_why: 'queued mail is lost on restart' },
      { criteria: [met], concerns: [], confidence: 85, confidence_why: 'the queue drains on shutdown now' },
    ]) });
    const done = await runUntil(env, t.id, ['REVIEW_READY']);
    expect(done.reviewFixes).toBe(1);
    const ev = readEvidence(taskLogDir(env.ctx.paths, t.id))!;
    expect(ev.review).toMatchObject({ confidence: 85, confidenceBefore: 30, confidenceWhy: 'the queue drains on shutdown now' });
    expect(ev.card?.confidence).toMatchObject({ score: 85, before: 30 });
    expect(ev.verdict).not.toBe('needs_eyes');
  });

  it('still low after the round: needs your eyes, with the reviewer\'s reason', async () => {
    const env = makeEnv();
    const t = createTask(env.ctx, { project: 'demo', title: 'good', agent: 'fake', checks: [{ text: 'a.txt is good', check: 'review' }], description: task([{ criteria: [met], concerns: [], confidence: 30, confidence_why: 'solves a different problem than the ticket' }]) });
    await runUntil(env, t.id, ['REVIEW_READY']);
    expect(getTask(env.ctx.db, t.id).evidenceVerdict).toBe('needs_eyes');
    expect(readEvidence(taskLogDir(env.ctx.paths, t.id))!.reasons.join(' ')).toContain('30/100 confident it resolves the issue: solves a different problem than the ticket');
  });

  it("brain for the reviewer: read lookups only; nothing when brain's tools can't be listed", async () => {
    const env = makeEnv();
    env.ctx.settings.coordinator.brain_mcp = { command: 'uv', args: ['run', 'brain-mcp'] };
    env.ctx.brainTools = async () => ['search', 'get', 'related', 'recent', 'projects', 'discover', 'add_project', 'set_sync', 'remove_project'];
    expect(await reviewerBrain(env.ctx, 'opencode')).toEqual({ command: 'uv', args: ['run', 'brain-mcp'], off: ['discover', 'add_project', 'set_sync', 'remove_project'] });
    expect(await reviewerBrain(env.ctx, 'claude')).toMatchObject({ off: [] });
    env.ctx.brainTools = async () => null;
    expect(await reviewerBrain(env.ctx, 'opencode')).toBeNull();
    env.ctx.settings.coordinator.brain_mcp = null;
    expect(await reviewerBrain(env.ctx, 'claude')).toBeNull();
  });
});
