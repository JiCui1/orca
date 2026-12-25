// `orca inbox` (what needs you), `orca plan list|show|cancel`, `orca chat`.

import type { Command } from 'commander';
import { cancelPlan } from '../../actions/plans.ts';
import { loadProject } from '../../actions/projects.ts';
import { schedulerStatus, startScheduler } from '../../actions/scheduler-control.ts';
import { buildCoordinator } from '../../coordinator/launch.ts';
import { listProjects } from '../../db/projects.ts';
import { parsePlanId } from '../../db/plans.ts';
import { inPanes, openPanel } from '../../panel/panes.ts';
import { createContext } from '../../scheduler/context.ts';
import { runInteractive } from '../../supervisor/process.ts';
import { allPlanSummaries, inbox, planSummaryById } from '../inbox.ts';
import { ago, c, printJson, statusColor, table } from '../output.ts';

export function registerPlanCommands(program: Command): void {
  program
    .command('inbox')
    .description('everything waiting on you, with the command to run')
    .option('--json', 'machine-readable output')
    .action((o: { json?: boolean }) => {
      const items = inbox(createContext());
      if (o.json) return printJson(items);
      if (!items.length) return console.log(c.dim('nothing needs you'));
      for (const i of items) {
        console.log(`${c.bold(i.task ?? '-')}  ${c.yellow(i.kind.padEnd(15))} ${i.what}`);
        console.log(c.dim(`     ${i.commands.join('   |   ')}`));
      }
    });

  const plan = program.command('plan').description('groups of tasks created together (usually by the coordinator)');

  plan
    .command('list')
    .option('-a, --all', 'include finished plans')
    .option('--json', 'machine-readable output')
    .action((o: { all?: boolean; json?: boolean }) => {
      const plans = allPlanSummaries(createContext(), o.all);
      if (o.json) return printJson(plans);
      if (!plans.length) return console.log(c.dim('no plans'));
      const counts = (p: (typeof plans)[number]) => Object.entries(p.counts).map(([s, n]) => `${n} ${s}`).join(', ');
      console.log(table(['ID', 'AGE', 'TASKS', 'TITLE', 'PROGRESS'], plans.map((p) => [p.id, ago(p.createdAt), String(p.tasks.length), p.title, counts(p)])));
    });

  plan
    .command('show <id>')
    .option('--json', 'machine-readable output')
    .action((id: string, o: { json?: boolean }) => {
      const p = planSummaryById(createContext(), parsePlanId(id));
      if (o.json) return printJson(p);
      console.log(`${c.bold(`${p.id}  ${p.title}`)}${p.finished ? c.green('  (finished)') : ''}`);
      if (p.goal) console.log(p.goal);
      console.log(
        table(
          ['ID', 'PROJECT', 'STATUS', 'AFTER', 'TITLE', 'DOING'],
          p.tasks.map((t) => [t.id, t.project, statusColor(t.status)(t.status), t.dependsOn.join(',') || '-', t.title.slice(0, 40), (t.activity ?? '').slice(0, 60)]),
        ),
      );
    });

  plan
    .command('cancel <id>')
    .description('cancel every unfinished task of the plan')
    .action(async (id: string) => {
      const canceled = await cancelPlan(createContext(), parsePlanId(id));
      console.log(canceled.length ? `canceled ${canceled.map((t) => `T${t}`).join(', ')}` : 'nothing to cancel');
    });

  program
    .command('chat')
    .description('talk to the orca coordinator (an interactive Claude Code or OpenCode session that plans and tracks tasks)')
    .option('--agent <agent>', 'claude | opencode (default: coordinator.agent in settings)')
    .option('-c, --continue', 'continue the previous coordinator conversation')
    .option('-r, --resume [id]', 'reopen an earlier coordinator conversation: pick one from the list, or give its session id')
    .option('--print', 'print the command instead of starting it')
    .option('--no-scheduler', 'do not start the scheduler in the background if it is off')
    .option('--no-panel', 'inside tmux or Rex: do not open the orca panel next to the chat')
    .action(async (o: { agent?: string; continue?: boolean; resume?: string | true; print?: boolean; scheduler: boolean; panel: boolean }) => {
      const ctx = createContext();
      const agent = o.agent ?? ctx.settings.coordinator.agent;
      if (agent !== 'claude' && agent !== 'opencode') throw new Error('--agent must be claude or opencode');
      const projects = listProjects(ctx.db).map((p) => loadProject(ctx, p.name).cfg);
      const spec = buildCoordinator(ctx.paths, ctx.settings, projects, { agent, resume: o.continue, session: o.resume });
      if (o.print) return printJson({ cmd: spec.cmd, args: spec.args, cwd: spec.cwd, OPENCODE_CONFIG_CONTENT: spec.env.OPENCODE_CONFIG_CONTENT });
      if (o.scheduler) {
        // The scheduler outlives the chat: tasks keep running after you exit.
        const s = await startScheduler(ctx);
        if (s.started) console.log(c.dim(`started the scheduler in the background (pid ${s.pid}); it keeps running after chat. Stop: orca scheduler stop`));
      } else if (!schedulerStatus(ctx).pid) {
        console.log(c.yellow('note: the scheduler is not running, so tasks will wait (orca scheduler start)'));
      }
      // Inside tmux or Rex the live panel opens on the right (focus stays in the chat).
      if (o.panel && inPanes() && !openPanel(ctx.paths, { callerRole: 'orca chat' })) console.log(c.yellow('could not open the orca panel (orca panel toggle)'));
      process.exitCode = (await runInteractive(spec)) ?? 1;
    });
}
