// Automatic finish for personal projects (docs/auto-finish.md). When a task
// that works directly on the base branch comes back plain "verified", orca
// finishes it the way you would: commits it (message drafted in the style of
// the repository's recent commits), pushes the base branch (fast-forward
// only), runs the project's finish.after commands, and tells you.
//
// Only when you opted in: settings projects.auto_finish (for projects that
// work on their base branch) or the project's finish.auto. Anything less than
// plain "verified" (notes, needs your eyes, tests skipped) waits for you as
// before. Work projects (branches, PRs) are never finished automatically.

import { join } from 'node:path';
import { commandOf, commandToString, type ProjectConfig } from '../config/project-config.ts';
import type { Settings } from '../config/settings.ts';
import { taskLogDir } from '../config/paths.ts';
import { recordEvent } from '../db/events.ts';
import { getTask } from '../db/tasks.ts';
import { workspaceEnv } from '../runners/env.ts';
import { type OrcaContext, projectForTask } from '../scheduler/context.ts';
import { continuedFrom } from '../scheduler/dependencies.ts';
import { runLogged } from '../supervisor/process.ts';
import { projectEnv } from '../workspace/node-version.ts';
import { draft, type TextModel } from './drafts.ts';
import { commitTask, planPush, pushTask } from './review.ts';
import { mergeBlocker, mergeTask } from './merge.ts';
import { worksOnBase } from './task-branches.ts';

/** Whether this project finishes verified tasks by itself. */
export const finishesItself = (settings: Settings, cfg: ProjectConfig): boolean => cfg.finish.auto ?? (settings.projects.auto_finish && worksOnBase(settings, cfg));

/** Why orca won't finish T<id> by itself (null: it will). */
export function autoFinishBlocker(ctx: OrcaContext, id: number): string | null {
  const task = getTask(ctx.db, id);
  const { cfg } = projectForTask(ctx, task);
  if (!finishesItself(ctx.settings, cfg)) return 'auto finish is off for this project';
  if (!task.onBase) {
    const why = mergeBlocker(ctx, task);
    if (why) return why.includes('pull requests') ? 'it works on its own branch (PRs are yours)' : why;
  }
  if (task.status !== 'REVIEW_READY') return `it is ${task.status}`;
  if (task.verificationSkipped || task.skipTests) return 'its tests were not run';
  // With projects.auto_finish_with_notes, "verified, with notes" finishes too: the notes go on your "check later" list.
  const good = (v: string | null) => v === 'verified' || (v === 'verified_notes' && ctx.settings.projects.auto_finish_with_notes);
  const want = ctx.settings.projects.auto_finish_with_notes ? 'verified (with or without notes)' : 'plain verified';
  if (!good(task.evidenceVerdict)) return `its verdict is ${task.evidenceVerdict ?? 'missing'}, not ${want}`;
  // A feature's last step: every earlier step (its work is in this commit) must have been verified the same way.
  const weak = continuedFrom(ctx, id).find((s) => s.verificationSkipped || s.skipTests || !good(s.evidenceVerdict));
  if (weak) return `step T${weak.id} of this feature was ${weak.verificationSkipped || weak.skipTests ? 'not tested' : (weak.evidenceVerdict ?? 'without evidence')}, not ${want}`;
  return null;
}

/** Commits, pushes and runs finish.after; returns what happened (for the notification and the event log). */
export async function autoFinish(ctx: OrcaContext, id: number, opts: { model?: TextModel } = {}): Promise<{ done: string[] } | { skipped: string }> {
  const why = autoFinishBlocker(ctx, id);
  if (why) return { skipped: why };
  const task = getTask(ctx.db, id);
  const { cfg } = projectForTask(ctx, task);
  const done: string[] = [];
  if (!task.onBase) {
    // A branch of a personal project: committed, merged into the base branch (merge commit), base pushed.
    done.push(...(await mergeTask(ctx, id, { model: opts.model, by: 'orca' })).done);
  } else {
    const message = (await draft(ctx, id, 'commit', { regen: true, model: opts.model })).text;
    const sha = commitTask(ctx, id, message, { by: 'orca' }); // nobody looked: the track record keeps it apart
    done.push(`committed ${sha.slice(0, 10)} "${message}"`);
    try {
      const plan = planPush(ctx, id);
      if (plan.remoteUrl) {
        pushTask(ctx, id, plan);
        done.push(`pushed ${plan.remote}/${plan.branch}`);
      } else done.push('no remote to push to');
    } catch (err) {
      done.push(`not pushed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  done.push(...(await runFinishAfter(ctx, id, cfg)));
  recordEvent(ctx.db, 'finish.auto', { taskId: id, payload: { done } });
  ctx.notify(`orca finished T${id}`, done.join(' · '));
  return { done };
}

/** The project's finish.after commands (written by you), run in your checkout; one line per command. */
export async function runFinishAfter(ctx: OrcaContext, id: number, cfg: ProjectConfig): Promise<string[]> {
  const out: string[] = [];
  const env = workspaceEnv(projectEnv(cfg));
  for (const [i, entry] of cfg.finish.after.entries()) {
    const c = commandOf(entry);
    const spec = typeof c === 'string' ? { cmd: c, args: [], cwd: cfg.repository, env, shell: true } : { cmd: c.cmd, args: c.args, cwd: cfg.repository, env };
    const log = join(taskLogDir(ctx.paths, id), `after-${i + 1}.log`);
    const res = await runLogged(spec, log, 10 * 60_000);
    out.push(`${commandToString(c)}: ${res.timedOut ? 'timed out' : res.exitCode === 0 ? 'ok' : `failed (exit ${res.exitCode}, ${log})`}`);
  }
  return out;
}
