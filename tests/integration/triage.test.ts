// Triage (docs/triage.md): items assigned to you, from a brain store, sorted
// by fixed rules; nothing created on its own; decided items aren't offered
// again until they change.

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { createTask } from '../../src/actions/tasks.ts';
import { markTriaged, ticketOfTask, triage } from '../../src/actions/triage.ts';
import { playbookPath } from '../../src/config/playbook.ts';
import { listTasks } from '../../src/db/tasks.ts';
import { makeEnv, type TestEnv } from '../helpers.ts';

const CLEAR = 'The postal code field rejects valid Canadian codes with a space, e.g. "K1A 0B1". Accept both "K1A0B1" and "K1A 0B1" and normalize to upper case without the space before saving.';
const today = new Date().toISOString().slice(0, 10);

function brain(e: TestEnv, rows: [id: string, source: string, project: string, type: string, title: string, body: string, status: string, people: string, updated?: string][]) {
  const path = join(e.root, 'brain.db');
  const db = new DatabaseSync(path);
  db.exec('CREATE TABLE items (id TEXT PRIMARY KEY, source TEXT, project TEXT, type TEXT, title TEXT, body TEXT, status TEXT, people TEXT, created TEXT, updated TEXT, url TEXT, is_stub INTEGER DEFAULT 0); CREATE TABLE sync_runs (started_at TEXT)');
  db.prepare('INSERT INTO sync_runs VALUES (?)').run(`${today}T08:00:00`);
  const ins = db.prepare('INSERT OR REPLACE INTO items (id, source, project, type, title, body, status, people, created, updated, url) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  for (const [id, source, project, type, title, body, status, people, updated] of rows) ins.run(id, source, project, type, title, body, status, people, today, updated ?? today, `https://tracker/${id}`);
  db.close();
  e.ctx.settings.triage = { brain_db: path, me: ['Me Dev'], projects: { 'demo-brain': 'demo' }, days: 7 };
  return path;
}

const ROWS: Parameters<typeof brain>[1] = [
  ['J-1', 'jira', 'demo-brain', 'Bug', 'Postal code validation rejects K1A 0B1', CLEAR, 'To Do', 'Me Dev\nBoss'],
  ['J-2', 'jira', 'demo-brain', 'Bug', 'Old bug', CLEAR, 'Done', 'Me Dev\nBoss'],
  ['J-3', 'jira', 'demo-brain', 'Bug', 'In QA', CLEAR, 'QA', 'Me Dev\nBoss'],
  ['J-4', 'jira', 'demo-brain', 'Bug', 'Someone else', CLEAR, 'To Do', 'Other Dev\nMe Dev'],
  ['J-5', 'jira', 'demo-brain', 'Task', 'Sprint 12 deployment', CLEAR, 'To Do', 'Me Dev\nBoss'],
  ['J-6', 'jira', 'demo-brain', 'Task', 'Fix the form', `As discussed, do the same thing. ${CLEAR}`, 'To Do', 'Me Dev\nBoss'],
  ['J-7', 'jira', 'demo-brain', 'Task', 'Fix it', 'broken', 'To Do', 'Me Dev\nBoss'],
  ['J-8', 'jira', 'elsewhere', 'Task', 'Unknown project', CLEAR, 'To Do', 'Me Dev\nBoss'],
  ['D-1', 'donedone', 'demo-brain', 'issue', 'PEI rates wrong for 2027', `Update the PEI rates table. ${CLEAR}`, 'Open', 'Me Dev\nBoss'],
  ['B-1', 'basecamp', 'demo-brain', 'todo', 'Footer link points to the old privacy page', CLEAR, 'active', 'Boss\nMe Dev'],
  ['B-2', 'basecamp', 'demo-brain', 'message', '[Internal] Sprint notes', CLEAR, 'active', 'Me Dev'],
];

describe('triage', () => {
  it('sorts items assigned to you by fixed rules, with reasons', () => {
    const e = makeEnv();
    brain(e, ROWS);
    writeFileSync(playbookPath(e.ctx.paths, 'demo'), '## Never delegate\n- PEI rates\n');
    const { items, brainSyncedAt } = triage(e.ctx);
    const got = Object.fromEntries(items.map((i) => [i.id, i.decision]));
    expect(got).toEqual({ 'J-1': 'delegate', 'B-1': 'delegate', 'J-6': 'ask', 'J-7': 'ask', 'J-5': 'yours', 'J-8': 'yours', 'D-1': 'yours', 'J-2': 'skip', 'J-3': 'skip' });
    expect(items[0]?.decision).toBe('delegate'); // delegate first
    expect(items.find((i) => i.id === 'D-1')?.reasons[0]).toContain('playbook says never delegate: PEI rates');
    expect(items.find((i) => i.id === 'J-8')?.reasons[0]).toContain('not an orca project');
    expect(items.find((i) => i.id === 'J-1')).toMatchObject({ project: 'demo', url: 'https://tracker/J-1' });
    expect(brainSyncedAt).toContain(today);
    expect(listTasks(e.ctx.db)).toEqual([]); // nothing created on its own
  });

  it('decided items are not offered again until they change; a delegated task keeps its ticket', () => {
    const e = makeEnv();
    const path = brain(e, ROWS);
    const t = createTask(e.ctx, { project: 'demo', title: 'Accept postal codes with a space', agent: 'fake', ticket: 'J-1', checks: [{ text: 'K1A 0B1 accepted', check: 'review' }] });
    markTriaged(e.ctx, 'J-5', 'mine');
    const ids = triage(e.ctx, { days: 7 }).items.map((i) => i.id);
    expect(ids).not.toContain('J-1');
    expect(ids).not.toContain('J-5');
    expect(ticketOfTask(e.ctx, t.id)).toBe('J-1');
    expect(triage(e.ctx, { days: 7, all: true }).items.map((i) => i.id)).toContain('J-5');

    const db = new DatabaseSync(path);
    db.prepare("UPDATE items SET updated = ? WHERE id = 'J-5'").run(`${today}T23:59:59`);
    db.close();
    expect(triage(e.ctx, { days: 7 }).items.map((i) => i.id)).toContain('J-5'); // changed since you decided
  });

  it('needs your names, and a brain store', () => {
    const e = makeEnv();
    expect(() => triage(e.ctx)).toThrow(/triage\.me/);
    e.ctx.settings.triage.me = ['Me Dev'];
    e.ctx.settings.triage.brain_db = join(e.root, 'missing.db');
    expect(() => triage(e.ctx)).toThrow(/no brain store/);
  });
});
