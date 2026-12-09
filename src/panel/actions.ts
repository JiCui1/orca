// What the human can do from `orca panel`, per selected row. The panel is a
// human UI like the CLI (it refuses to start inside agents or the
// coordinator), so it does what the CLI does, with the same rules: approve
// commands (one, or "similar" ones from now on), choose about tests, retry,
// commit with the message you type, push to the branch you confirm. Test
// runs that resolve to the development database, and approvals after the
// agent changed test environment files, stay terminal commands it only
// shows. Other test/DB commands get an explicit database warning in the
// confirmation, like the CLI's --tests-ok question.

import { approveIntake, dismissIntake, startIntake } from '../actions/intake.ts';
import { getIntake } from '../db/intake.ts';
import { taskLogDir } from '../config/paths.ts';
import { readEvidence } from '../verification/evidence.ts';
import { spawnSync } from 'node:child_process';
import { approveCommand, denyCommand, pendingCoveredBy, testCommandRisk } from '../actions/approvals.ts';
import { draft, type DraftKind } from '../actions/drafts.ts';
import { ticketOfTask } from '../actions/triage.ts';
import { commandReason, timesApproved } from '../policy/approval-hints.ts';
import { changesSinceVerification, commitTask, markDone, planPush, pushTask, suggestBranch } from '../actions/review.ts';
import { finishBlocker, finishTask } from '../actions/merge.ts';
import { runFinishAfter } from '../actions/auto-finish.ts';
import { moveToMainCheckout, planMoveToMain } from '../actions/move-to-main.ts';
import { cancelTask, rejectTask, retryTask } from '../actions/tasks.ts';
import type { Approval, Task } from '../domain/types.ts';
import { startPreview, stopPreview } from '../actions/preview.ts';
import { previewOfTask } from '../db/previews.ts';
import { herdBinary, samePath } from '../workspace/herd.ts';
import { existsSync } from 'node:fs';
import { similarPatterns } from '../policy/similar-rule.ts';
import { nodeEnv } from '../workspace/node-version.ts';
import { approveVerification, recheckTask, skipVerification, verificationPlan } from '../actions/verification.ts';
import { parseNotice } from '../scheduler/reconcile.ts';
import { listApprovals } from '../db/approvals.ts';
import { getTask } from '../db/tasks.ts';
import { FINISHED } from '../domain/task-states.ts';
import { type OrcaContext, projectForTask } from '../scheduler/context.ts';
import type { PanelRow } from './model.ts';
import { inPanes, openTerminal } from './panes.ts';

/** What an action ends with: a message, or a follow-up question (e.g. "Push to …?"). */
export type ActionResult = string | PanelAction;

export interface PanelAction {
  key: string;
  label: string;
  /** Asked before running; null = runs right away. */
  confirm: string | null;
  /** Asks for a line of text first (commit message, branch); `run` gets it. */
  input?: { prompt: string; initial: string };
  run: (text: string) => Promise<ActionResult> | ActionResult;
}

/** Copies text to the macOS clipboard. */
export function copyToClipboard(text: string): boolean {
  return spawnSync('pbcopy', { input: text }).status === 0;
}

const installed = new Map<string, boolean>();
/** Whether a macOS app exists (`open -Ra` only looks it up), cached. */
function appInstalled(app: string): boolean {
  if (!installed.has(app)) installed.set(app, process.platform === 'darwin' && spawnSync('open', ['-Ra', app]).status === 0);
  return installed.get(app) ?? false;
}

/** The first command the human would type for this row, e.g. `orca commit T3`. */
export function primaryCommand(row: PanelRow): string | null {
  return row.items[0]?.commands[0]?.split('   ')[0] ?? null;
}

