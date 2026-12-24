// Autonomous intake (actions/intake.ts): new items assigned to you become
// started tasks, drafts waiting for your OK, questions to send, or "yours",
// per project mode and track record. Fake brain store, fake intake model.

import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { approveIntake, autoStartBlocker, runIntake, startIntake } from '../../src/actions/intake.ts';
import type { IntakeModel } from '../../src/actions/intake-model.ts';
import { inbox } from '../../src/cli/inbox.ts';
import { getTask } from '../../src/db/tasks.ts';
import { getIntake } from '../../src/db/intake.ts';
import { buildPanelModel } from '../../src/panel/model.ts';
import { actionsFor } from '../../src/panel/actions.ts';
import { buildIntakeDetail, intakeDetailLines } from '../../src/panel/intake-detail.ts';
import { Box, renderToString } from 'ink';
import { createElement as h } from 'react';
import { editProject, makeEnv, type TestEnv } from '../helpers.ts';

const CLEAR = 'When the postal code has a space like K1A 0B1 the quote form shows "invalid postal code". It should accept it, with or without the space, any case.';

function brain(e: TestEnv, rows: [id: string, title: string, body: string][]) {
  const path = join(e.root, 'brain.db');
  const db = new DatabaseSync(path);
  db.exec('CREATE TABLE IF NOT EXISTS items (id TEXT PRIMARY KEY, source TEXT, project TEXT, type TEXT, title TEXT, body TEXT, status TEXT, people TEXT, created TEXT, updated TEXT, url TEXT, is_stub INTEGER DEFAULT 0); CREATE TABLE IF NOT EXISTS sync_runs (started_at TEXT)');
  const now = new Date().toISOString();
  for (const [id, title, body] of rows) db.prepare("INSERT OR REPLACE INTO items VALUES (?, 'jira', 'demo-brain', 'Bug', ?, ?, 'To Do', 'Me Dev', ?, ?, ?, 0)").run(id, title, body, now, now, `https://jira/${id}`);
  db.close();
  e.ctx.settings.triage = { brain_db: path, me: ['Me Dev'], projects: { 'demo-brain': 'demo' }, days: 7 };
}

const answer = (json: object): IntakeModel => async () => `Looked at the code.\n\`\`\`json\n${JSON.stringify(json)}\n\`\`\``;
const TASK = { decision: 'task', why: 'clear repro', task: { title: 'J-1 Accept postal codes with a space', description: 'Make src/a.txt say good so the postal code check accepts spaces.', checks: [{ text: 'a.txt is good', check: 'review' }], scope: ['src/**'] } };

