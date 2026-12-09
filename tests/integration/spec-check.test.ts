// The spec check before tasks start: fixed rules on criteria, scope, size,
// named files and overlap with unfinished tasks. Blocks refuse creation,
// warnings are returned (and recorded) for the human.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it } from 'vitest';
import { trackRecord } from '../../src/actions/track-record.ts';
import { cancelTask, createTask } from '../../src/actions/tasks.ts';
import { listEvents } from '../../src/db/events.ts';
import { getProjectByName } from '../../src/db/projects.ts';
import { listTasks } from '../../src/db/tasks.ts';
import { buildMcpServer } from '../../src/mcp/server.ts';
import type { Criterion } from '../../src/verification/criteria.ts';
import { checkSpec } from '../../src/verification/spec-check.ts';
import { loadProjectConfig } from '../../src/config/project-config.ts';
import { editProject, fakeTask, makeEnv, runUntil, sh, type TestEnv } from '../helpers.ts';

function spec(e: TestEnv, input: { title?: string; description?: string; checks?: Criterion[]; criteriaText?: string; scope?: string[] }) {
  const row = getProjectByName(e.ctx.db, 'demo')!;
  return checkSpec(e.ctx, loadProjectConfig(row.configPath), row.id, { title: 't', ...input }).map((f) => `${f.severity}: ${f.text}`);
}

const TEST: Criterion = { text: 'a is good', check: 'test', test: 'tests/a_test.sh' };

describe('spec check', () => {
  it('criteria: none, plain text, only manual, too many', () => {
    const e = makeEnv();
    expect(spec(e, {})).toEqual([expect.stringContaining('warn: no acceptance criteria')]);
    expect(spec(e, { criteriaText: 'works' })[0]).toContain('plain text');
    expect(spec(e, { checks: [{ text: 'looks right', check: 'manual' }] })[0]).toContain('every criterion is manual');
    const many = Array.from({ length: 9 }, (_, i) => ({ text: `thing ${i}`, check: 'review' as const }));
    expect(spec(e, { checks: many }).join('\n')).toContain('consider splitting');
    expect(spec(e, { checks: [{ text: 'clean', check: 'review' }] })).toEqual([]);
  });

  it('test checks need a test command and a plausible folder', () => {
    const e = makeEnv();
    expect(spec(e, { checks: [{ ...TEST, test: 'spec/models/a_spec.rb' }] }).join('\n')).toContain("folder spec/models/ doesn't exist");
    editProject(e, (cfg) => (cfg.verification.commands = []));
    expect(spec(e, { checks: [TEST] }).join('\n')).toContain('no test command');
  });

  it('scope: matching nothing, or most of the repository', () => {
    const e = makeEnv();
    expect(spec(e, { checks: [TEST], scope: ['app/Billing/**'] }).join('\n')).toContain('matches no files');
    mkdirSync(join(e.repo, 'src'));
    for (let i = 0; i < 20; i++) writeFileSync(join(e.repo, 'src', `f${i}.ts`), 'x\n');
    sh(e.repo, 'git', ['add', '.']);
    sh(e.repo, 'git', ['commit', '-qm', 'files']);
    expect(spec(e, { checks: [TEST], scope: ['src/**'] }).join('\n')).toContain('covers 91% of the repository');
  });

  it('files the text names that do not exist', () => {
    const e = makeEnv();
    expect(spec(e, { checks: [TEST], description: 'Fix the bug in app/Http/QuoteController.php and keep check.sh as is.' }).join('\n')).toContain('mentioned but not in demo: app/Http/QuoteController.php');
  });

  it('overlap with an unfinished task in the same scope', async () => {
    const e = makeEnv();
    const t = fakeTask(e, [{ write: { 'src/a.txt': 'good\n' } }]);
    await runUntil(e, t.id, ['REVIEW_READY']);
    expect(spec(e, { checks: [TEST], scope: ['src/**', 'tests/**'] }).join('\n')).toContain(`T${t.id} (REVIEW_READY) already changes src/a.txt`);
  });

  it('warnings come back with the created task and are recorded; orca_check_plan creates nothing', async () => {
    const e = makeEnv();
    const t = createTask(e.ctx, { project: 'demo', title: 'no criteria', agent: 'fake' });
    expect(t.specWarnings[0]).toContain('no acceptance criteria');
    expect(listEvents(e.ctx.db, t.id).find((x) => x.type === 'spec.warnings')).toBeTruthy();

    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    await buildMcpServer(e.ctx).connect(serverT);
    const client = new Client({ name: 'test', version: '0' });
    await client.connect(clientT);
    const before = listTasks(e.ctx.db).length;
    const res = (await client.callTool({ name: 'orca_check_plan', arguments: { tasks: [{ key: 'a', project: 'demo', title: 'thing', description: 'x', checks: [{ text: 'renders', check: 'smoke', smoke: 'nope' }] }] } })) as { content: { text: string }[] };
    expect(JSON.parse(res.content[0]!.text)).toEqual([{ key: 'a', findings: [expect.objectContaining({ severity: 'block' })], branch: 'feature/thing', branchHow: "named in the repo's convention" }]);
    expect(listTasks(e.ctx.db).length).toBe(before);
  });

  it('cancel reasons feed the track record', async () => {
    const e = makeEnv();
    for (const r of ['u', 'too big', 'unclear', 'we changed our mind']) {
      const t = createTask(e.ctx, { project: 'demo', title: 'x', agent: 'fake', checks: [TEST] });
      await cancelTask(e.ctx, t.id, { reason: r });
    }
    const rec = trackRecord(e.ctx, 'demo');
    expect(rec.cancelReasons).toEqual([{ reason: 'unclear', count: 2 }, { reason: 'too_big', count: 1 }, { reason: 'other', count: 1 }]);
    expect(rec.suggestions.some((s) => s.text.includes('3 tasks were canceled as unclear or too big'))).toBe(true);
  });
});
