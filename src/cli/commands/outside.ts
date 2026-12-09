// `orca sync`: look at git now for what you did outside orca (pushed,
// merged, committed or edited a task by hand) instead of waiting for the
// scheduler's next pass. Fetches each project's remote; read-only for your work.
// `orca pr <id>`: the task's pull request on Bitbucket (state, reviews, latest
// comments), read from your brain store. Comment text is shown as written: untrusted.

import type { Command } from 'commander';
import { getPullRequest, markPullRequestSeen } from '../../db/pull-requests.ts';
import { draft, type DraftKind } from '../../actions/drafts.ts';
import { copyToClipboard } from '../../panel/actions.ts';
import { getTask } from '../../db/tasks.ts';
import { parseTaskId, taskLabel } from '../../domain/types.ts';
import { createContext } from '../../scheduler/context.ts';
import { prLine } from '../../scheduler/pull-requests.ts';
import { reconcileAll } from '../../scheduler/reconcile.ts';
import { c, printJson } from '../output.ts';

export function registerOutsideCommands(program: Command): void {
  program
    .command('sync')
    .description('look at git (and Bitbucket pull requests) now for tasks you pushed, merged, committed or edited outside orca (changes nothing in your repositories)')
    .option('--no-fetch', 'use what the last fetch saw')
    .action(async (o: { fetch: boolean }) => {
      const { changes, offline, problems } = await reconcileAll(createContext(), { fetch: o.fetch });
      for (const p of offline) console.log(c.yellow(`${p}: could not fetch (offline?); used the last fetch`));
      for (const p of problems) console.log(c.yellow(p));
      if (!changes.length) return console.log('nothing new: orca matches what git shows');
      for (const ch of changes) console.log(`  ${ch}`);
    });

  program
    .command('pr <id>')
    .description("a task's pull request on Bitbucket: state, approvals, change requests, latest comments (marks it seen)")
    .option('--json', 'JSON output')
    .action((raw: string, o: { json?: boolean }) => {
      const ctx = createContext();
      const task = getTask(ctx.db, parseTaskId(raw));
      const rec = getPullRequest(ctx.db, task.id);
      if (rec) markPullRequestSeen(ctx.db, task.id);
      if (o.json) return printJson(rec);
      const id = taskLabel(task.id);
      if (!rec) return console.log(`${id}: no pull request checked yet (orca checks pushed tasks on Bitbucket; orca sync checks now)`);
      const pr = rec.pr;
      console.log(`${c.bold(`${id} ${task.title}`)}\n${prLine(pr)}${pr.title ? c.dim(`  "${pr.title}"`) : ''}`);
      if (pr.url) console.log(pr.url);
      console.log(c.dim(`checked ${rec.checkedAt}`));
      if (pr.comments?.length) {
        console.log(c.bold(`\nLatest comments`) + c.dim(' (as written by their authors)'));
        for (const cm of pr.comments) {
          console.log(`  ${c.bold(cm.author)} ${c.dim(`${cm.at.slice(0, 16).replace('T', ' ')}${cm.path ? `  ${cm.path}${cm.line ? `:${cm.line}` : ''}` : ''}`)}`);
          for (const l of cm.text.split('\n')) console.log(`    ${l}`);
        }
      }
    });

  program
    .command('draft <id> [kind]')
    .description('draft the PR description (pr, default) or the reply for the ticket the task came from (reply): from its commits, review card and ticket, in the style of your past PRs/replies. Orca never posts')
    .option('--regen', 'write it again instead of the saved draft')
    .option('--copy', 'copy it to the clipboard')
    .action(async (raw: string, kind: string | undefined, o: { regen?: boolean; copy?: boolean }) => {
      const k = (kind ?? 'pr') as DraftKind;
      if (k !== 'pr' && k !== 'reply') throw new Error('kind is pr or reply');
      const ctx = createContext();
      const d = await draft(ctx, parseTaskId(raw), k, { regen: o.regen });
      console.log(d.text);
      console.log(c.dim(`\n(${d.by === 'model' ? `drafted by ${ctx.settings.drafts.model}` : 'template'}; ${d.path})`));
      if (o.copy) console.log(copyToClipboard(d.text) ? c.green('copied') : c.yellow('copy failed'));
    });
}
