// Read model for `orca panel`: every task grouped by what it needs, plus
// the details shown when one is expanded. Plain data, rebuilt every second
// from the database (cheap: SQLite in WAL mode, a few small queries).

import { existsSync, readFileSync, statSync } from 'node:fs';
import { lastStatusChanges, listEvents } from '../db/events.ts';
import { listPreviews } from '../db/previews.ts';
import { getProject } from '../db/projects.ts';
import { latestRun } from '../db/runs.ts';
import { getTask, listTasks } from '../db/tasks.ts';
import { nextStepOf } from '../scheduler/dependencies.ts';
import { listAgentPauses } from '../db/agents.ts';
import type { TaskStatus } from '../domain/task-states.ts';
import { type Task, taskLabel } from '../domain/types.ts';
import { getIntake } from '../db/intake.ts';
import { inbox, type InboxItem } from '../cli/inbox.ts';
import { activityLine, taskDetail, type TaskDetail } from '../cli/views.ts';
import type { OrcaContext } from '../scheduler/context.ts';
import { lockOwner } from '../scheduler/lock.ts';
import { readTail } from '../scheduler/monitor.ts';
import { gitTry } from '../workspace/git.ts';
import { buildList } from './sections.ts';

export type Group = 'attention' | 'running' | 'waiting' | 'done' | 'canceled';
/** Which day a row is listed under: when it finished, or (needs you) last changed. */
export type Day = 'today' | 'yesterday';

export interface PanelRow {
  key: string;
  /** Task id, null for project-wide items (a paused agent). */
  taskId: number | null;
  group: Group;
  day: Day;
  label: string;
  project: string;
  title: string;
  status: TaskStatus | 'PAUSED' | 'INTAKE';
  /** One line: what it is doing, or what it needs from you. */
  line: string;
  /** Items waiting on the human for this row (approvals, review, push...). */
  items: InboxItem[];
  updatedAt: string;
  /** Set on a day or section heading (selectable: ⏎ opens / closes it). */
  heading?: Heading;
}

export interface Heading {
  level: 1 | 2;
  open: boolean;
  /** Tasks under it. */
  count: number;
  /** Shown on a closed day heading: "2 need you · 1 done". */
  summary: string;
}

export interface PanelModel {
  /** Task rows that are visible (inside open headings), in list order. */
  rows: PanelRow[];
  /** What the list shows, in order: headings and visible task rows. */
  list: PanelRow[];
  scheduler: { running: boolean; pid: number | null };
  counts: Record<Group, number>;
  /** Local sites serving a task's worktree (orca preview), shown in the header. */
  previews: { url: string; task: string }[];
  builtAt: number;
}

const RUNNING: TaskStatus[] = ['RUNNING', 'VERIFYING', 'REPAIRING'];
const WAITING: TaskStatus[] = ['READY', 'QUEUED'];
const DONE: TaskStatus[] = ['DONE', 'PUSHED', 'FAILED', 'CONTINUED'];
/** Finished: listed by the day they finished (today, and yesterday collapsed). */
const FINISHED_GROUPS: readonly Group[] = ['done', 'canceled'];
const TODAY_MAX = 6;
const DAY_MS = 86_400_000;

