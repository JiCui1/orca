// `orca playbook`: your playbook per project (docs/playbook.md): show it,
// draft one from the repository's history, and accept or dismiss the
// lessons orca proposes from your rejections and edits.

import type { Command } from 'commander';
import { existsSync } from 'node:fs';
import { acceptLesson, dismissLesson, draftPlaybook, proposedLessons } from '../../actions/playbook.ts';
import { loadProject } from '../../actions/projects.ts';
import { playbookPath, readPlaybook, SECTIONS } from '../../config/playbook.ts';
import { createContext } from '../../scheduler/context.ts';
import { c, printJson } from '../output.ts';

const lessonId = (s: string): number => {
  const n = Number(s.replace(/^L/i, ''));
  if (!Number.isInteger(n) || n <= 0) throw new Error(`not a lesson id: ${s} (e.g. L3)`);
  return n;
};

export function registerPlaybookCommands(program: Command): void {
  const pb = program.command('playbook').description('your playbook per project: how you work, rules for agents, what never to delegate, lessons');

  pb.command('show <project>', { isDefault: true })
    .description('show the playbook and the lessons waiting for you')
    .option('--json', 'machine-readable output')
    .action((project: string, o: { json?: boolean }) => {
      const ctx = createContext();
      const { row, cfg } = loadProject(ctx, project);
      const path = playbookPath(ctx.paths, cfg.name);
      const book = readPlaybook(ctx.paths, cfg.name);
      const lessons = proposedLessons(ctx, row.id);
      if (o.json) return printJson({ path, exists: existsSync(path), sections: book, proposedLessons: lessons });
      if (!book) console.log(`${cfg.name} has no playbook yet: orca playbook draft ${cfg.name} writes a first draft from its history`);
      else {
        console.log(c.dim(path));
        for (const s of SECTIONS) {
          console.log(c.bold(`\n${s}`));
          console.log(book[s].length ? book[s].map((x) => `  - ${x}`).join('\n') : c.dim('  (empty)'));
        }
      }
      if (lessons.length) {
        console.log(c.bold('\nProposed lessons') + c.dim(' (orca playbook accept L<n> [--text "..."] / dismiss L<n>)'));
        for (const l of lessons) console.log(`  L${l.id}  ${c.dim(l.source)}  ${l.text}`);
      }
    });

  pb.command('draft <project>')
    .description('write a first draft from the repository history (never overwrites: an existing playbook gets a .draft.md next to it)')
    .action((project: string) => {
      const r = draftPlaybook(createContext(), project);
      console.log(`${r.draft ? 'draft written next to your playbook' : 'playbook drafted'}: ${r.path}\nEdit it: it's yours. Lines in <!-- --> are ignored.`);
    });

  pb.command('lessons')
    .description('lessons orca proposed from rejected or edited tasks, waiting for you')
    .option('-p, --project <name>', 'only this project')
    .action((o: { project?: string }) => {
      const ctx = createContext();
      const lessons = proposedLessons(ctx, o.project ? loadProject(ctx, o.project).row.id : undefined);
      if (!lessons.length) return console.log('no proposed lessons');
      for (const l of lessons) console.log(`  L${l.id}  ${c.dim(l.source)}  ${l.text}`);
    });

  pb.command('accept <lesson>')
    .description("add a proposed lesson to the project's playbook (Lessons), optionally in your own words")
    .option('-t, --text <words>', 'the lesson as you want it written')
    .action((id: string, o: { text?: string }) => {
      const r = acceptLesson(createContext(), lessonId(id), o.text);
      console.log(`${c.green('added')} to ${r.project}'s playbook: ${r.text}`);
    });

  pb.command('dismiss <lesson>')
    .description('drop a proposed lesson')
    .action((id: string) => {
      dismissLesson(createContext(), lessonId(id));
      console.log('dismissed');
    });
}
