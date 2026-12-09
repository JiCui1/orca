// `orca sessions [words]` and `orca sessions show <id>`: earlier Claude Code
// sessions run outside orca in registered projects (read-only).

import type { Command } from 'commander';
import { createContext } from '../../scheduler/context.ts';
import { ago, c, printJson, table } from '../output.ts';
import { findSessions, sessionView } from '../sessions.ts';

export function registerSessionCommands(program: Command): void {
  const sessions = program
    .command('sessions')
    .description('earlier Claude Code sessions in your projects (outside orca), newest first')
    .argument('[words...]', 'every word must match the title, prompts, branch or changed files')
    .option('-p, --project <name>', 'project name or alias')
    .option('--days <n>', 'only sessions active in the last n days')
    .option('-n, --limit <n>', 'max results', '15')
    .option('--json', 'machine-readable output')
    .action((words: string[], o: { project?: string; days?: string; limit: string; json?: boolean }) => {
      const found = findSessions(createContext(), { project: o.project, text: words.join(' '), days: o.days ? Number(o.days) : undefined, limit: Number(o.limit) });
      if (o.json) return printJson(found);
      if (!found.length) return console.log(c.dim('no matching sessions'));
      console.log(
        table(
          ['ID', 'PROJECT', 'AGE', 'BRANCH', 'TITLE'],
          found.map((s) => [s.id.slice(0, 8), s.project, ago(s.updatedAt), (s.branch ?? '-').slice(0, 30), (s.title ?? s.prompts[0] ?? '').slice(0, 60)]),
        ),
      );
      console.log(c.dim('details: orca sessions show <id>   (the first 8 characters are enough)'));
    });

  sessions
    .command('show <id>')
    .description('what a session did, and where its work is now')
    .option('--json', 'machine-readable output')
    .action((id: string, o: { json?: boolean }) => {
      const ctx = createContext();
      const full = id.length === 36 ? id : findSessions(ctx, { limit: 1000 }).find((s) => s.id.startsWith(id))?.id;
      if (!full) throw new Error(`no session starting with ${id}`);
      const s = sessionView(ctx, full);
      if (o.json) return printJson(s);
      console.log(c.bold(`${s.title ?? s.id}`));
      console.log(`project   ${s.project}    branch ${s.branch ?? '-'}    last active ${ago(s.updatedAt)} ago`);
      if (s.filesChanged.length) console.log(`changed   ${s.filesChanged.slice(0, 12).join(', ')}${s.filesChanged.length > 12 ? ', …' : ''}`);
      console.log(`work      ${s.work.advice}`);
      console.log(`resume    ${c.dim(s.resume)}`);
      console.log(c.bold('\nYou asked:'));
      for (const p of s.prompts.slice(-8)) console.log(`- ${p.split('\n')[0]?.slice(0, 160)}`);
      const last = s.lastReplies.at(-1);
      if (last) console.log(`${c.bold('\nWhere it stopped:')}\n${last.slice(0, 800)}`);
    });
}
