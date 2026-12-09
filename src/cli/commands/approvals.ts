// `orca approvals`, `orca approve-cmd`, `orca deny-cmd`.
// These are deliberately CLI-only: an agent must never approve its own commands.

import type { Command } from 'commander';
import { commandReason, suggestRules, timesApproved } from '../../policy/approval-hints.ts';
import { addCommandRule, listProjects } from '../../db/projects.ts';
import { loadProject } from '../../actions/projects.ts';
import { requireHuman } from '../human-only.ts';
import { readFileSync } from 'node:fs';
import { approveCommand, denyCommand, pendingCoveredBy, testCommandRisk } from '../../actions/approvals.ts';
import { similarPatterns } from '../../policy/similar-rule.ts';
import { getApproval, listApprovals } from '../../db/approvals.ts';
import { getTask } from '../../db/tasks.ts';
import { taskLabel } from '../../domain/types.ts';
import { tailText } from '../../runners/prompt.ts';
import { createContext } from '../../scheduler/context.ts';
import { c, confirm, printJson, table } from '../output.ts';

function parseApprovalId(input: string): number {
  const m = /^[Aa]?(\d+)$/.exec(input.trim());
  if (!m?.[1]) throw new Error(`invalid approval id "${input}" (expected e.g. A3)`);
  return Number(m[1]);
}

export function registerApprovalCommands(program: Command): void {
  program
    .command('approvals')
    .description('commands waiting for your approval')
    .option('--json', 'machine-readable output')
    .action((o: { json?: boolean }) => {
      const ctx = createContext();
      // Only tasks still waiting on you (an approval left on a canceled or finished task is moot).
      const pending = listApprovals(ctx.db, { pendingOnly: true }).filter((a) => getTask(ctx.db, a.taskId).status === 'NEEDS_APPROVAL').map((a) => {
        const t = getTask(ctx.db, a.taskId);
        return { id: `A${a.id}`, task: taskLabel(t.id), workspace: t.workspacePath, command: a.command, why: commandReason(a.command), approvedBefore: timesApproved(ctx.db, t.projectId, a.command) };
      });
      if (o.json) return printJson(pending);
      if (!pending.length) return console.log(c.dim('nothing waiting for approval'));
      console.log(table(['ID', 'TASK', 'COMMAND', 'WHY'], pending.map((p) => [p.id, p.task, p.command, `${p.why}${p.approvedBefore ? ` (approved ${p.approvedBefore}× before)` : ''}`])));
      console.log(c.dim('\norca approve-cmd <id> [--similar | --always]   |   orca deny-cmd <id> [-r reason]'));
    });

  program
    .command('approvals-suggest [project]')
    .description('allow rules worth adding: commands you approved at least twice in a project and never denied (installs, tests and migrations never qualify)')
    .option('--accept', 'add every suggested rule (per project)')
    .action((project: string | undefined, o: { accept?: boolean }) => {
      if (o.accept) requireHuman('approvals-suggest');
      const ctx = createContext();
      const rows = project ? [loadProject(ctx, project).row] : listProjects(ctx.db);
      let n = 0;
      for (const row of rows) {
        for (const s of suggestRules(ctx.db, row.id)) {
          n++;
          console.log(`${c.bold(row.name)}  ${s.patterns.join(', ')}  ${c.dim(`approved ${s.approved}×, e.g. ${s.examples.join('; ')}`)}`);
          if (o.accept) for (const p of s.patterns) addCommandRule(ctx.db, row.id, p);
        }
      }
      if (!n) return console.log(c.dim('nothing to suggest yet'));
      console.log(o.accept ? c.green(`added ${n} rule${n === 1 ? '' : 's'}`) : c.dim('\nadd them with: orca approvals-suggest [project] --accept'));
    });

  program
    .command('approve-cmd <id>')
    .description('run an approved command in the task worktree, then resume the agent')
    .option('--always', 'also allow this exact command for this project from now on')
    .option('--similar', 'also allow similar commands (same program + subcommand) for this project, and run the pending ones it covers')
    .option('--yes', 'skip the confirmation prompt')
    .option('--tests-ok', 'run a test/database command even though orca cannot vouch for the test DB')
    .action(async (id: string, o: { always?: boolean; similar?: boolean; yes?: boolean; testsOk?: boolean }) => {
      const ctx = createContext();
      const approval = getApproval(ctx.db, parseApprovalId(id));
      const task = getTask(ctx.db, approval.taskId);
      console.log(`${c.bold(approval.command)}\n${c.dim(`in ${task.workspacePath ?? '?'}`)}`);
      const patterns = o.similar ? similarPatterns(approval.command) : null;
      if (o.similar && !patterns) return console.log(c.red('too broad to allow "similar" commands; approve it on its own (without --similar)'));
      if (patterns) console.log(`from now on also allowed in this project: ${patterns.join(', ')}`);
      const risk = testCommandRisk(ctx, approval.id);
      let testsOk = o.testsOk;
      if (risk) {
        console.log(c.red(`This may run tests or touch a database: ${risk.detail}`));
        if (!risk.overridable) return console.log('not run');
        if (!testsOk && !o.yes) testsOk = await confirm('Run it anyway (you are sure it cannot hurt a real database)?');
        if (!testsOk) return console.log('not run (use --tests-ok to accept the risk)');
      } else if (!o.yes && !(await confirm('Run this command?'))) return console.log('not run');
      const res = await approveCommand(ctx, approval.id, { always: o.always, similar: o.similar, testsOk });
      console.log(tailText(readFileSync(res.logPath, 'utf8'), 3000));
      console.log(`${res.exitCode === 0 ? c.green('exit 0') : c.red(`exit ${res.exitCode ?? '?'}`)}  ${c.dim(res.logPath)}`);
      if (res.resumed) console.log(`${taskLabel(task.id)} -> READY (agent resumes with the results)`);
      const more = patterns ? pendingCoveredBy(ctx, task.projectId, patterns) : [];
      if (!more.length) return;
      for (const a of more) console.log(`  A${a.id} ${taskLabel(a.taskId)}  ${a.command}`);
      if (!o.yes && !(await confirm(`Run these ${more.length} similar waiting commands too?`))) return;
      for (const a of more) {
        try {
          const r = await approveCommand(ctx, a.id, { testsOk });
          console.log(`A${a.id} exit ${r.exitCode ?? '?'}${r.resumed ? `; ${taskLabel(a.taskId)} resumes` : ''}`);
        } catch (err) {
          console.log(c.red(`A${a.id}: ${err instanceof Error ? err.message : String(err)}`));
        }
      }
    });

  program
    .command('deny-cmd <id>')
    .description('refuse a command; the agent is told and resumes')
    .option('-r, --reason <text>', 'why (recorded in the event log)')
    .action((id: string, o: { reason?: string }) => {
      const resumed = denyCommand(createContext(), parseApprovalId(id), o.reason);
      console.log(`${id.toUpperCase()} denied${resumed ? '; agent resumes' : ''}`);
    });
}