export function actionsFor(ctx: OrcaContext, row: PanelRow): PanelAction[] {
  const out: PanelAction[] = [];
  const cmd = primaryCommand(row);
  // After the task's own actions: those are what you came for.
  const copy = (): void => {
    if (cmd) out.push({ key: 'c', label: 'copy cmd', confirm: null, run: () => (copyToClipboard(cmd) ? `copied: ${cmd}` : `copy failed; run: ${cmd}`) });
  };
  const intake = row.items[0]?.intake;
  if (intake !== undefined) return intakeActions(ctx, intake);
  if (row.taskId === null) return (copy(), out);
  const id = row.taskId;
  const task = getTask(ctx.db, id);

  if (task.status === 'NEEDS_APPROVAL') {
    const next = listApprovals(ctx.db, { taskId: id, pendingOnly: true })[0];
    if (next) {
      const risk = testCommandRisk(ctx, next.id);
      if (risk && !risk.overridable) {
        // The agent changed test environment files: review in the terminal first.
        out.push({ key: 'a', label: 'approve', confirm: null, run: () => `${risk.detail}. Decide in your terminal: orca approve-cmd A${next.id}` });
      } else {
        // A test/DB command gets the CLI's "run it anyway?" (--tests-ok) as a second, explicit warning.
        const times = timesApproved(ctx.db, task.projectId, next.command);
        const warn = risk ? `⚠ May touch a database (${risk.detail}). Run anyway: ` : `Run (${commandReason(next.command)}${times ? `; approved ${times}× before` : ''}): `;
        const testsOk = Boolean(risk);
        out.push({ key: 'a', label: 'approve', confirm: `${warn}${next.command}`, run: async () => approved(await approveCommand(ctx, next.id, { testsOk })) });
        const patterns = similarPatterns(next.command);
        if (patterns) {
          out.push({
            key: 'A',
            label: 'approve similar',
            confirm: `${warn}${next.command} — and from now on allow in ${row.project}: ${patterns.filter((p) => p.endsWith('*')).join(', ')}`,
            run: async () => {
              const first = approved(await approveCommand(ctx, next.id, { similar: true, testsOk }));
              const more = pendingCoveredBy(ctx, task.projectId, patterns);
              return more.length ? { key: 'A', label: 'approve similar', confirm: `${first}. Also run ${more.length} similar waiting: ${more.map((a) => `A${a.id} ${a.command}`).join('; ')}`, run: () => runAll(ctx, more, testsOk) } : first;
            },
          });
        }
      }
      out.push({ key: 'd', label: 'deny', confirm: `Deny: ${next.command}`, run: () => (denyCommand(ctx, next.id), `A${next.id} denied`) });
    }
  }

  if (task.status === 'BLOCKED' && (task.blockedReason === 'verify_manual' || task.blockedReason === 'verify_unconfirmed')) {
    out.push({
      key: 'v',
      label: 'run tests',
      confirm: verifyQuestion(ctx, id),
      run: () => {
        const plan = verificationPlan(ctx, id);
        if (plan.devDatabase) return `tests would use your dev DB "${plan.devDatabase}": decide in your terminal: orca verify T${id}`;
        approveVerification(ctx, id);
        return `T${id}: tests will run once`;
      },
    });
    out.push({ key: 's', label: 'skip tests', confirm: `Send T${id} to review WITHOUT running tests?`, run: () => (skipVerification(ctx, id, 'skipped from orca panel'), `T${id} → review (unverified)`) });
  }

  if (task.status === 'REVIEW_READY') {
    out.push({
      key: 'd',
      label: 'done',
      confirm: `Mark T${id} done without committing? Its changes stay in its worktree; you can commit later`,
      run: () => (markDone(ctx, id), `T${id} done (not committed); m commits it any time`),
    });
  }
  // Screenshot checks: see what orca saw (opens the PNGs in Preview).
  const shots = (readEvidence(taskLogDir(ctx.paths, id))?.screenshots ?? []).map((x) => x.file).filter((f): f is string => Boolean(f && existsSync(f)));
  if (shots.length) out.push({ key: 'i', label: shots.length === 1 ? 'screenshot' : `${shots.length} screenshots`, confirm: null, run: () => (spawnSync('open', shots).status === 0 ? `opened ${shots.length} screenshot${shots.length === 1 ? '' : 's'}` : 'could not open the screenshots') });
  if (task.status === 'REVIEW_READY' && parseNotice(task)?.kind === 'edited') {
    out.push({
      key: 'v',
      label: 're-check',
      confirm: `Run T${id}'s tests and evidence checks again on its code as it is now? (if tests fail, the agent gets the failures)`,
      run: () => (recheckTask(ctx, id), `T${id}: checking again`),
    });
  }
  if (task.status === 'COMMITTED') {
    out.push({
      key: 'd',
      label: 'done',
      confirm: `Mark T${id} done? For when you pushed or merged it yourself: orca won't push it`,
      run: () => (markDone(ctx, id), `T${id} done`),
    });
  }
  if (!finishBlocker(ctx, task)) {
    // Personal projects: you reviewed it and it's good; orca does the rest.
    const base = task.baseBranch ?? 'the base branch';
    out.push({
      key: 'f',
      label: 'looks good: finish',
      confirm: `T${id} looks good? orca commits it (drafted message) and ${task.onBase ? `pushes ${base}` : `merges it into ${base} and pushes`}`,
      run: async () => {
        const r = await finishTask(ctx, id);
        const after = await runFinishAfter(ctx, id, projectForTask(ctx, getTask(ctx.db, id)).cfg);
        return [...r.done, ...after].join(' · ');
      },
    });
  }
  if ((task.status === 'REVIEW_READY' || task.status === 'DONE') && !task.commitSha) {
    const note = task.verificationSkipped ? ' (tests were skipped)' : '';
    out.push({
      key: 'm',
      label: 'commit',
      confirm: null,
      input: { prompt: `Commit message for T${id}${note}`, initial: '' },
      run: (message) => {
        if (!message.trim()) return 'not committed (empty message)';
        const changed = changesSinceVerification(task);
        if (!changed.length) return committed(commitTask(ctx, id, message), id);
        return { key: 'm', label: 'commit', confirm: `Files changed after the tests passed: ${changed.join(', ')}. Commit anyway?`, run: () => committed(commitTask(ctx, id, message, { force: true }), id) };
      },
    });
  }
  if ((task.status === 'REVIEW_READY' || task.status === 'DONE') && !task.commitSha) {
    // Send it back with what should change.
    out.push({
      key: 'R',
      label: 'reject',
      confirm: `Send T${id} back to its agent with this feedback?`,
      input: { prompt: `What should change in T${id}? (sent to the agent)`, initial: '' },
      run: (feedback) => {
        if (!feedback.trim()) return 'not rejected (no feedback)';
        rejectTask(ctx, id, feedback);
        return `T${id} sent back to its agent`;
      },
    });
  }
  if (task.status === 'COMMITTED') {
    out.push({
      key: 'p',
      label: 'push',
      confirm: null,
      input: { prompt: `Push T${id} to branch`, initial: suggestBranch(ctx, id) },
      run: (branch) => {
        const plan = planPush(ctx, id, branch.trim());
        const note = plan.updatesExisting ? ' (existing branch: adds your commit on top, never overwrites)' : '';
        return {
          key: 'p',
          label: 'push',
          confirm: `Push ${plan.sha.slice(0, 10)} → ${plan.remote}/${plan.branch}${note}?`,
          run: () => {
            const r = pushTask(ctx, id, plan);
            return `pushed ${plan.remote}/${plan.branch}${r.mainCheckout ? `; ${r.mainCheckout}` : ''}`;
          },
        };
      },
    });
  }
  copy();
  const move = movable(ctx, id);
  if (move && 'error' in move) {
    const why = move.error;
    out.push({ key: 'o', label: 'to main checkout', confirm: null, run: () => why });
  } else if (move) {
    out.push({
      key: 'o',
      label: 'to main checkout',
      confirm: `Move T${id} into your main checkout ${move.repo}? It switches ${move.home} → ${move.branch} with the task's changes; back to ${move.home} when you push`,
      run: () => {
        const r = moveToMainCheckout(ctx, id);
        return `T${id} now in ${r.repo} on ${r.branch}`;
      },
    });
  }
  const preview = previewAction(ctx, task);
  if (preview) out.push(preview);
  const app = ctx.settings.panel.diff_app;
  if (app && task.workspacePath && appInstalled(app)) {
    // The worktree's uncommitted changes are the task's changes (until you commit).
    const ws = task.workspacePath;
    out.push({ key: 'G', label: app, confirm: null, run: () => (spawnSync('open', ['-a', app, ws]).status === 0 ? `opened ${ws} in ${app}` : `could not open ${app}`) });
  }
  if (inPanes()) {
    // The task's worktree, or the project folder once that is gone.
    const { cfg } = projectForTask(ctx, task);
    const ws = task.workspacePath ?? cfg.repository;
    out.push({ key: 't', label: 'terminal', confirm: null, run: () => terminalMessage(openTerminal(ctx.paths, ws, nodeEnv(cfg)), ws) });
  }

  if (['BLOCKED', 'FAILED', 'CANCELED'].includes(task.status)) {
    out.push({ key: 'r', label: 'retry', confirm: `Retry T${id}?`, run: () => (retryTask(ctx, id), `T${id} retried`) });
  }
  if (!FINISHED.includes(task.status) && task.status !== 'COMMITTED') {
    out.push({
      key: 'x',
      label: 'cancel',
      confirm: null,
      input: { prompt: `Why cancel T${id}? u unclear · w wrong approach · n not needed · b too big · or type (empty: skip)`, initial: '' },
      run: (reason) => ({ key: 'x', label: 'cancel', confirm: `Cancel T${id}? (its work is kept)`, run: async () => (await cancelTask(ctx, id, { reason }), `T${id} canceled`) }),
    });
  }
  // Your part, drafted (docs/drafts.md): copied to the clipboard; orca never posts.
  if (task.commitSha && ['COMMITTED', 'PUSHED', 'DONE'].includes(task.status)) {
    const copy = (kind: DraftKind, what: string) => async () => {
      const d = await draft(ctx, id, kind);
      return copyToClipboard(d.text) ? `${what} copied (${d.by === 'model' ? 'drafted' : 'template'}; orca draft T${id} ${kind} --regen to redo)` : `copy failed: orca draft T${id} ${kind}`;
    };
    out.push({ key: 'P', label: 'copy PR text', confirm: null, run: copy('pr', 'PR description') });
    if (ticketOfTask(ctx, id)) out.push({ key: 'Y', label: 'copy ticket reply', confirm: null, run: copy('reply', 'ticket reply') });
  }
  return out;
}

