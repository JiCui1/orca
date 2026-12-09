// Background scheduler (`orca scheduler start|stop|status`), cleanup when the
// scheduler stops, and `orca stop --delete`.

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { commitTask, planPush, pushTask } from '../../src/actions/review.ts';
import { cloneDirectory } from '../../src/scheduler/dispatch.ts';
import { RunTracker } from '../../src/scheduler/tracker.ts';
import { fakeTask, makeEnv, runUntil, tempDir } from '../helpers.ts';

const BIN = join(import.meta.dirname, '../../bin/orca.js');

function orca(home: string, args: string[], extraEnv: Record<string, string> = {}) {
  const r = spawnSync(process.execPath, [BIN, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ORCA_HOME: home, ORCA_NO_NOTIFY: '1', ...extraEnv },
    timeout: 90_000,
  });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

describe('background scheduler', () => {
  it('starts once, reports status, refuses a second scheduler, and stops cleanly', () => {
    const home = join(tempDir(), 'orca-home');
    execFileSync(process.execPath, [BIN, 'init'], { env: { ...process.env, ORCA_HOME: home } });

    const start = orca(home, ['scheduler', 'start']);
    expect(start.out).toMatch(/scheduler started \(pid \d+\)/);
    try {
      const status = JSON.parse(orca(home, ['scheduler', 'status', '--json']).out) as { pid: number | null; log: string };
      expect(status.pid).toBeGreaterThan(0);
      expect(orca(home, ['scheduler', 'start']).out).toContain(`already running (pid ${status.pid})`);
      const second = orca(home, ['run']);
      expect(second.code).toBe(1);
      expect(second.out).toContain('orca scheduler stop');

      expect(orca(home, ['scheduler', 'stop']).out).toContain(`scheduler stopped (pid ${status.pid})`);
      expect(existsSync(join(home, 'scheduler.lock'))).toBe(false);
      expect(readFileSync(status.log, 'utf8')).toContain('stopping scheduler');
      expect(orca(home, ['scheduler', 'stop']).out).toContain('not running');
    } finally {
      orca(home, ['scheduler', 'stop', '--force']);
    }
  }, 60_000);

  it('`stop --delete` is a human decision', () => {
    const home = join(tempDir(), 'orca-home');
    const r = orca(home, ['stop', 'T1', '--delete'], { ORCA_COORDINATOR: '1' });
    expect(r.code).toBe(1);
    expect(r.out).toContain('is a human decision');
  });
});

describe('cleanup when the scheduler stops', () => {
  it('runs a last janitor pass for work that is already due', async () => {
    const env = makeEnv();
    env.ctx.settings.cleanup.remove_pushed_after_hours = 1 / 3_600_000; // 1 ms
    const t = await runUntil(env, fakeTask(env, [{ write: { 'src/a.txt': 'good\n' } }]).id, ['REVIEW_READY']);
    commitTask(env.ctx, t.id, 'msg');
    pushTask(env.ctx, t.id, planPush(env.ctx, t.id, 'feature/x'));
    await new Promise((r) => setTimeout(r, 5));

    env.scheduler.tracker.lastJanitorAt = Date.now(); // the periodic pass is not due
    const running = env.scheduler.runForever(() => {});
    env.scheduler.stop();
    await running;
    expect(existsSync(t.workspacePath!)).toBe(false);
  });

  it('does not start the slow fallback copy while shutting down', async () => {
    const root = tempDir();
    const log = join(root, 'setup.log');
    const tracker = new RunTracker();
    tracker.shuttingDown = true;
    await expect(cloneDirectory(join(root, 'missing'), join(root, 'vendor'), log, tracker)).rejects.toThrow('shutting down');
    expect(readFileSync(log, 'utf8').match(/No such file/g)).toHaveLength(1);
    expect(existsSync(join(root, 'vendor.orca-copying'))).toBe(false);

    tracker.shuttingDown = false; // normally the fallback is tried too
    await expect(cloneDirectory(join(root, 'missing'), join(root, 'vendor'), log, tracker)).rejects.toThrow('could not copy');
    expect(readFileSync(log, 'utf8').match(/No such file/g)).toHaveLength(3);
  });
});