describe('autonomous intake', () => {
  it('off by default: nothing happens', async () => {
    const e = makeEnv();
    brain(e, [['J-1', 'Postal code with a space is rejected', CLEAR]]);
    expect(await runIntake(e.ctx, { model: answer(TASK) })).toEqual([]);
  });

  it('draft mode: the task waits for your OK (inbox), approve creates it with the ticket linked; once per version', async () => {
    const e = makeEnv();
    editProject(e, (cfg) => {
      cfg.intake = 'draft';
    });
    brain(e, [['J-1', 'Postal code with a space is rejected', CLEAR]]);
    const [i] = await runIntake(e.ctx, { model: answer(TASK) });
    expect(i).toMatchObject({ outcome: 'draft', status: 'open', project: 'demo' });
    expect(JSON.parse(i!.reasons)).toContain('waits for your OK: demo intake is draft');
    expect(inbox(e.ctx).find((x) => x.kind === 'intake')?.commands).toContain(`orca intake approve I${i!.id}`);
    const id = approveIntake(e.ctx, i!.id);
    expect(getTask(e.ctx.db, id).title).toBe('J-1 Accept postal codes with a space');
    expect(inbox(e.ctx).some((x) => x.kind === 'intake')).toBe(false);
    expect(await runIntake(e.ctx, { model: answer(TASK) })).toEqual([]); // same version: not again
  });

  it('ask first, but you know the answers: s / intake start writes the task with them and starts it', async () => {
    const e = makeEnv();
    editProject(e, (cfg) => {
      cfg.intake = 'draft';
    });
    brain(e, [['J-1', 'Postal code with a space is rejected', CLEAR]]);
    const [i] = await runIntake(e.ctx, { model: answer({ decision: 'ask', why: 'which form?', question: 'Which form: quote or signup?' }) });
    const row = buildPanelModel(e.ctx).list.find((r) => r.key === `intake-${i!.id}`)!;
    const start = actionsFor(e.ctx, row).find((k) => k.key === 's')!;
    expect(start.input?.prompt).toContain('Your answers');
    let prompt = '';
    const model: IntakeModel = async (p) => ((prompt = p), answer(TASK)(p, ''));
    const id = await startIntake(e.ctx, i!.id, 'the quote form only', { model });
    expect(prompt).toContain("THE DEVELOPER'S DECISION");
    expect(prompt).toContain("Wording, copy, translation or styling changes only: don't add a test that just asserts strings");
    expect(prompt).toContain('Which form: quote or signup?');
    expect(prompt).toContain(CLEAR.slice(0, 40)); // the ticket text from brain
    expect(getTask(e.ctx.db, id).description).toContain('Decided by the developer (overrides the ticket and the background where they differ):\nthe quote form only');
    expect(getIntake(e.ctx.db, i!.id)).toMatchObject({ status: 'approved', taskId: id });
    await expect(startIntake(e.ctx, i!.id, '', { model })).rejects.toThrow(/not an open question/);
  });

  it('start anyway: the model still asks, nothing starts', async () => {
    const e = makeEnv();
    editProject(e, (cfg) => {
      cfg.intake = 'draft';
    });
    brain(e, [['J-1', 'Postal code with a space is rejected', CLEAR]]);
    const asks = answer({ decision: 'ask', why: 'no idea which form', question: 'Which form?' });
    const [i] = await runIntake(e.ctx, { model: asks });
    await expect(startIntake(e.ctx, i!.id, '', { model: asks })).rejects.toThrow(/couldn't write the task for I\d+: no idea which form/);
    expect(getIntake(e.ctx.db, i!.id).status).toBe('open');
  });

  it('the ticket changes while its draft waits: the new draft replaces it (one per ticket); the panel row shows it with its keys', async () => {
    const e = makeEnv();
    editProject(e, (cfg) => {
      cfg.intake = 'draft';
    });
    brain(e, [['J-1', 'Postal code with a space is rejected', CLEAR]]);
    const [first] = await runIntake(e.ctx, { model: answer(TASK) });
    const store = new DatabaseSync(join(e.root, 'brain.db'));
    store.prepare("UPDATE items SET updated = ? WHERE id = 'J-1'").run(new Date(Date.now() + 60_000).toISOString());
    store.close();
    const [second] = await runIntake(e.ctx, { model: answer(TASK) });
    expect(second!.id).not.toBe(first!.id);
    expect(getIntake(e.ctx.db, first!.id).status).toBe('superseded');
    const open = inbox(e.ctx).filter((x) => x.kind === 'intake');
    expect(open.map((x) => x.intake)).toEqual([second!.id]);

    const row = buildPanelModel(e.ctx).list.find((r) => r.key === `intake-${second!.id}`)!;
    expect(row).toMatchObject({ label: `I${second!.id}`, project: 'demo', status: 'INTAKE' });
    expect(row.line).toBe('task drafted: J-1 Accept postal codes with a space · a start it · x dismiss · o ticket');
    // ⏎ expands it: the whole draft, why, and the ticket as written.
    const lines = intakeDetailLines(buildIntakeDetail(e.ctx, second!.id), 60);
    const shown = renderToString(h(Box, { flexDirection: 'column' }, ...lines.map((l) => h(Box, { key: l.key }, l.node))), { columns: 60 }).replace(/\s+/g, ' ');
    expect(shown).toContain('TASK DRAFTED · a starts it');
    expect(shown).toContain('Make src/a.txt say good so the postal code check accepts spaces.');
    expect(shown).toContain('1. a.txt is good');
    expect(shown).toContain('When the postal code has a space like K1A 0B1');
    const keys = actionsFor(e.ctx, row);
    expect(keys.map((k) => k.key)).toEqual(['a', 'x', 'o']);
    expect(await keys[0]!.run('')).toMatch(/^I\d+ → T\d+ queued$/);
    expect(getIntake(e.ctx.db, second!.id).status).toBe('approved');
  });

  it('auto: starts it when the track record allows and nothing blocks; one at a time per project; daily cap', async () => {
    const e = makeEnv();
    editProject(e, (cfg) => {
      cfg.intake = 'auto';
    });
    e.ctx.settings.intake.min_verified = 0;
    brain(e, [['J-1', 'Postal code with a space is rejected', CLEAR], ['J-2', 'Footer link points to the old page', CLEAR]]);
    const out = await runIntake(e.ctx, { model: answer(TASK) });
    expect(out.map((i) => i.outcome)).toEqual(['started', 'draft']); // the second waits: one at a time
    expect(getTask(e.ctx.db, out[0]!.taskId!).status).toBe('READY');
    expect(JSON.parse(out[1]!.reasons).join(' ')).toContain('still open in demo (one at a time)');

    e.ctx.settings.intake.min_verified = 10;
    expect(autoStartBlocker(e.ctx, 'demo')).toContain('auto needs 10+');
  });

  it('ask and yours from the model; an unreadable answer is yours; a spec block never starts', async () => {
    const e = makeEnv();
    editProject(e, (cfg) => {
      cfg.intake = 'auto';
    });
    e.ctx.settings.intake.min_verified = 0;
    brain(e, [['J-3', 'Fix the layout like before', CLEAR]]);
    const [ask] = await runIntake(e.ctx, { model: answer({ decision: 'ask', why: 'which page?', question: 'Which page and screen size?' }) });
    expect(ask).toMatchObject({ outcome: 'ask', question: 'Which page and screen size?' });
    expect(inbox(e.ctx).find((x) => x.kind === 'intake')?.what).toContain('ask first: Which page and screen size?');

    brain(e, [['J-4', 'Postal code with a space is rejected', CLEAR]]);
    const [bad] = await runIntake(e.ctx, { model: async () => 'no json here' });
    expect(bad).toMatchObject({ outcome: 'yours' });

    brain(e, [['J-5', 'Postal code with a space is rejected again', CLEAR]]);
    const blocked = { ...TASK, task: { ...TASK.task, checks: [{ text: 'renders', check: 'smoke', smoke: 'nope' }] } };
    const [draft] = await runIntake(e.ctx, { model: answer(blocked) });
    expect(draft).toMatchObject({ outcome: 'draft' });
    expect(JSON.parse(draft!.reasons).join(' ')).toContain('spec check blocks it');
  });
});