/** b: serve the project's local site from this task's worktree, or (when it does) switch back. */
function previewAction(ctx: OrcaContext, task: Task): PanelAction | null {
  const id = task.id;
  const shown = previewOfTask(ctx.db, id);
  if (shown) {
    return { key: 'b', label: 'end preview', confirm: `Serve ${shown.url} from your checkout again?`, run: () => `${stopPreview(ctx, shown.projectId).url} serves your checkout again` };
  }
  const { cfg } = projectForTask(ctx, task);
  if (!task.workspacePath || !existsSync(task.workspacePath) || samePath(task.workspacePath, cfg.repository) || !herdBinary(ctx.settings.preview.herd)) return null;
  return {
    key: 'b',
    label: 'preview',
    confirm: `Serve your local site from T${id}'s worktree? (same URL; b again switches back)`,
    run: () => {
      const r = startPreview(ctx, id);
      return [`${r.url} now shows T${id}`, ...r.notes].join('; ');
    },
  };
}

/** The move plan if T<id> can move to the main checkout now; { error } when only the checkout is busy (said when you press the key). */
function movable(ctx: OrcaContext, id: number): ReturnType<typeof planMoveToMain> | { error: string } | null {
  try {
    return planMoveToMain(ctx, id);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // Only offer the key for tasks in a worktree that are stopped; explain other refusals when pressed.
    if (/main checkout .* can't take|in use by T/.test(msg)) return { error: msg };
    return null;
  }
}

const approved = (r: Awaited<ReturnType<typeof approveCommand>>): string =>
  `A${r.approval.id} ran (exit ${r.exitCode ?? '?'})${r.resumed ? '; agent resumes' : ''}`;

const committed = (sha: string, id: number): string => `committed ${sha.slice(0, 10)}; p to push T${id}`;

async function runAll(ctx: OrcaContext, list: Approval[], testsOk: boolean): Promise<string> {
  const out: string[] = [];
  for (const a of list) {
    try {
      out.push(approved(await approveCommand(ctx, a.id, { testsOk })));
    } catch (err) {
      out.push(`A${a.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return out.join('; ');
}

function terminalMessage(r: ReturnType<typeof openTerminal>, ws: string): string {
  if (r === 'failed') return `could not open a terminal pane; cd ${ws}`;
  if (r === 'focused') return 'terminal pane is busy; focused it (cd yourself)';
  return `terminal in ${ws}`;
}

function verifyQuestion(ctx: OrcaContext, id: number): string {
  try {
    const plan = verificationPlan(ctx, id);
    if (plan.devDatabase) return `Tests resolve to your DEV database "${plan.devDatabase}". Check (it will refuse)?`;
    return `Run once: ${plan.commands.join(' && ') || '(no commands)'}`;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/** New tracker work (docs/intake.md): start the drafted task, dismiss it, copy the question, open the ticket. */
function intakeActions(ctx: OrcaContext, id: number): PanelAction[] {
  const i = getIntake(ctx.db, id);
  const out: PanelAction[] = [];
  if (i.outcome === 'draft') {
    const title = (JSON.parse(i.draftJson ?? '{}') as { title?: string }).title ?? i.title;
    out.push({ key: 'a', label: 'start it', confirm: `Start a task in ${i.project} from ${i.source} ${i.itemId}: "${title}"?`, run: () => `I${id} → T${approveIntake(ctx, id)} queued` });
  } else if (i.question) {
    const q = i.question;
    out.push({ key: 'c', label: 'copy question', confirm: null, run: () => (copyToClipboard(q) ? 'question copied: send it, then x' : `copy failed: ${q}`) });
    // You know the answers (or don't need them): orca writes the task with them and starts it.
    out.push({ key: 's', label: 'start anyway', confirm: null, input: { prompt: 'Your answers (empty: agent picks the sensible reading) ⏎ starts: ', initial: '' }, run: async (answers) => `I${id} → T${await startIntake(ctx, id, answers)} queued` });
  }
  out.push({ key: 'x', label: i.outcome === 'draft' ? 'dismiss' : 'dismiss (sent)', confirm: `Dismiss I${id} (${i.source} ${i.itemId})? orca won't draft it again unless the ticket changes`, run: () => (dismissIntake(ctx, id), `I${id} dismissed`) });
  if (/^https?:\/\//.test(i.url)) out.push({ key: 'o', label: 'open ticket', confirm: null, run: () => (spawnSync('open', [i.url]).status === 0 ? `opened ${i.url}` : `could not open ${i.url}`) });
  return out;
}
