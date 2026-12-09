// `orca commit`, `orca push`, `orca move-to-main`, `orca clean`. Human-driven only: you write the
// commit message, you confirm the branch name and remote before pushing.

import type { Command } from 'commander';
import { cleanTask, cleanupBlockers, removeOrphan } from '../../actions/cleanup.ts';
import { workspaceFolders } from '../disk.ts';
import { moveToMainCheckout, planMoveToMain } from '../../actions/move-to-main.ts';
import { commitTask, planPush, pushTask, suggestBranch } from '../../actions/review.ts';
import { finishTask, mergeTask } from '../../actions/merge.ts';
import { runFinishAfter } from '../../actions/auto-finish.ts';
import { projectForTask } from '../../scheduler/context.ts';
import { getTask } from '../../db/tasks.ts';
import { parseTaskId } from '../../domain/types.ts';
import { createContext } from '../../scheduler/context.ts';
import { ask, c, confirm } from '../output.ts';

export function registerGitCommands(program: Command): void {
  program
    .command('commit <id>')
    .description('commit verified work with your message')
    .option('-m, --message <text>', 'commit message (prompted if omitted)')
    .option('--force', 'commit even if files changed after verification')
    .action(async (id: string, o: { message?: string; force?: boolean }) => {
      const ctx = createContext();
      if (getTask(ctx.db, parseTaskId(id)).verificationSkipped) console.log(c.yellow('note: tests were skipped for this task (orca skip-verify)'));
      const message = o.message ?? (await ask('Commit message: '));
      const sha = commitTask(ctx, parseTaskId(id), message, { force: o.force });
      console.log(`${c.green('committed')} ${sha.slice(0, 10)}. Next: orca push ${id.toUpperCase()}`);
    });

  program
    .command('finish <id>')
    .description('personal projects, after your review: commit (drafted message), get it into the base branch (push, or merge its branch), run finish.after')
    .option('-m, --message <text>', 'commit message (default: drafted from the work)')
    .action(async (id: string, o: { message?: string }) => {
      const ctx = createContext();
      const taskId = parseTaskId(id);
      const r = await finishTask(ctx, taskId, { message: o.message });
      for (const line of [...r.done, ...(await runFinishAfter(ctx, taskId, projectForTask(ctx, getTask(ctx.db, taskId)).cfg))]) console.log(`${c.green('✓')} ${line}`);
    });

  program
    .command('merge <id>')
    .description("personal projects: commit if needed, merge the task's branch into the base branch (merge commit), push it, run finish.after")
    .option('-m, --message <text>', 'commit message when not committed yet (default: drafted from the work)')
    .action(async (id: string, o: { message?: string }) => {
      const ctx = createContext();
      const taskId = parseTaskId(id);
      const r = await mergeTask(ctx, taskId, { message: o.message });
      for (const line of [...r.done, ...(await runFinishAfter(ctx, taskId, projectForTask(ctx, getTask(ctx.db, taskId)).cfg))]) console.log(`${c.green('✓')} ${line}`);
    });

  program
    .command('push <id>')
    .description('push the committed branch after you confirm its name and remote')
    .option('-b, --branch <name>', 'remote branch name (default: suggested)')
    .option('--yes', 'skip the prompt (requires --branch)')
    .action(async (id: string, o: { branch?: string; yes?: boolean }) => {
      const ctx = createContext();
      const taskId = parseTaskId(id);
      if (o.yes && !o.branch) throw new Error('--yes requires an explicit --branch');
      const branch = o.branch ?? (await ask('Branch name: ', suggestBranch(ctx, taskId)));
      const plan = planPush(ctx, taskId, branch);
      const note = plan.updatesExisting ? c.yellow(' (existing branch: adds your commit on top, never overwrites)') : '';
      console.log(`push ${plan.sha.slice(0, 10)} -> ${c.bold(`${plan.remote}/${plan.branch}`)}${note}  ${c.dim(plan.remoteUrl ?? '')}`);
      if (!o.yes && !(await confirm('Push?'))) return console.log('not pushed');
      const r = pushTask(ctx, taskId, plan);
      console.log(`${c.green('pushed')} ${plan.remote}/${plan.branch}`);
      if (r.mainCheckout) console.log(c.dim(r.mainCheckout));
    });

  program
    .command('move-to-main <id>')
    .description("move a task from its worktree into your main checkout (e.g. to see it on your local site)")
    .option('--yes', 'skip the question')
    .action(async (id: string, o: { yes?: boolean }) => {
      const ctx = createContext();
      const taskId = parseTaskId(id);
      const plan = planMoveToMain(ctx, taskId);
      console.log(`${plan.repo}: ${plan.home} -> ${c.bold(plan.branch)}, with ${id.toUpperCase()}'s changes (uncommitted, as in ${plan.from})`);
      if (!o.yes && !(await confirm('Move it?'))) return console.log('not moved');
      const r = moveToMainCheckout(ctx, taskId);
      console.log(`${c.green('moved')}: ${id.toUpperCase()} now works in ${r.repo} on ${r.branch}; it goes back to ${r.home} when you push${r.patch ? c.dim(` (backup: ${r.patch})`) : ''}`);
    });

  program
    .command('clean [id]')
    .description('remove a finished task worktree (changes are saved as logs/T<id>/final.patch first)')
    .option('--force', 'also discard uncommitted changes (asks first)')
    .option('--delete-branch', 'also delete the local orca/T<id> branch')
    .option('--orphans', 'remove worktree folders that no task owns (see orca disk)')
    .action(async (id: string | undefined, o: { force?: boolean; deleteBranch?: boolean; orphans?: boolean }) => {
      const ctx = createContext();
      if (o.orphans) {
        const { orphans } = workspaceFolders(ctx);
        if (!orphans.length) return console.log('no orphaned worktree folders');
        for (const x of orphans) console.log(`  ${x.path}`);
        if (!(await confirm(`Delete these ${orphans.length} folders?`))) return console.log('kept');
        for (const x of orphans) removeOrphan(ctx, x.path);
        return console.log(`removed ${orphans.length}`);
      }
      if (!id) throw new Error('give a task id, or --orphans');
      const taskId = parseTaskId(id);
      const b = cleanupBlockers(ctx, taskId);
      if (b.uncommitted && o.force && !(await confirm(c.red('The worktree has uncommitted changes. Delete them?')))) {
        return console.log('kept');
      }
      if (b.unpushed && o.deleteBranch && !(await confirm('The commit was never pushed. Delete the branch anyway?'))) {
        return console.log('kept');
      }
      const res = cleanTask(ctx, taskId, o);
      console.log(`${id.toUpperCase()} worktree removed${res.branchDeleted ? ' and branch deleted' : ''}${res.patch ? c.dim(`; changes saved to ${res.patch}`) : ''}`);
    });
}
