// `orca intake`: what autonomous intake did with new tracker work assigned to
// you (docs/intake.md): started tasks, drafts waiting for your OK, questions
// ready to send, items that are yours. Orca never posts to a tracker.

import type { Command } from 'commander';
import { approveIntake, dismissIntake, runIntake, startIntake } from '../../actions/intake.ts';
import { getIntake, type IntakeItem, listIntake } from '../../db/intake.ts';
import { createContext } from '../../scheduler/context.ts';
import { syncBrain } from '../../scheduler/intake-step.ts';
import { copyToClipboard } from '../../panel/actions.ts';
import { c, printJson } from '../output.ts';

const parseId = (raw: string) => {
  const n = Number(raw.replace(/^I/i, ''));
  if (!Number.isInteger(n) || n < 1) throw new Error(`not an intake id: ${raw} (like I3)`);
  return n;
};

function show(items: IntakeItem[]): void {
  const groups: [string, IntakeItem[]][] = [
    ['Started', items.filter((i) => i.outcome === 'started')],
    ['Waiting for your OK', items.filter((i) => i.outcome === 'draft' && i.status === 'open')],
    ['Ask', items.filter((i) => i.outcome === 'ask' && i.status === 'open')],
    ['Yours', items.filter((i) => i.outcome === 'yours')],
  ];
  if (!items.length) return console.log(c.dim('nothing new'));
  for (const [title, list] of groups) {
    if (!list.length) continue;
    console.log(c.bold(`\n${title}`));
    for (const i of list) {
      const why = (JSON.parse(i.reasons) as string[]).filter(Boolean).join('; ');
      const head = `  I${i.id}  ${i.source} ${i.itemId}  ${i.title}${i.project ? c.dim(` (${i.project})`) : ''}`;
      console.log(i.taskId ? `${head}  → T${i.taskId}` : head);
      if (i.question) console.log(c.yellow(`        question: ${i.question.replace(/\n/g, ' ')}`));
      if (why) console.log(c.dim(`        ${why}`));
    }
  }
  console.log(c.dim('\norca intake show I<n> · approve I<n> (create the drafted task) · start I<n> [answers] (skip the question) · dismiss I<n> (yours / sent the question)'));
}

export function registerIntakeCommands(program: Command): void {
  const intake = program.command('intake').description('what intake did with new tracker work assigned to you (docs/intake.md)');
  intake
    .command('list', { isDefault: true })
    .description('started tasks, drafts waiting for your OK, questions to send, items that are yours')
    .option('--days <n>', 'look back this many days', '1')
    .option('--json', 'JSON output')
    .action((o: { days: string; json?: boolean }) => {
      const ctx = createContext();
      const items = listIntake(ctx.db, { since: new Date(Date.now() - Number(o.days) * 86_400_000).toISOString() });
      const open = listIntake(ctx.db, { openOnly: true }).filter((i) => !items.some((x) => x.id === i.id));
      if (o.json) return printJson([...items, ...open]);
      show([...items, ...open]);
    });
  intake
    .command('show <id>')
    .description('the full task draft or question')
    .option('--copy', 'copy the question to the clipboard')
    .action((raw: string, o: { copy?: boolean }) => {
      const i = getIntake(createContext().db, parseId(raw));
      console.log(`${c.bold(`I${i.id}`)} ${i.source} ${i.itemId} ${i.title}\n${i.url}\n${c.dim(`${i.outcome}, ${i.status}`)}`);
      if (i.question) console.log(`\n${i.question}`);
      if (i.draftJson) console.log(`\n${JSON.stringify(JSON.parse(i.draftJson), null, 2)}`);
      if (o.copy && i.question) console.log(copyToClipboard(i.question) ? c.green('question copied') : c.yellow('copy failed'));
    });
  intake
    .command('approve <id>')
    .description('create the drafted task')
    .action((raw: string) => console.log(c.green(`T${approveIntake(createContext(), parseId(raw))} created`)));
  intake
    .command('start <id> [answers...]')
    .description('start it without asking: orca writes the task with your answers (none: the agent picks the sensible reading)')
    .action(async (raw: string, answers: string[]) => console.log(c.green(`T${await startIntake(createContext(), parseId(raw), answers.join(' '))} created`)));
  intake
    .command('dismiss <id>')
    .description("you'll handle it yourself, or you sent the question")
    .action((raw: string) => {
      dismissIntake(createContext(), parseId(raw));
      console.log('dismissed');
    });
  intake
    .command('run')
    .description('sync brain (intake.brain_sync) and run one intake pass now')
    .action(async () => {
      const ctx = createContext();
      const err = await syncBrain(ctx);
      if (err) console.log(c.yellow(`brain sync failed: ${err} (using what brain has)`));
      show(await runIntake(ctx));
    });
}
