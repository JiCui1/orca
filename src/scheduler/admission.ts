// Admission control: whether the scheduler may start new agents right now.
// Running agents and verification are never affected; only new starts wait.
// The reason is published in scheduler_state('hold') for `orca status`.

import type { Settings } from '../config/settings.ts';
import { getSchedulerState, setSchedulerState } from '../db/scheduler-state.ts';
import type { ResourceSample } from '../supervisor/resources.ts';
import type { OrcaContext } from './context.ts';

/** Why new starts must wait, or null if they may proceed. */
export function holdReason(sample: ResourceSample, s: Settings['scheduler']): string | null {
  if (s.max_load_per_cpu > 0 && sample.loadPerCpu > s.max_load_per_cpu) {
    return `machine busy: load ${sample.loadPerCpu.toFixed(1)}/core > ${s.max_load_per_cpu}`;
  }
  if (s.min_free_memory_mb > 0 && sample.availableMemoryMb < s.min_free_memory_mb) {
    return `low memory: ${Math.round(sample.availableMemoryMb)} MB available < ${s.min_free_memory_mb} MB`;
  }
  return null;
}

/** Samples resources, publishes the hold reason when it changes, returns true if starts may proceed. */
export function admit(ctx: OrcaContext): boolean {
  const s = ctx.settings.scheduler;
  const reason = s.max_load_per_cpu > 0 || s.min_free_memory_mb > 0 ? holdReason(ctx.resources(), s) : null;
  if (getSchedulerState(ctx.db, 'hold') !== reason) setSchedulerState(ctx.db, 'hold', reason);
  return reason === null;
}

/** Clears a published hold (nothing is waiting to start, or the scheduler stopped). */
export function clearHold(ctx: OrcaContext): void {
  if (getSchedulerState(ctx.db, 'hold') !== null) setSchedulerState(ctx.db, 'hold', null);
}
