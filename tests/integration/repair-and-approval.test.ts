// Verification-failure repair loop, retry limits, command approvals, and
// rate-limit / agent-switch handling.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { autoResumeAgents } from '../../src/actions/agents.ts';
import { listAgentPauses } from '../../src/db/agents.ts';
import { inbox } from '../../src/cli/inbox.ts';
import { describe, expect, it } from 'vitest';
import { approveCommand, denyCommand } from '../../src/actions/approvals.ts';
import { retryTask } from '../../src/actions/tasks.ts';
import { listApprovals } from '../../src/db/approvals.ts';
import { listRuns } from '../../src/db/runs.ts';
import { getTask } from '../../src/db/tasks.ts';
import { fakeTask, makeEnv, runUntil } from '../helpers.ts';

describe('repair loop', () => {
  it('feeds verification failures back and re-verifies', async () => {
    const env = makeEnv();
    const t = fakeTask(env, [{ write: { 'src/a.txt': 'bad\n' } }, { write: { 'src/a.txt': 'good\n' } }]);
    const done = await runUntil(env, t.id, ['REVIEW_READY']);
    expect(done.repairAttempts).toBe(1);
    const runs = listRuns(env.ctx.db, t.id);
    expect(runs.map((r) => r.kind)).toEqual(['start', 'resume']);
  });

  it('stops after max repair attempts and escalates', async () => {
    const env = makeEnv({ settings: (s) => (s.scheduler.max_repair_attempts = 1) });
    const t = fakeTask(env, [{ write: { 'src/a.txt': 'bad\n' } }, { write: { 'src/a.txt': 'still bad\n' } }]);
    const blocked = await runUntil(env, t.id, ['BLOCKED']);
    expect(blocked.blockedReason).toBe('repair_limit');
    expect(listRuns(env.ctx.db, t.id)).toHaveLength(2);
  });
});

describe('command approvals', () => {
  it('waits for the human, runs approved commands in the worktree, then resumes', async () => {
    const env = makeEnv();
    const t = fakeTask(env, [
      { deny: ['echo approved-output > approved.txt', 'curl https://example.com'] },
      { write: { 'src/a.txt': 'good\n' } },
    ]);
    const waiting = await runUntil(env, t.id, ['NEEDS_APPROVAL']);
    const [a1, a2] = listApprovals(env.ctx.db, { taskId: t.id, pendingOnly: true });
    expect(a1!.command).toBe('echo approved-output > approved.txt');

    const res = await approveCommand(env.ctx, a1!.id);
    expect(res.exitCode).toBe(0);
    expect(res.resumed).toBe(false); // a2 still pending
    expect(readFileSync(join(waiting.workspacePath!, 'approved.txt'), 'utf8')).toBe('approved-output\n');

    expect(denyCommand(env.ctx, a2!.id, 'no network')).toBe(true);
    const ready = getTask(env.ctx.db, t.id);
    expect(ready.status).toBe('READY');
    expect(ready.pendingFeedback).toContain('APPROVED and run by orca');
    expect(ready.pendingFeedback).toContain('DENIED: `curl https://example.com`');

    await runUntil(env, t.id, ['REVIEW_READY']);
    expect(listRuns(env.ctx.db, t.id).map((r) => r.kind)).toEqual(['start', 'resume']);
  });

  it('refuses to run test/database commands before tests are confirmed', async () => {
    const env = makeEnv({ confirm: false });
    const t = fakeTask(env, [{ deny: ['php artisan migrate'] }]);
    await runUntil(env, t.id, ['NEEDS_APPROVAL']);
    const [a] = listApprovals(env.ctx.db, { taskId: t.id });
    await expect(approveCommand(env.ctx, a!.id)).rejects.toThrow(/not confirmed/);
  });
});

describe('rate limits and switching agents', () => {
  it('blocks on a usage limit and lets the human switch agent with a fresh session', async () => {
    const env = makeEnv();
    const t = fakeTask(env, [{ error: 'usage limit reached', rateLimit: true }]);
    const blocked = await runUntil(env, t.id, ['BLOCKED']);
    expect(blocked.blockedReason).toBe('rate_limit');

    const retried = retryTask(env.ctx, t.id, { agent: 'opencode' });
    expect(retried.status).toBe('READY');
    expect(retried.agentType).toBe('opencode');
    expect(retried.sessionId).toBeNull();
  });

  it('resumes the agent and retries its task by itself once the limit resets', async () => {
    const env = makeEnv();
    const resetsAt = new Date(Date.now() + 60 * 60_000).toISOString();
    const t = fakeTask(env, [{ error: 'usage limit reached', rateLimit: true, resetsAt }, { write: { 'src/a.txt': 'good\n' } }]);
    await runUntil(env, t.id, ['BLOCKED']);
    const pause = listAgentPauses(env.ctx.db).get('fake')!;
    expect(Date.parse(pause.resumeAt!)).toBe(Date.parse(resetsAt) + 2 * 60_000);
    expect(inbox(env.ctx).filter((i) => i.kind === 'usage-limit' || i.kind === 'agent-paused')).toEqual([]);
    autoResumeAgents(env.ctx, Date.parse(resetsAt)); // not yet: 2 minutes after the reset
    expect(getTask(env.ctx.db, t.id).status).toBe('BLOCKED');
    autoResumeAgents(env.ctx, Date.parse(pause.resumeAt!));
    expect(listAgentPauses(env.ctx.db).has('fake')).toBe(false);
    expect((await runUntil(env, t.id, ['REVIEW_READY'])).status).toBe('REVIEW_READY');
  });

  it('without auto_resume, waits for you', async () => {
    const env = makeEnv({ settings: (s) => (s.agents.auto_resume = false) });
    const t = fakeTask(env, [{ error: 'usage limit reached', rateLimit: true, resetsAt: new Date(Date.now() + 60_000).toISOString() }]);
    await runUntil(env, t.id, ['BLOCKED']);
    expect(listAgentPauses(env.ctx.db).get('fake')!.resumeAt).toBeNull();
    expect(inbox(env.ctx).some((i) => i.kind === 'agent-paused')).toBe(true);
  });

  it('acts on a run that exited non-zero but finished (agent recovered from a transient error)', async () => {
    const env = makeEnv();
    const asks = await runUntil(env, fakeTask(env, [{ deny: ['composer update x/y'], exitCode: 1 }]).id, ['NEEDS_APPROVAL']);
    expect(listApprovals(env.ctx.db, { taskId: asks.id }).map((a) => a.command)).toEqual(['composer update x/y']);
    const done = await runUntil(env, fakeTask(env, [{ write: { 'src/a.txt': 'good\n' }, exitCode: 1 }]).id, ['REVIEW_READY']);
    expect(done.status).toBe('REVIEW_READY');
  });
});
