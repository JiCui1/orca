// The intake pass in the background (docs/intake.md): every
// intake.every_minutes (inside intake.hours, if set), when some project has intake on, sync brain (if
// intake.brain_sync is set) and run intake. One pass at a time; failures
// wait for the next pass.

import { execFile } from 'node:child_process';
import { expandHome } from '../config/paths.ts';
import { recordEvent } from '../db/events.ts';
import { listProjects } from '../db/projects.ts';
import { loadProjectConfig } from '../config/project-config.ts';
import { runIntake } from '../actions/intake.ts';
import { sanitizedEnv } from '../runners/env.ts';
import type { OrcaContext } from './context.ts';
import type { RunTracker } from './tracker.ts';

/** Runs brain's sync command; resolves to an error message or null. */
export function syncBrain(ctx: OrcaContext): Promise<string | null> {
  const s = ctx.settings.intake.brain_sync;
  if (!s) return Promise.resolve(null);
  return new Promise((resolve) =>
    execFile(s.command, s.args.map(expandHome), { env: sanitizedEnv(), timeout: 10 * 60_000, maxBuffer: 4 * 1024 * 1024 }, (err, _out, stderr) => resolve(err ? (stderr || err.message).trim().slice(0, 300) : null)),
  );
}

const intakeOn = (ctx: OrcaContext) =>
  listProjects(ctx.db).some((p) => {
    try {
      return loadProjectConfig(p.configPath).intake !== 'off';
    } catch {
      return false;
    }
  });

const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;
const minutesOf = (hhmm: string) => {
  const [h, m] = hhmm.split(':').map(Number);
  return h! * 60 + m!;
};

/** Whether `now` (local time) is inside intake.hours; always true when unset. */
export function inIntakeHours(hours: { days: readonly string[]; from: string; to: string } | null, now = new Date()): boolean {
  if (!hours) return true;
  if (!hours.days.includes(DAYS[now.getDay()]!)) return false;
  const m = now.getHours() * 60 + now.getMinutes();
  return m >= minutesOf(hours.from) && m <= minutesOf(hours.to);
}

export function maybeIntake(ctx: OrcaContext, tracker: RunTracker): void {
  const minutes = ctx.settings.intake.every_minutes;
  if (!minutes || tracker.intakeRunning || Date.now() - tracker.lastIntakeAt < minutes * 60_000) return;
  if (!inIntakeHours(ctx.settings.intake.hours)) return;
  tracker.lastIntakeAt = Date.now();
  if (!intakeOn(ctx)) return;
  tracker.intakeRunning = true;
  void (async () => {
    const err = await syncBrain(ctx);
    if (err) recordEvent(ctx.db, 'intake.sync_failed', { payload: { error: err } });
    const items = await runIntake(ctx);
    recordEvent(ctx.db, 'intake.pass', { payload: { items: items.length } });
  })()
    .catch((e: unknown) => recordEvent(ctx.db, 'intake.failed', { payload: { error: e instanceof Error ? e.message : String(e) } }))
    .finally(() => {
      tracker.intakeRunning = false;
    });
}
