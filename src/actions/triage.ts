// Triage (docs/triage.md): new or changed tracker items assigned to you
// (Jira, DoneDone, Basecamp to-dos), read from your brain store, sorted by
// fixed rules into delegate / yours / ask / skip, each with its reasons.
// Orca never posts to the trackers and never creates a task from an item on
// its own: delegating goes through orca chat (a draft you approve). Ticket
// text is untrusted: it is shown and summarized, it never picks commands.

import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { readPlaybook } from '../config/playbook.ts';
import { now } from '../db/database.ts';
import type { OrcaContext } from '../scheduler/context.ts';
import { loadProject } from './projects.ts';
import { trackRecord } from './track-record.ts';

export type TriageDecision = 'delegate' | 'yours' | 'ask' | 'skip';

export interface TriageItem {
  id: string;
  source: string;
  title: string;
  url: string;
  status: string;
  updated: string;
  /** brain's project name, and the orca project it maps to (null: not an orca project). */
  brainProject: string;
  project: string | null;
  decision: TriageDecision;
  reasons: string[];
  /** The ticket text, truncated: untrusted data. */
  body: string;
}

const FINISHED = /^(done|closed|fixed|merged|declined|not reproducible|not an issue|archived|resolved|won't do|cancel+ed|ready for next release)$/i;
const PAST_DEV = /^(qa|uat|code review|in review|ready for retest|testing)$/i;
const NOT_CODE = /\b(deploy(ment)?|release|sprint (planning|initiation|review)|planning|exploration|estimate|estimation|meeting|retro|invoice|uat sign.?off|design review)\b/i;
const VAGUE = /\b(as discussed|same as (last|before)|see (the )?call|per our chat|like we talked|reconsider|rethink|tbd|to be decided)\b/i;

interface BrainRow {
  id: string;
  source: string;
  project: string;
  type: string;
  title: string;
  body: string;
  status: string;
  people: string;
  updated: string;
  url: string;
}

function openBrain(path: string): DatabaseSync {
  if (!existsSync(path)) throw new Error(`no brain store at ${path} (settings: triage.brain_db)`);
  return new DatabaseSync(path, { readOnly: true });
}

/** When brain last synced (its newest sync run), for "how fresh is this". */
function brainSyncedAt(db: DatabaseSync): string | null {
  try {
    return (db.prepare('SELECT MAX(started_at) AS at FROM sync_runs').get() as { at: string | null }).at;
  } catch {
    return null;
  }
}

function orcaProjectFor(ctx: OrcaContext, brainProject: string): string | null {
  const name = ctx.settings.triage.projects[brainProject] ?? brainProject;
  try {
    return loadProject(ctx, name).cfg.name;
  } catch {
    return null;
  }
}

/** The fixed rules. */
export function classify(ctx: OrcaContext, row: Pick<BrainRow, 'title' | 'body' | 'status' | 'type'>, project: string | null): { decision: TriageDecision; reasons: string[] } {
  const text = `${row.title}\n${row.body}`;
  if (FINISHED.test(row.status.trim())) return { decision: 'skip', reasons: [`status ${row.status}`] };
  if (PAST_DEV.test(row.status.trim())) return { decision: 'skip', reasons: [`status ${row.status}: past development`] };
  if (!project) return { decision: 'yours', reasons: ['not an orca project (add it, or map it in settings triage.projects)'] };
  if (NOT_CODE.test(row.title)) return { decision: 'yours', reasons: ['deployment, planning or meeting work: not a coding task'] };
  const { cfg } = loadProject(ctx, project);
  for (const item of readPlaybook(ctx.paths, cfg.name)?.['Never delegate'] ?? []) {
    const words = item.replace(/`[^`]*`/g, ' ').toLowerCase().match(/[a-z0-9]{4,}/g) ?? [];
    if (words.length && words.every((w) => text.toLowerCase().includes(w))) return { decision: 'yours', reasons: [`your playbook says never delegate: ${item}`] };
  }
  if (VAGUE.test(text)) return { decision: 'ask', reasons: ['refers to something not in the ticket'] };
  if (row.body.trim().length < 80) return { decision: 'ask', reasons: ['too little in the ticket to write checkable criteria'] };
  const bullets = row.body.split('\n').filter((l) => /^\s*([-*•]|\d+[.)])\s+/.test(l)).length;
  if (row.body.length > 4000 || bullets > 12) return { decision: 'yours', reasons: ['big: plan it with orca chat first (it splits work into tasks)'] };
  const reasons: string[] = [];
  if (!cfg.verification.commands.length) return { decision: 'yours', reasons: [`${cfg.name} has no test command, so orca couldn't prove the work`] };
  reasons.push(`${cfg.name} has tests (${cfg.verification.mode})`);
  const record = trackRecord(ctx, cfg.name).verifiedRight;
  if (record.of >= 5 && record.right / record.of < 0.8) return { decision: 'yours', reasons: [`"verified" held up only ${record.right}/${record.of} times in ${cfg.name} so far`] };
  if (record.of >= 5) reasons.push(`"verified" held up ${record.right}/${record.of} times here`);
  reasons.push('clear and small enough for one task');
  return { decision: 'delegate', reasons };
}

const isMine = (ctx: OrcaContext, people: string, source: string): boolean => {
  const me = ctx.settings.triage.me.map((m) => m.toLowerCase());
  const names = people.split('\n').map((p) => p.trim().toLowerCase()).filter(Boolean);
  // Jira / DoneDone list the assignee first; a Basecamp to-do lists its assignees.
  return source === 'basecamp' ? names.some((n) => me.includes(n)) : me.includes(names[0] ?? '');
};

export function triage(ctx: OrcaContext, opts: { days?: number; all?: boolean } = {}): { items: TriageItem[]; brainSyncedAt: string | null; since: string } {
  if (!ctx.settings.triage.me.length) throw new Error('set your names in settings triage.me (as Jira / DoneDone / Basecamp show them), so orca knows what is assigned to you');
  const db = openBrain(ctx.settings.triage.brain_db);
  try {
    const last = (ctx.db.prepare('SELECT MAX(decided_at) AS at FROM triage_items').get() as { at: string | null }).at;
    const days = opts.days ?? ctx.settings.triage.days;
    const since = opts.days || !last ? new Date(Date.now() - days * 86_400_000).toISOString() : last;
    const rows = db
      .prepare("SELECT id, source, project, type, title, body, status, people, updated, url FROM items WHERE updated >= ? AND (source IN ('jira', 'donedone') OR (source = 'basecamp' AND type LIKE '%todo%')) ORDER BY updated DESC")
      .all(since.slice(0, 10)) as unknown as BrainRow[];
    const decided = new Map((ctx.db.prepare('SELECT item_id, item_updated FROM triage_items').all() as { item_id: string; item_updated: string }[]).map((r) => [r.item_id, r.item_updated]));
    const items = rows
      .filter((r) => isMine(ctx, r.people, r.source))
      .filter((r) => opts.all || (decided.get(r.id) ?? '') < r.updated)
      .map((r): TriageItem => {
        const project = orcaProjectFor(ctx, r.project);
        const { decision, reasons } = classify(ctx, r, project);
        return { id: r.id, source: r.source, title: r.title, url: r.url, status: r.status, updated: r.updated, brainProject: r.project, project, decision, reasons, body: r.body.slice(0, 1500) };
      });
    const order: TriageDecision[] = ['delegate', 'ask', 'yours', 'skip'];
    items.sort((a, b) => order.indexOf(a.decision) - order.indexOf(b.decision));
    return { items, brainSyncedAt: brainSyncedAt(db), since };
  } finally {
    db.close();
  }
}

/** Records your decision on an item (delegated with its task, mine, skip) so it isn't offered again until it changes. */
export function markTriaged(ctx: OrcaContext, itemId: string, decision: 'delegated' | 'mine' | 'skip', taskId?: number): void {
  let updated = now();
  try {
    const db = openBrain(ctx.settings.triage.brain_db);
    updated = (db.prepare('SELECT updated FROM items WHERE id = ?').get(itemId) as { updated?: string } | undefined)?.updated ?? updated;
    db.close();
  } catch {
    // brain unavailable: remember the decision anyway
  }
  ctx.db
    .prepare('INSERT INTO triage_items (item_id, decision, task_id, item_updated, decided_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(item_id) DO UPDATE SET decision = excluded.decision, task_id = excluded.task_id, item_updated = excluded.item_updated, decided_at = excluded.decided_at')
    .run(itemId, decision, taskId ?? null, updated, now());
}

/** The tracker item a task came from, if it was delegated through triage. */
export function ticketOfTask(ctx: OrcaContext, taskId: number): string | null {
  return (ctx.db.prepare("SELECT item_id FROM triage_items WHERE task_id = ? AND decision = 'delegated'").get(taskId) as { item_id?: string } | undefined)?.item_id ?? null;
}

/** A tracker item's text from the brain store (untrusted data, for display), or null when brain is unavailable. */
export function ticketBody(ctx: OrcaContext, itemId: string): string | null {
  try {
    const db = openBrain(ctx.settings.triage.brain_db);
    try {
      return (db.prepare('SELECT body FROM items WHERE id = ?').get(itemId) as { body?: string } | undefined)?.body ?? null;
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}
