// Autonomous intake (docs/intake.md): new tracker work assigned to you,
// picked up per project (project config intake: off | draft | auto).
//
//   triage (fixed rules)  skip / yours        -> listed, nothing else
//                         delegate / ask      -> the intake model reads the
//                                                ticket, gathers its context
//                                                from brain, reads the repo
//                                                (all read-only)
//   model says            yours               -> listed
//                         ask                 -> a question ready to send
//                         task                -> spec check, then:
//     auto and allowed    -> the task starts (ticket linked)
//     otherwise           -> a draft waiting for your OK (orca intake approve)
//
// "Allowed" = the project is in auto, "verified" held up there (at least
// intake.min_verified decided tasks, intake.min_verified_rate right), the
// spec check has no blocks, the daily cap isn't reached, and no other task
// intake started in that project is still unfinished. Orca never posts to a
// tracker; questions and replies are for you to send.

import { recordEvent } from '../db/events.ts';
import { getIntake, insertIntake, type IntakeItem, listIntake, seenIntake, setIntakeStatus, startedToday } from '../db/intake.ts';
import { getTask } from '../db/tasks.ts';
import { FINISHED } from '../domain/task-states.ts';
import type { OrcaContext } from '../scheduler/context.ts';
import type { Criterion } from '../verification/criteria.ts';
import { checkSpec } from '../verification/spec-check.ts';
import { claudeIntake, type ContextNote, type IntakeModel, intakePrompt, parseIntake, withBackground } from './intake-model.ts';
import { loadProject } from './projects.ts';
import { createTask } from './tasks.ts';
import { trackRecord } from './track-record.ts';
import { ticketBody, triage, type TriageItem } from './triage.ts';

interface Draft {
  title: string;
  description: string;
  checks: Criterion[];
  scope: string[];
  warnings: string[];
}

/** Why intake may not start a task in this project on its own (null: it may). */
export function autoStartBlocker(ctx: OrcaContext, project: string): string | null {
  const { row, cfg } = loadProject(ctx, project);
  if (cfg.intake !== 'auto') return `${cfg.name} intake is ${cfg.intake}`;
  const s = ctx.settings.intake;
  const { right, of } = trackRecord(ctx, cfg.name).verifiedRight;
  if (of < s.min_verified || right / of < s.min_verified_rate) return `"verified" held up ${right}/${of} times in ${cfg.name}; auto needs ${s.min_verified}+ at ${Math.round(s.min_verified_rate * 100)}%`;
  if (startedToday(ctx.db) >= s.max_auto_per_day) return `already started ${s.max_auto_per_day} today (intake.max_auto_per_day)`;
  const busy = listIntake(ctx.db).find((i) => i.outcome === 'started' && i.project === cfg.name && i.taskId && !FINISHED.includes(getTask(ctx.db, i.taskId).status) && getTask(ctx.db, i.taskId).projectId === row.id);
  return busy ? `T${busy.taskId} from intake is still open in ${cfg.name} (one at a time)` : null;
}

function record(ctx: OrcaContext, item: TriageItem, outcome: IntakeItem['outcome'], reasons: string[], extra: { draft?: Draft; question?: string; context?: ContextNote[]; taskId?: number } = {}): IntakeItem {
  const row = insertIntake(ctx.db, {
    itemId: item.id,
    itemUpdated: item.updated,
    source: item.source,
    title: item.title,
    url: item.url,
    project: item.project,
    outcome,
    reasons: JSON.stringify(reasons),
    draftJson: extra.draft ? JSON.stringify(extra.draft) : null,
    question: extra.question ?? null,
    contextJson: extra.context?.length ? JSON.stringify(extra.context) : null,
    taskId: extra.taskId ?? null,
  });
  recordEvent(ctx.db, `intake.${outcome}`, { taskId: extra.taskId, payload: { item: item.id, project: item.project } });
  return row;
}

const contextOf = (i: IntakeItem): ContextNote[] => (i.contextJson ? (JSON.parse(i.contextJson) as ContextNote[]) : []);

function start(ctx: OrcaContext, item: TriageItem, d: Draft, context: ContextNote[]): number {
  return createTask(ctx, { project: item.project!, title: d.title, description: withBackground(d.description, context), checks: d.checks, scope: d.scope, ticket: item.id }).id;
}

