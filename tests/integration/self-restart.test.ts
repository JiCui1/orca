// The background scheduler restarts itself when orca's code or settings
// change (scheduler/code-version.ts), so changes apply without orca scheduler stop/start.

import { utimesSync, writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { codeVersion } from '../../src/scheduler/code-version.ts';
import { makeEnv } from '../helpers.ts';

describe('self-restart', () => {
  it('a changed settings file makes the running scheduler stop for a fresh one', async () => {
    const env = makeEnv();
    writeFileSync(env.ctx.paths.settings, 'scheduler: {}\n');
    const before = codeVersion(env.ctx.paths.settings);
    env.scheduler.restartCheckMs = 50;
    const running = env.scheduler.runForever(() => undefined);
    await new Promise((r) => setTimeout(r, 150));
    const later = new Date(Date.now() + 5_000);
    utimesSync(env.ctx.paths.settings, later, later);
    expect(codeVersion(env.ctx.paths.settings)).not.toBe(before);
    await running; // returns by itself
    expect(env.scheduler.restartRequested).toBe(true);
  }, 15_000);
});
