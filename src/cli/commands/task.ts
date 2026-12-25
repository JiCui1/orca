// `orca task ...` plus top-level retry / stop / reject / switch.

import type { Command } from 'commander';
import { deleteTask } from '../../actions/cleanup.ts';
import { markChecked, markDone } from '../../actions/review.ts';
import { parseCheckArg } from '../../verification/criteria.ts';
import { checkSpec } from '../../verification/spec-check.ts';
import { cancelTask, createTask, rejectTask, retryTask, setPriority } from '../../actions/tasks.ts';
import { loadProject } from '../../actions/projects.ts';
import { getTask, listTasks } from '../../db/tasks.ts';
import { FINISHED, isTaskStatus } from '../../domain/task-states.ts';
import { type AgentType, parseTaskId, taskLabel } from '../../domain/types.ts';
import { createContext } from '../../scheduler/context.ts';
import { ago, c, confirm, printJson, statusColor, table } from '../output.ts';
import { requireHuman } from '../human-only.ts';
import { findTasks } from '../search.ts';
import { summarize, taskDetail } from '../views.ts';

export function registerTaskCommands(program: Command): void {
  const task = program.command('task').description('create and inspect tasks');

  task
    .command('add')
    .description('create a task (it starts when the scheduler has a free slot)')
    .requiredOption('-p, --project <name>', 'project name')
    .requiredOption('-t, --title <title>', 'short title')
    .option('-d, --description <text>', 'what to do', '')
    .option('-c, --criteria <text>', 'acceptance criteria as plain text (checked by you)', '')
    .option('--check <spec...>', 'an acceptance criterion with how it is checked: "test:<test file> <text>", "review:<text>" or "manual:<text>" (repeatable)')
    .option('--scope <glob...>', 'paths the change should stay inside, e.g. app/Billing/** (repeatable)')
    .option('--priority <n>', 'higher runs first', '0')
    .option('--agent <agent>', 'opencode | claude (default: project default)')
    .option('--depends-on <ids>', 'wait for these tasks (e.g. T3,T4) and build on their commits')
    .option('--next-pr', 'starts the next PR after its one dependency\'s: works on top of it now, committed only after that PR is merged')
    .option('--start-from <branch>', 'continue an existing branch instead of starting from the base branch')
    .option('--base <branch>', "start from this branch instead of the project's base (e.g. master for a hotfix)")
    .option('--branch <name>', 'push the work under this new branch name (e.g. hotfix/fix-mail)')
    .option('--no-tests', "don't run the project's tests; the task goes to review marked unverified")
    .option('--json', 'machine-readable output')
    .option('--yes', "don't ask about spec warnings")
    .action(async (o: { project: string; title: string; description: string; criteria: string; check?: string[]; scope?: string[]; priority: string; agent?: AgentType; dependsOn?: string; startFrom?: string; base?: string; branch?: string; tests: boolean; nextPr?: boolean; json?: boolean; yes?: boolean }) => {
      const ctx = createContext();
      const dependsOn = o.dependsOn ? o.dependsOn.split(',').filter(Boolean).map(parseTaskId) : undefined;
      if (!o.yes && !o.json && process.stdin.isTTY) {
        // The spec check before anything is queued: blocking problems are refused by createTask below.
        const { row, cfg } = loadProject(ctx, o.project);
        const warn = checkSpec(ctx, cfg, row.id, { title: o.title, description: o.description, checks: o.check?.map(parseCheckArg), criteriaText: o.criteria, scope: o.scope }).filter((f) => f.severity === 'warn');
        for (const w of warn) console.log(`${c.yellow('spec')}  ${w.text}`);
        if (warn.length && !(await confirm('Create it anyway?'))) return console.log('not created');
      }
      const t = createTask(ctx, { project: o.project, title: o.title, description: o.description, criteria: o.criteria, checks: o.check?.map(parseCheckArg), scope: o.scope, priority: Number(o.priority), agent: o.agent, dependsOn, startFrom: o.startFrom, base: o.base, branch: o.branch, skipTests: !o.tests, nextPr: o.nextPr });
      if (o.json) return printJson(summarize(ctx, t));
      console.log(`${c.green('created')} ${taskLabel(t.id)} ${t.title} (${t.agentType})`);
    });

  task
    .command('list')
    .option('-p, --project <name>', 'only this project')
    .option('-s, --status <status>', 'only this status')
    .option('-a, --all', 'include finished tasks (PUSHED, FAILED, CANCELED)')
    .option('--json', 'machine-readable output')
    .action((o: { project?: string; status?: string; all?: boolean; json?: boolean }) => {
      const ctx = createContext();
      const raw = o.status?.toUpperCase();
      if (raw && !isTaskStatus(raw)) throw new Error(`unknown status ${o.status}`);
      const status = raw && isTaskStatus(raw) ? raw : undefined;
      const projectId = o.project ? loadProject(ctx, o.project).row.id : undefined;
      const tasks = listTasks(ctx.db, { statuses: status ? [status] : undefined, projectId }).filter(
        (t) => o.all || status || !FINISHED.includes(t.status),
      );
      const rows = tasks.map((t) => summarize(ctx, t));
      if (o.json) return printJson(rows);
      if (!rows.length) return console.log(c.dim('no tasks'));
      console.log(table(['ID', 'PROJECT', 'STATUS', 'AGENT', 'AGE', 'TITLE'], rows.map((r) => [r.id, r.project, statusColor(r.status)(r.status), r.agent, ago(r.updatedAt), r.title])));
    });

  task
    .command('show <id>')
    .option('--json', 'machine-readable output')
    .action((id: string, o: { json?: boolean }) => {
      const ctx = createContext();
      const d = taskDetail(ctx, getTask(ctx.db, parseTaskId(id)));
      if (o.json) return printJson(d);
      console.log(`${c.bold(`${d.id}  ${d.title}`)}  [${statusColor(d.status)(d.status)}]`);
      console.log(`project   ${d.project}    agent ${d.agent}    priority ${d.priority}    repairs ${d.repairAttempts}`);
      if (d.dependsOn.length) console.log(`depends   ${d.dependsOn.join(', ')}`);
      if (d.workspace) console.log(`worktree  ${d.workspace}`);
      if (d.branch) console.log(`branch    ${d.branch}  (base ${d.baseCommit?.slice(0, 8) ?? '?'})`);
      if (d.activity) console.log(`doing     ${d.activity}`);
      if (d.diffStat) console.log(`changes   ${d.diffStat}`);
      if (d.suggestedBranch) console.log(`suggested ${d.suggestedBranch}`);
      if (d.commit) console.log(`commit    ${d.commit.slice(0, 10)}${d.pushedRef ? `  pushed to ${d.pushedRef}` : ''}`);
      if (d.ticket) console.log(`ticket    ${d.ticket}`);
      if (d.evidence) console.log(`evidence  ${d.evidence.verdict}${d.evidence.reasons[0] ? `: ${d.evidence.reasons[0]}` : ''}  ${c.dim(`orca evidence ${d.id}`)}`);
      const lastVerify = d.verifications.at(-1);
      if (d.verificationSkipped) console.log(`verify    ${c.yellow('skipped by you (not verified)')}`);
      else if (lastVerify) console.log(`verify    ${lastVerify.status} (${lastVerify.command})  ${c.dim(lastVerify.log)}`);
      for (const a of d.approvals) console.log(`approval  ${a.id} ${a.status.padEnd(8)} ${a.command}`);
      for (const r of d.runs) console.log(c.dim(`run ${r.attempt}    ${r.kind} ${r.agent} ${r.status} ${ago(r.startedAt)} ago  ${r.log}`));
      if (d.description) console.log(`\n${d.description}`);
      if (d.acceptanceCriteria) console.log(`\nAcceptance criteria:\n${d.acceptanceCriteria}`);
    });

  task
    .command('find [words...]')
    .description('search all tasks (including finished) by words in the title/description')
    .option('-p, --project <name>', 'project name or alias')
    .option('-s, --status <status>', 'only this status')
    .option('--days <n>', 'only tasks updated in the last n days')
    .option('-n, --limit <n>', 'max results', '20')
    .option('--json', 'machine-readable output')
    .action((words: string[], o: { project?: string; status?: string; days?: string; limit: string; json?: boolean }) => {
      const ctx = createContext();
      const found = findTasks(ctx, { text: words.join(' '), project: o.project, status: o.status, days: o.days ? Number(o.days) : undefined, limit: Number(o.limit) });
      if (o.json) return printJson(found);
      if (!found.length) return console.log(c.dim('no matching tasks'));
      console.log(table(['ID', 'PROJECT', 'STATUS', 'AGE', 'TITLE', 'DOING'], found.map((r) => [r.id, r.project, statusColor(r.status)(r.status), ago(r.updatedAt), r.title.slice(0, 50), (r.activity ?? r.pushedRef ?? '').slice(0, 50)])));
    });

  task
    .command('delete <id>')
    .description('stop a task and remove its worktree and branch; its changes are saved as a patch, history is kept')
    .option('--force', 'also when it has a commit that was never pushed')
    .option('--yes', 'skip the prompt')
    .action(async (id: string, o: { force?: boolean; yes?: boolean }) => {
      const ctx = createContext();
      const t = getTask(ctx.db, parseTaskId(id));
      if (!o.yes && !(await confirm(`Delete ${taskLabel(t.id)} "${t.title}" (${t.status})?`))) return console.log('kept');
      const res = await deleteTask(ctx, t.id, { force: o.force });
      console.log(`${taskLabel(t.id)} deleted${res.patch ? c.dim(`; its changes are saved in ${res.patch}`) : ''}`);
    });

  task
    .command('priority <id> <n>')
    .description('change priority (higher runs first)')
    .action((id: string, n: string) => setPriority(createContext(), parseTaskId(id), Number(n)));

  program
    .command('retry <id>')
    .description('put a BLOCKED/FAILED/CANCELED task back to work')
    .option('--agent <agent>', 'switch agent (opencode | claude); starts a new session in the same worktree')
    .option('--fresh', 'start a new agent session instead of resuming')
    .option('-m, --message <text>', 'extra instructions for the agent')
    .action((id: string, o: { agent?: AgentType; fresh?: boolean; message?: string }) => {
      const t = retryTask(createContext(), parseTaskId(id), o);
      console.log(`${taskLabel(t.id)} -> ${t.status}${o.agent ? ` (agent ${t.agentType})` : ''}`);
    });

  program
    .command('stop <id>')
    .description('cancel a task (stops its agent; the worktree is kept for retry, then cleaned up automatically)')
    .option('--delete', 'also remove its worktree and branch now (same as orca task delete)')
    .option('--force', 'with --delete: also when it has a commit that was never pushed')
    .option('-r, --reason <why>', 'why (for the track record): unclear, wrong-approach, not-needed, too-big, or your own words')
    .action(async (id: string, o: { delete?: boolean; force?: boolean; reason?: string }) => {
      const ctx = createContext();
      const taskId = parseTaskId(id);
      if (!o.delete) {
        await cancelTask(ctx, taskId, { reason: o.reason });
        return console.log(`${taskLabel(taskId)} canceled`);
      }
      requireHuman('stop --delete'); // deleting is a human decision, like `task delete`
      const res = await deleteTask(ctx, taskId, { force: o.force });
      console.log(`${taskLabel(taskId)} canceled and deleted${res.patch ? c.dim(`; its changes are saved in ${res.patch}`) : ''}`);
    });

  program
    .command('done <id>')
    .description('finish a task: in review, without committing (commit or push later if you want); committed, when you pushed or merged it yourself')
    .action((id: string) => {
      const ctx = createContext();
      const committed = getTask(ctx.db, parseTaskId(id)).commitSha !== null;
      markDone(ctx, parseTaskId(id));
      console.log(committed ? `${id.toUpperCase()} -> DONE (committed; orca won't push it)` : `${id.toUpperCase()} -> DONE (not committed; its changes stay in its worktree. Commit later: orca commit ${id.toUpperCase()})`);
    });

  program
    .command('reject <id> <feedback>')
    .description('send work in review (or done) back to the agent with your feedback')
    .action((id: string, feedback: string) => {
      rejectTask(createContext(), parseTaskId(id), feedback);
      console.log(`${id.toUpperCase()} -> READY (agent will resume with your feedback)`);
    });

  program
    .command('checked <id>')
    .description("you did a finished task's manual checks (its \"check later\" list in the inbox); --failed if one didn't hold (it goes in the track record)")
    .option('--failed <what>', "what didn't work")
    .action((id: string, o: { failed?: string }) => {
      markChecked(createContext(), parseTaskId(id), o.failed);
      console.log(`${id.toUpperCase()}: ${o.failed ? 'recorded as failed (orca trust shows it), off your list' : 'checked, off your list'}`);
    });
}