/** One pass over new items assigned to you, in projects with intake on. Returns what it recorded. */
export async function runIntake(ctx: OrcaContext, opts: { model?: IntakeModel } = {}): Promise<IntakeItem[]> {
  if (!ctx.settings.triage.me.length) return [];
  const model = opts.model ?? claudeIntake(ctx);
  const out: IntakeItem[] = [];
  for (const item of triage(ctx, { all: true, days: ctx.settings.triage.days }).items.reverse()) {
    if (!item.project || seenIntake(ctx.db, item.id, item.updated)) continue;
    const { cfg, row } = loadProject(ctx, item.project);
    if (cfg.intake === 'off') continue;
    if (item.decision === 'skip' || item.decision === 'yours') {
      out.push(record(ctx, item, item.decision, item.reasons));
      continue;
    }
    const answer = parseIntake(await model(intakePrompt(ctx, item, cfg), cfg.repository));
    if (!answer) {
      out.push(record(ctx, item, 'yours', ["orca's intake reviewer gave no usable answer; look at it yourself"]));
      continue;
    }
    const context = answer.context;
    if (answer.decision === 'yours') out.push(record(ctx, item, 'yours', [answer.why || 'not coding work'], { context }));
    else if (answer.decision === 'ask') out.push(record(ctx, item, 'ask', [answer.why], { question: answer.question, context }));
    else {
      const t = answer.task!;
      const findings = checkSpec(ctx, cfg, row.id, { title: t.title, description: withBackground(t.description, context), checks: t.checks, scope: t.scope });
      const draft: Draft = { ...t, warnings: findings.map((f) => `${f.severity}: ${f.text}`) };
      const blocked = findings.some((f) => f.severity === 'block');
      const why = blocked ? 'the spec check blocks it' : autoStartBlocker(ctx, cfg.name);
      if (!why) {
        try {
          const id = start(ctx, item, draft, context);
          out.push(record(ctx, item, 'started', [answer.why], { draft, context, taskId: id }));
          ctx.notify(`orca started T${id}`, `${item.title} (${item.source} ${item.id})`);
          continue;
        } catch (err) {
          draft.warnings.push(`couldn't start it: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      out.push(record(ctx, item, 'draft', [answer.why, ...(why ? [`waits for your OK: ${why}`] : [])], { draft, context }));
    }
  }
  const waiting = out.filter((i) => i.outcome === 'draft' || i.outcome === 'ask').length;
  if (waiting) ctx.notify('orca intake', `${waiting} new item${waiting === 1 ? '' : 's'} need${waiting === 1 ? 's' : ''} you: orca intake`);
  return out;
}

/** `orca intake approve I3`: creates the drafted task (you agreed to it). */
export function approveIntake(ctx: OrcaContext, id: number): number {
  const i = getIntake(ctx.db, id);
  if (i.outcome !== 'draft' || i.status !== 'open' || !i.draftJson || !i.project) throw new Error(`I${id} is not an open task draft`);
  const d = JSON.parse(i.draftJson) as Draft;
  const taskId = createTask(ctx, { project: i.project, title: d.title, description: withBackground(d.description, contextOf(i)), checks: d.checks, scope: d.scope, ticket: i.itemId }).id;
  setIntakeStatus(ctx.db, id, 'approved', taskId);
  return taskId;
}

/** `orca intake dismiss I3`: you handle it yourself, sent the question, or don't want it. */
export function dismissIntake(ctx: OrcaContext, id: number): void {
  getIntake(ctx.db, id);
  setIntakeStatus(ctx.db, id, 'dismissed');
}

/**
 * `orca intake start I3 [answers]`: intake wanted to ask first, but you know
 * the answers (or want the agent to use its judgment). The model writes the
 * task from the ticket plus your answers, and it starts: your word is the OK.
 * The spec check still applies (createTask refuses a blocked spec).
 */
export async function startIntake(ctx: OrcaContext, id: number, answers: string, opts: { model?: IntakeModel } = {}): Promise<number> {
  const i = getIntake(ctx.db, id);
  if (i.status !== 'open' || !i.project || (i.outcome !== 'ask' && i.outcome !== 'draft')) throw new Error(`I${id} is not an open question or draft`);
  if (i.outcome === 'draft' && !answers.trim()) return approveIntake(ctx, id);
  const { cfg } = loadProject(ctx, i.project);
  const item = { id: i.itemId, source: i.source, title: i.title, url: i.url, body: ticketBody(ctx, i.itemId) ?? '', brainProject: '' } as TriageItem;
  const said = answers.trim();
  const prompt = `${intakePrompt(ctx, item, cfg)}

=== THE DEVELOPER'S DECISION (trusted: from the person you work for) ===
${i.question ? `You were going to ask:\n${i.question}\n\n` : ''}${said ? `Their answers:\n${said}` : 'They want it done without asking: where the ticket is ambiguous, pick the most sensible reading (from the code and the ticket) and state the choice in the description.'}
=== END ===
Answer "task" now; don't ask again.`;
  const answer = parseIntake(await (opts.model ?? claudeIntake(ctx))(prompt, cfg.repository));
  if (answer?.decision !== 'task' || !answer.task) throw new Error(`couldn't write the task for I${id}: ${answer?.why || 'no usable answer from the intake model'}. Ask orca chat to plan it instead`);
  const t = answer.task;
  const withContext = withBackground(t.description, answer.context.length ? answer.context : contextOf(i));
  const description = said ? `${withContext}\n\nDecided by the developer (overrides the ticket and the background where they differ):\n${said}` : withContext;
  const taskId = createTask(ctx, { project: i.project, title: t.title, description, checks: t.checks, scope: t.scope, ticket: i.itemId }).id;
  setIntakeStatus(ctx.db, id, 'approved', taskId);
  recordEvent(ctx.db, 'intake.started_by_you', { taskId, payload: { item: i.itemId, intake: id } });
  return taskId;
}
