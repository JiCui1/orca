// `orca verify`, `orca skip-verify`, `orca conflicts`.
// verify / skip-verify are human decisions and deliberately CLI-only.

import type { Command } from 'commander';
import { approveVerification, recheckTask, skipVerification, verificationPlan } from '../../actions/verification.ts';
import { loadProject } from '../../actions/projects.ts';
import { parseTaskId, taskLabel } from '../../domain/types.ts';
import { findConflicts } from '../../scheduler/conflicts.ts';
import { createContext, projectForTask } from '../../scheduler/context.ts';
import { getTask } from '../../db/tasks.ts';
import { taskCriteria } from '../../verification/criteria.ts';
import { ask, c, confirm, printJson, table } from '../output.ts';
import { printTestReport } from './project.ts';

export function registerVerifyCommands(program: Command): void {
  program
    .command('recheck <id>')
    .description('you changed a task in review after its evidence: run its tests and evidence checks again on the code as it is now')
    .option('--yes', 'skip the question')
    .action(async (id: string, o: { yes?: boolean }) => {
      const ctx = createContext();
      const taskId = parseTaskId(id);
      if (!o.yes && !(await confirm(`Run ${taskLabel(taskId)}'s tests and evidence checks again on its code as it is now? (if tests fail, the agent gets the failures)`))) return console.log('not rechecked');
      recheckTask(ctx, taskId);
      console.log(`${taskLabel(taskId)} -> VERIFYING (the scheduler runs it; orca evidence ${taskLabel(taskId)} afterwards)`);
    });

  program
    .command('verify <id>')
    .description('run the verification commands once for a task waiting on your OK (verify_manual / verify_unconfirmed)')
    .option('--yes', 'skip the y/N prompt (a development database still has to be named with --db)')
    .option('--db <name>', 'confirm the database name when tests resolve to the development database')
    .action(async (id: string, o: { yes?: boolean; db?: string }) => {
      const ctx = createContext();
      const taskId = parseTaskId(id);
      const plan = verificationPlan(ctx, taskId);
      console.log(c.bold(`Verification for ${taskLabel(taskId)}`));
      console.log(`commands   ${plan.commands.length ? plan.commands.join('\n           ') : c.yellow('(none)')}`);
      const task = getTask(ctx.db, taskId);
      const proofs = Math.min(taskCriteria(task).filter((x) => x.check === 'test').length, projectForTask(ctx, task).cfg.evidence.before_after);
      if (proofs) console.log(c.dim(`           then, to prove the tests: the same commands on the starting code (+ ${proofs} run${proofs > 1 ? 's' : ''} with the new test${proofs > 1 ? 's' : ''}), in a temporary checkout`));
      const env = Object.entries(plan.env).map(([k, v]) => `${k}=${v}`);
      if (env.length) console.log(`env        ${env.join(' ')}`);
      printTestReport(plan.report);
      if (plan.devDatabase) {
        console.log(c.red(`\nThese tests resolve to your DEVELOPMENT database "${plan.devDatabase}". RefreshDatabase would wipe it.`));
        const typed = o.db ?? (process.stdin.isTTY ? await ask('Type the database name to run anyway (empty to cancel): ') : '');
        if (typed !== plan.devDatabase) return console.log('not run');
      } else if (!o.yes && !(await confirm('\nRun these commands in the task worktree?'))) {
        return console.log('not run');
      }
      approveVerification(ctx, taskId);
      console.log(`${taskLabel(taskId)} -> VERIFYING (the scheduler picks it up; this approval covers the current code only)`);
    });

  program
    .command('skip-verify <id>')
    .description('send a task waiting on a test decision to review without running tests')
    .option('-r, --reason <text>', 'why (recorded in the event log)')
    .option('--yes', 'skip the prompt')
    .action(async (id: string, o: { reason?: string; yes?: boolean }) => {
      const ctx = createContext();
      const taskId = parseTaskId(id);
      if (!o.yes && !(await confirm(`Send ${taskLabel(taskId)} to review WITHOUT running tests?`))) return console.log('unchanged');
      skipVerification(ctx, taskId, o.reason);
      console.log(`${taskLabel(taskId)} -> REVIEW_READY (marked as not verified)`);
    });

  program
    .command('conflicts')
    .description('files that unfinished tasks both change, and whether merging them would conflict')
    .option('-p, --project <name>', 'only this project')
    .option('-t, --task <id>', 'only pairs involving this task')
    .option('--fetch', 'git fetch the base branch first, to compare with the latest remote')
    .option('--json', 'machine-readable output')
    .action((o: { project?: string; task?: string; fetch?: boolean; json?: boolean }) => {
      const ctx = createContext();
      const projectId = o.project ? loadProject(ctx, o.project).row.id : undefined;
      const found = findConflicts(ctx, { projectId, taskId: o.task ? parseTaskId(o.task) : undefined, fetch: o.fetch });
      if (o.json) return printJson(found);
      if (!found.length) return console.log(c.dim('no overlapping changes'));
      console.log(
        table(
          ['TASK', 'WITH', 'RESULT', 'FILES'],
          found.map((f) => [
            f.a,
            f.b,
            f.conflicts.length ? c.red('CONFLICT') : c.yellow('overlap, merges cleanly'),
            (f.conflicts.length ? f.conflicts : f.files).join(', '),
          ]),
        ),
      );
    });
}
