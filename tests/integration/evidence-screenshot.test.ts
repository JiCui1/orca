// Screenshot checks (docs/verification.md, "Screenshots"): orca opens a page
// on the local site, runs the steps, attaches the screenshot and checks the
// text. The browser is faked here (OrcaContext.capture): it "renders" the
// task's src/terms.txt, so the check sees what the agent wrote.

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { confirmTests } from '../../src/actions/projects.ts';
import { createTask } from '../../src/actions/tasks.ts';
import { taskLogDir } from '../../src/config/paths.ts';
import type { Criterion } from '../../src/verification/criteria.ts';
import { normalizeCriteria } from '../../src/verification/criteria.ts';
import { readEvidence } from '../../src/verification/evidence.ts';
import type { CaptureRequest } from '../../src/verification/screenshot.ts';
import { textChecks } from '../../src/verification/screenshot.ts';
import { editProject, makeEnv, runUntil, type TestEnv } from '../helpers.ts';

const HOURS: Criterion = { text: 'the terms modal says 8:30am to 5:00pm', check: 'screenshot', page: '/quote', steps: [{ fill: '#postal', value: 'H2X 1Y4' }, { click: '#continue' }, { wait: '#termsModal' }], expect: ['8:30am to 5:00pm'], absent: ['4:30pm'] };

function env(): TestEnv & { asked: CaptureRequest[] } {
  const e = makeEnv({ mainCheckout: true });
  editProject(e, (cfg) => {
    cfg.verification.commands = [];
    cfg.evidence.screenshots = { enabled: true, url: 'https://demo.test', timeout_seconds: 30 };
  });
  confirmTests(e.ctx, 'demo');
  const asked: CaptureRequest[] = [];
  e.ctx.capture = async (req) => {
    asked.push(req);
    writeFileSync(req.out, 'png');
    return { text: readFileSync(join(e.repo, 'src/terms.txt'), 'utf8'), saved: true };
  };
  return { ...e, asked };
}

function task(e: TestEnv, text: string, checks: Criterion[] = [HOURS]) {
  const description = `Fix the hours.\n\`\`\`fake-agent\n${JSON.stringify([{ write: { 'src/terms.txt': text } }])}\n\`\`\``;
  return createTask(e.ctx, { project: 'demo', title: 'terms hours', description, agent: 'fake', checks });
}

describe('screenshot checks', () => {
  it('the text shows and the old text is gone: supported, screenshot attached, steps passed through', async () => {
    const e = env();
    const t = task(e, 'Monday to Friday, 8:30am to 5:00pm EST\n');
    await runUntil(e, t.id, ['REVIEW_READY']);
    const ev = readEvidence(taskLogDir(e.ctx.paths, t.id))!;
    expect(e.asked[0]).toMatchObject({ url: 'https://demo.test/quote', steps: HOURS.steps });
    expect(ev.criteria[0]).toMatchObject({ status: 'supported', evidence: expect.stringContaining('the expected text shows and the old text is gone') });
    expect(ev.screenshots?.[0]).toMatchObject({ criterion: 1, page: '/quote', outcome: 'passed', file: expect.stringMatching(/screenshots\/criterion-1\.png$/) });
    expect(readFileSync(ev.screenshots![0]!.file!, 'utf8')).toBe('png');
    expect(ev.card?.checked.join('\n')).toContain('screenshot /quote: text checks passed');
  });

  it('the old text is still there: the criterion fails', async () => {
    const e = env();
    const t = task(e, 'Monday to Friday, 8:30am to 5:00pm EST (was 4:30pm)\n');
    await runUntil(e, t.id, ['REVIEW_READY', 'REPAIRING', 'BLOCKED', 'FAILED']);
    const ev = readEvidence(taskLogDir(e.ctx.paths, t.id))!;
    expect(ev.criteria[0]).toMatchObject({ status: 'failed', evidence: expect.stringContaining('"4:30pm" still on the page') });
  });

  it("a step that can't run: unchecked (yours to look at), with where it stopped", async () => {
    const e = env();
    e.ctx.capture = async (req) => (writeFileSync(req.out, 'png'), { text: '', saved: true, error: 'step 2 (click #continue): timeout' });
    const t = task(e, 'x\n');
    await runUntil(e, t.id, ['REVIEW_READY']);
    expect(readEvidence(taskLogDir(e.ctx.paths, t.id))!.criteria[0]).toMatchObject({ status: 'unchecked', evidence: expect.stringContaining('stopped: step 2 (click #continue): timeout') });
  });

  it('screenshots off: the spec check refuses the criterion', () => {
    const e = makeEnv();
    expect(() => task(e, 'x\n')).toThrow(/screenshots off/);
  });

  it('criteria: a page path and plain steps only; text checks ignore case and spacing', () => {
    expect(() => normalizeCriteria([{ ...HOURS, page: 'https://evil.example/' }])).toThrow(/page must be a path/);
    expect(() => normalizeCriteria([{ ...HOURS, steps: [{ click: 'js=document.cookie' }] }])).toThrow(/step 1/);
    expect(normalizeCriteria([HOURS])[0]).toEqual(HOURS);
    expect(textChecks('Monday to Friday,\n 8:30AM to 5:00PM', ['8:30am to 5:00pm'], ['4:30pm'])).toEqual({ missing: [], present: [] });
  });
});