/** Local midnight of the day `nowMs` falls on: finished tasks show from then ("done today"). */
export function startOfDay(nowMs: number): number {
  const d = new Date(nowMs);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function groupOf(ctx: OrcaContext, t: Task, items: InboxItem[]): Group | null {
  // Canceled on purpose: its own section, even while it still holds your main checkout.
  if (t.status === 'CANCELED') return 'canceled';
  // "Check later" is a to-do for you, not a reason the task is stuck: it stays where it is.
  if (items.some((i) => i.kind !== 'check-later')) return 'attention';
  if (RUNNING.includes(t.status)) return 'running';
  if (WAITING.includes(t.status)) return 'waiting';
  if (t.status === 'REVIEW_READY' && nextStepOf(ctx, t)) return 'waiting'; // a step: the next one carries it on
  if (t.status === 'NEEDS_APPROVAL') return 'running'; // no items: the reviewer is still looking at its commands
  if (t.status === 'BLOCKED' && t.blockedReason === 'rate_limit' && listAgentPauses(ctx.db).get(t.agentType)?.resumeAt) return 'waiting'; // retried when the limit resets
  if (DONE.includes(t.status)) return 'done';
  return 'attention'; // anything else waits on the human
}

/** Inbox text where it says more than the status (which command, which checkout), else the activity line. */
function lineFor(ctx: OrcaContext, t: Task, items: InboxItem[]): string {
  const first = items[0];
  if (first && ['approve-command', 'main-checkout', 'blocked', 'pull-request', 'check-later'].includes(first.kind)) return first.what;
  return activityLine(ctx, t) ?? first?.what ?? t.status.toLowerCase();
}

/**
 * Every task worth listing, by day: TODAY (running and waiting tasks, and
 * what needs you, finished or was canceled today) and YESTERDAY (what
 * finished or was canceled yesterday, and what has needed you since before
 * today, so nothing waiting on you drops off). Older finished tasks are left
 * out: orca task list --all, or orca chat. `toggled`: heading keys the
 * human opened or closed (see sections.ts for the defaults).
 */
export function buildPanelModel(ctx: OrcaContext, nowMs = Date.now(), opts: { toggled?: ReadonlySet<string> } = {}): PanelModel {
  const byTask = new Map<string, InboxItem[]>();
  const loose: InboxItem[] = [];
  for (const i of inbox(ctx, nowMs)) {
    if (!i.task) loose.push(i);
    else byTask.set(i.task, [...(byTask.get(i.task) ?? []), i]);
  }

  const projectNames = new Map<number, string>();
  const projectName = (id: number) => {
    if (!projectNames.has(id)) projectNames.set(id, getProject(ctx.db, id).name);
    return projectNames.get(id) as string;
  };

  const all: PanelRow[] = [];
  const counts: Record<Group, number> = { attention: 0, running: 0, waiting: 0, done: 0, canceled: 0 };
  let doneToday = 0;
  const today = startOfDay(nowMs);
  const dayBefore = startOfDay(today - DAY_MS / 2);
  // A finished task is dated by when it finished, not by later cleanup.
  const changed = lastStatusChanges(ctx.db);
  const finished = (t: Task) => DONE.includes(t.status) || t.status === 'CANCELED';
  const when = (t: Task) => (finished(t) ? (changed.get(t.id) ?? t.updatedAt) : t.updatedAt);
  for (const t of listTasks(ctx.db).sort((a, b) => when(b).localeCompare(when(a)))) {
    const label = taskLabel(t.id);
    const items = byTask.get(label) ?? [];
    const group = groupOf(ctx, t, items);
    if (!group) continue;
    const at = Date.parse(when(t));
    let day: Day = at >= today ? 'today' : 'yesterday';
    if (group === 'running' || group === 'waiting') day = 'today';
    if (FINISHED_GROUPS.includes(group) && at < dayBefore) continue;
    if (group === 'done' && day === 'today' && ++doneToday > TODAY_MAX) continue;
    counts[group]++;
    all.push({
      key: label,
      taskId: t.id,
      group,
      day,
      label,
      project: projectName(t.projectId),
      title: t.title,
      status: t.status,
      line: lineFor(ctx, t, items),
      items,
      updatedAt: when(t),
    });
  }
  for (const [i, item] of loose.entries()) {
    counts.attention++;
    if (item.intake !== undefined) {
      all.push(intakeRow(ctx, item, nowMs));
      continue;
    }
    all.push({ key: `agent-${i}`, taskId: null, group: 'attention', day: 'today', label: '⏸', project: '', title: item.what, status: 'PAUSED', line: item.what, items: [item], updatedAt: new Date(nowMs).toISOString() });
  }

  const list = buildList(all, opts.toggled ?? new Set());
  const pid = lockOwner(ctx.paths.lockFile);
  const previews = listPreviews(ctx.db).map((p) => ({ url: p.url.replace(/^https?:\/\//, ''), task: taskLabel(p.taskId) }));
  return { rows: list.filter((r) => !r.heading), list, scheduler: { running: pid !== null, pid }, counts, previews, builtAt: nowMs };
}

export interface PanelDetail {
  task: TaskDetail;
  base: string | null;
  pushBranch: string | null;
  skipTests: boolean;
  /** Files changed since the task started (committed or not). */
  files: { status: string; path: string }[];
  /** What the agent is doing now, or its final message. */
  agentSays: string | null;
  /** Recent status changes, newest last. */
  timeline: { at: string; text: string }[];
  logPath: string | null;
}

function changedFiles(ws: string | null, base: string | null): { status: string; path: string }[] {
  if (!ws || !base || !existsSync(ws)) return [];
  const tracked = (gitTry(ws, ['diff', '--name-status', base]) ?? '').split('\n').filter(Boolean);
  const untracked = (gitTry(ws, ['ls-files', '--others', '--exclude-standard']) ?? '').split('\n').filter(Boolean);
  return [
    ...tracked.map((l) => {
      const [status, ...rest] = l.split('\t');
      return { status: (status ?? '?').slice(0, 1), path: rest.at(-1) ?? '' };
    }),
    ...untracked.map((path) => ({ status: '+', path })),
  ];
}

const EVENT_TEXT: Record<string, (p: Record<string, unknown>) => string | null> = {
  'task.status': (p) => `${String(p.from)} → ${String(p.to)}`,
  'agent.started': (p) => `${String(p.agent)} ${p.kind === 'resume' ? 'resumed' : 'started'}`,
  'verification.passed': () => 'tests passed',
  'verification.failed': () => 'tests failed',
  'verification.skipped': () => 'tests skipped',
  'approval.approved': (p) => `approved: ${String(p.command)}`,
  'approval.denied': (p) => `denied: ${String(p.command)}`,
  'workspace.main_checkout': () => 'working in your main checkout',
  'workspace.created': (p) => (p.mainCheckout ? null : 'worktree created'),
  'git.pushed': (p) => `pushed to ${String(p.remote)}/${String(p.branch)}`,
};

const finalTextCache = new Map<string, { size: number; text: string | null }>();

/** The agent's last words: live activity while running, else its final message (parsed once per log size). */
function agentSays(ctx: OrcaContext, t: Task): { text: string | null; log: string | null } {
  const run = latestRun(ctx.db, t.id);
  if (!run || !existsSync(run.logPath)) return { text: null, log: null };
  const runner = ctx.runnerFor(t.agentType);
  if (t.status === 'RUNNING') return { text: runner.describeActivity(readTail(run.logPath, 16_384)), log: run.logPath };
  const size = statSync(run.logPath).size;
  const hit = finalTextCache.get(run.logPath);
  if (hit?.size === size) return { text: hit.text, log: run.logPath };
  if (size > 8 * 1024 * 1024) return { text: null, log: run.logPath };
  const out = runner.parseOutput(readFileSync(run.logPath, 'utf8'), '');
  const text = out.finalText ?? out.error;
  finalTextCache.set(run.logPath, { size, text });
  return { text, log: run.logPath };
}

export function buildPanelDetail(ctx: OrcaContext, taskId: number): PanelDetail {
  const t = getTask(ctx.db, taskId);
  const detail = taskDetail(ctx, t);
  const says = agentSays(ctx, t);
  const timeline = listEvents(ctx.db, taskId)
    .flatMap((e) => {
      const text = EVENT_TEXT[e.type]?.((e.payload ?? {}) as Record<string, unknown>);
      return text ? [{ at: e.createdAt, text }] : [];
    })
    .slice(-8);
  return {
    task: detail,
    base: t.baseBranch,
    pushBranch: t.pushBranch,
    skipTests: t.skipTests === 1,
    files: changedFiles(t.workspacePath, t.baseCommit),
    // With a branch you named, the agent's ORCA_BRANCH proposal is noise.
    agentSays: t.pushBranch && says.text ? says.text.replace(/\n?ORCA_BRANCH:.*$/gm, '').trimEnd() : says.text,
    timeline,
    logPath: says.log,
  };
}

/** New tracker work from intake (docs/intake.md): the ticket, then what orca made of it and the keys. */
function intakeRow(ctx: OrcaContext, item: InboxItem, nowMs: number): PanelRow {
  const i = getIntake(ctx.db, item.intake!);
  const draft = i.draftJson ? (JSON.parse(i.draftJson) as { title?: string }) : null;
  const line = i.outcome === 'draft'
    ? `task drafted: ${draft?.title ?? i.title} · a start it · x dismiss · o ticket`
    : `ask first: ${i.question ?? ''} · s start anyway · c copy question · x dismiss (once sent) · o ticket`;
  return { key: `intake-${i.id}`, taskId: null, group: 'attention', day: 'today', label: `I${i.id}`, project: i.project ?? '', title: `${i.source} ${i.itemId}: ${i.title}`, status: 'INTAKE', line, items: [item], updatedAt: i.createdAt || new Date(nowMs).toISOString() };
}
