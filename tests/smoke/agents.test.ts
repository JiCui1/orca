// Optional real-agent smoke tests. They use your OpenCode / Claude logins
// and cost a little usage, so they only run when asked:
//
//   npm run smoke                                  # both agents
//   ORCA_SMOKE=1 ORCA_SMOKE_AGENTS=claude npx vitest run tests/smoke
//
// They auto-approve any command the agent asks for (throwaway repo).

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { approveCommand } from '../../src/actions/approvals.ts';
import { createTask } from '../../src/actions/tasks.ts';
import { listApprovals } from '../../src/db/approvals.ts';
import { listRuns } from '../../src/db/runs.ts';
import { makeEnv, runUntil } from '../helpers.ts';

const agents = (process.env.ORCA_SMOKE_AGENTS ?? 'opencode,claude').split(',') as ('opencode' | 'claude')[];

describe.skipIf(process.env.ORCA_SMOKE !== '1')('real agents', () => {
  it.each(agents)('%s completes a small task end to end', { timeout: 600_000 }, async (agent) => {
    const env = makeEnv({ settings: (s) => (s.agents.enabled = ['opencode', 'claude']) });
    const t = createTask(env.ctx, {
      project: 'demo',
      title: 'Create src/a.txt',
      description: 'Create the file src/a.txt containing exactly the word: good',
      agent,
    });
    for (let round = 0; round < 4; round++) {
      const s = await runUntil(env, t.id, ['REVIEW_READY', 'NEEDS_APPROVAL', 'BLOCKED'], 300_000);
      if (s.status !== 'NEEDS_APPROVAL') break;
      for (const a of listApprovals(env.ctx.db, { taskId: t.id, pendingOnly: true })) await approveCommand(env.ctx, a.id);
    }
    const done = await runUntil(env, t.id, ['REVIEW_READY', 'BLOCKED'], 300_000);
    expect(`${done.status} ${done.blockedReason ?? ''}`).toBe('REVIEW_READY ');
    expect(readFileSync(join(done.workspacePath!, 'src/a.txt'), 'utf8')).toContain('good');
    expect(listRuns(env.ctx.db, t.id)[0]!.sessionId).toBeTruthy();
  });
});
