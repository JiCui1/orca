// `orca run` (the scheduler), `orca status` and `orca watch`.

import type { Command } from 'commander';
import { startScheduler } from '../../actions/scheduler-control.ts';
import { listTasks } from '../../db/tasks.ts';
import { FINISHED } from '../../domain/task-states.ts';
import { createContext, type OrcaContext } from '../../scheduler/context.ts';
import { lockOwner } from '../../scheduler/lock.ts';
import { Scheduler } from '../../scheduler/scheduler.ts';
import { ago, c, printJson, statusColor, table } from '../output.ts';
import { schedulerNotes, statusCounts, summarize } from '../views.ts';

export function registerRunCommands(program: Command): void {
  program
    .command('run')
    .description('run the scheduler in this terminal until Ctrl-C (agents keep running if it stops); for the background use orca scheduler start')
    .action(async () => {
      const ctx = createContext();
      const s = ctx.settings.scheduler;
      console.log(`orca scheduler: max ${s.max_concurrent_agents} agents (${s.max_concurrent_per_project}/project), agents: ${ctx.settings.agents.enabled.join(', ')}`);
      const scheduler = new Scheduler(ctx);
      await scheduler.runForever((m) => console.log(`${new Date().toLocaleTimeString()} ${m}`));
      if (!scheduler.restartRequested) return;
      // Started in the background (orca scheduler start): hand over to a fresh one with the new code.
      if (process.env.ORCA_SCHEDULER_BG === '1') {
        const r = await startScheduler(createContext());
        console.log(`${new Date().toLocaleTimeString()} orca: new scheduler running (pid ${r.pid})`);
      } else console.log('orca: orca changed; run orca run again to use the new code');
    });

  program
    .command('status')
    .description('active tasks and what they are doing')
    .option('--json', 'machine-readable output')
    .option('--tmux', 'one-line summary for the tmux status bar')
    .action((o: { json?: boolean; tmux?: boolean }) => {
      const ctx = createContext();
      if (o.tmux) return console.log(tmuxLine(ctx));
      const rows = listTasks(ctx.db).filter((t) => !FINISHED.includes(t.status)).map((t) => summarize(ctx, t));
      if (o.json) return printJson({ scheduler: lockOwner(ctx.paths.lockFile), ...schedulerNotes(ctx), tasks: rows });
      console.log(renderStatus(ctx));
    });

  program
    .command('watch')
    .description('live status table (refreshes every 2s)')
    .action(async () => {
      const ctx = createContext();
      for (;;) {
        process.stdout.write(`\x1b[2J\x1b[H${renderStatus(ctx)}\n${c.dim(`\n${new Date().toLocaleTimeString()}  Ctrl-C to exit`)}`);
        await new Promise((r) => setTimeout(r, 2000));
      }
    });
}

function renderStatus(ctx: OrcaContext): string {
  const pid = lockOwner(ctx.paths.lockFile);
  const notes = schedulerNotes(ctx);
  const lines = [pid ? c.green(`scheduler running (pid ${pid})`) : c.yellow('scheduler not running (start: orca scheduler start)')];
  if (pid && notes.hold) lines.push(c.yellow(`new agents on hold: ${notes.hold}`));
  for (const p of notes.pausedAgents) lines.push(c.yellow(`agent ${p.agent} paused: ${p.reason} (orca agents resume ${p.agent})`));
  const header = lines.join('\n');
  const rows = listTasks(ctx.db).filter((t) => !FINISHED.includes(t.status)).map((t) => summarize(ctx, t));
  if (!rows.length) return `${header}\n${c.dim('no active tasks')}`;
  const body = table(
    ['ID', 'PROJECT', 'STATUS', 'AGENT', 'AGE', 'TITLE', 'DOING'],
    rows.map((r) => [r.id, r.project, statusColor(r.status)(r.status), r.agent, ago(r.updatedAt), r.title.slice(0, 40), (r.activity ?? '').slice(0, 70)]),
  );
  return `${header}\n${body}`;
}

/**
 * e.g. "orca ▶2 ⏸1 ✓3 ✗0", with tmux color codes when someone is waiting on you.
 * Suffixes: (off) scheduler not running, (held) new starts on hold, (paused: claude).
 */
export function tmuxLine(ctx: OrcaContext): string {
  const n = statusCounts(listTasks(ctx.db));
  const waiting = n.waiting > 0 ? `#[fg=red,bold]⏸${n.waiting}#[default]` : `⏸${n.waiting}`;
  const running = lockOwner(ctx.paths.lockFile) !== null;
  const notes = schedulerNotes(ctx);
  const flags = [
    running ? '' : '(off)',
    running && notes.hold ? '(held)' : '',
    notes.pausedAgents.length ? `(paused: ${notes.pausedAgents.map((p) => p.agent).join(',')})` : '',
  ].filter(Boolean);
  const suffix = flags.length ? ` #[fg=yellow]${flags.join(' ')}#[default]` : '';
  return `orca ▶${n.running} ${waiting} ✓${n.review} ✗${n.failed}${suffix}`;
}
