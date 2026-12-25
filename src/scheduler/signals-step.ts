// Every few hours: what happened to finished work (actions/outcome-signals.ts),
// for the track record. Read-only git and pull request status; a failure
// just waits for the next pass.

import { detectSignals } from '../actions/outcome-signals.ts';
import { recordEvent } from '../db/events.ts';
import type { OrcaContext } from './context.ts';
import type { RunTracker } from './tracker.ts';

const EVERY_MS = 6 * 60 * 60_000;

export function maybeDetectSignals(ctx: OrcaContext, tracker: RunTracker, nowMs = Date.now()): void {
  if (nowMs - tracker.lastSignalsAt < EVERY_MS) return;
  tracker.lastSignalsAt = nowMs;
  try {
    const found = detectSignals(ctx, nowMs);
    if (found) recordEvent(ctx.db, 'outcomes.signals', { payload: { found } });
  } catch (err) {
    recordEvent(ctx.db, 'outcomes.signals_failed', { payload: { error: err instanceof Error ? err.message : String(err) } });
  }
}
