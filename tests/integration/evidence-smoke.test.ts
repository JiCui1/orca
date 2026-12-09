// Step 4 of docs/verification.md: smoke checks the human configured. A
// criterion naming one is supported when it passes; files it writes to
// ORCA_EVIDENCE_DIR are attached; an unknown name or a failure needs you.

import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createTask } from '../../src/actions/tasks.ts';
import { taskLogDir } from '../../src/config/paths.ts';
import type { Criterion } from '../../src/verification/criteria.ts';
import { readEvidence } from '../../src/verification/evidence.ts';
import { editProject, makeEnv, runUntil, type TestEnv } from '../helpers.ts';

function task(e: TestEnv, checks: Criterion[]) {
  const description = `Do it.\n\`\`\`fake-agent\n${JSON.stringify([{ write: { 'src/a.txt': 'good\n' } }])}\n\`\`\``;
  return createTask(e.ctx, { project: 'demo', title: 'make a good', description, agent: 'fake', checks });
}

async function evidenceOf(e: TestEnv, checks: Criterion[]) {
  const t = task(e, checks);
  await runUntil(e, t.id, ['REVIEW_READY']);
  return readEvidence(taskLogDir(e.ctx.paths, t.id))!;
}

describe('smoke checks', () => {
  it('passing check: supported (counts as evidence), with its files attached', async () => {
    const e = makeEnv();
    editProject(e, (cfg) => {
      cfg.evidence.smoke = [{ name: 'page', description: 'a renders', command: 'grep good src/a.txt > "$ORCA_EVIDENCE_DIR/page.txt"', timeout_minutes: 1 }];
    });
    const ev = await evidenceOf(e, [{ text: 'the page says good', check: 'smoke', smoke: 'page' }]);
    expect(ev.criteria[0]).toMatchObject({ status: 'supported', evidence: expect.stringContaining('attached: page.txt') });
    expect(ev.smoke?.[0]).toMatchObject({ name: 'page', outcome: 'passed' });
    expect(readFileSync(ev.smoke![0]!.files[0]!, 'utf8')).toBe('good\n');
    expect(ev.verdict).toBe('verified');
  });

  it('failing check, or one removed from the config after creation: the criterion fails, needs your eyes', async () => {
    const e = makeEnv();
    editProject(e, (cfg) => {
      cfg.evidence.smoke = [
        { name: 'page', description: '', command: 'grep -q great src/a.txt', timeout_minutes: 1 },
        { name: 'gone', description: '', command: 'true', timeout_minutes: 1 },
      ];
    });
    const t = task(e, [
      { text: 'the page says great', check: 'smoke', smoke: 'page' },
      { text: 'other', check: 'smoke', smoke: 'gone' },
    ]);
    editProject(e, (cfg) => (cfg.evidence.smoke = cfg.evidence.smoke.filter((s) => s.name !== 'gone')));
    await runUntil(e, t.id, ['REVIEW_READY']);
    const ev = readEvidence(taskLogDir(e.ctx.paths, t.id))!;
    expect(ev.criteria.map((c) => c.status)).toEqual(['failed', 'failed']);
    expect(ev.criteria[1]?.evidence).toContain('no smoke check named "gone"');
    expect(ev.verdict).toBe('needs_eyes');
    expect(existsSync(ev.smoke![0]!.log!)).toBe(true);
  });

  it('a smoke check the project does not have is refused when the task is created', () => {
    const e = makeEnv();
    expect(() => task(e, [{ text: 'x', check: 'smoke', smoke: 'nope' }])).toThrow(/smoke check "nope", but demo has no smoke checks/);
  });
});
