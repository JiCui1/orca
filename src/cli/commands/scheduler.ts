// `orca scheduler start|stop|status`: the scheduler in the background.
// `orca run` is the same scheduler in the foreground.

import type { Command } from 'commander';
import { schedulerStatus, startScheduler, stopScheduler } from '../../actions/scheduler-control.ts';
import { createContext } from '../../scheduler/context.ts';
import { c, printJson } from '../output.ts';

export function registerSchedulerCommands(program: Command): void {
  const scheduler = program
    .command('scheduler')
    .description('run the scheduler in the background (orca chat starts it automatically)');

  scheduler
    .command('start')
    .description('start the scheduler in the background, if it is not running')
    .action(async () => {
      const r = await startScheduler(createContext());
      console.log(r.started ? `scheduler started (pid ${r.pid})` : `scheduler already running (pid ${r.pid})`);
      console.log(c.dim(`log: ${r.log}   stop: orca scheduler stop`));
    });

  scheduler
    .command('stop')
    .description('stop the scheduler (like Ctrl-C on orca run): running agents keep going and are picked up on the next start')
    .option('--force', 'kill it if it has not stopped within a minute')
    .action(async (o: { force?: boolean }) => {
      const r = await stopScheduler(createContext(), { force: o.force });
      if (r.pid === null) return console.log('scheduler is not running');
      if (r.stopped) return console.log(`scheduler stopped (pid ${r.pid})${r.killed ? ' (killed)' : ''}`);
      console.log(c.yellow(`scheduler (pid ${r.pid}) is still shutting down; check with orca scheduler status, or use --force`));
      process.exitCode = 1;
    });

  scheduler
    .command('status')
    .description('is the scheduler running, and where is its log')
    .option('--json', 'machine-readable output')
    .action((o: { json?: boolean }) => {
      const s = schedulerStatus(createContext());
      if (o.json) return printJson(s);
      console.log(s.pid ? c.green(`scheduler running (pid ${s.pid}, since ${s.since ?? '?'})`) : c.yellow('scheduler not running (start: orca scheduler start)'));
      console.log(c.dim(`log: ${s.log}`));
    });
}
