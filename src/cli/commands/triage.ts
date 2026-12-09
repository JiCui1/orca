// `orca triage`: new or changed tracker items assigned to you (from your
// brain store), sorted into delegate / ask / yours / skip with reasons
// (docs/triage.md). Delegating happens in orca chat (a draft you approve);
// here you can mark items you keep or skip.

import type { Command } from 'commander';
import { markTriaged, type TriageDecision, triage } from '../../actions/triage.ts';
import { createContext } from '../../scheduler/context.ts';
import { c, printJson } from '../output.ts';

const LABEL: Record<TriageDecision, string> = { delegate: c.green('DELEGATE'), ask: c.yellow('ASK     '), yours: c.cyan('YOURS   '), skip: c.dim('SKIP    ') };

export function registerTriageCommands(program: Command): void {
  const t = program.command('triage').description('new work assigned to you in Jira, DoneDone and Basecamp (via brain), sorted: delegate, ask, yours, skip');

  t.command('list', { isDefault: true })
    .description('show new or changed items since the last triage')
    .option('--days <n>', 'look back n days instead')
    .option('--all', 'include items you already decided')
    .option('--json', 'machine-readable output')
    .action((o: { days?: string; all?: boolean; json?: boolean }) => {
      const r = triage(createContext(), { days: o.days ? Number(o.days) : undefined, all: o.all });
      if (o.json) return printJson(r);
      console.log(c.dim(`since ${r.since.slice(0, 16)}; brain last synced ${r.brainSyncedAt?.slice(0, 16) ?? 'unknown'}`));
      if (!r.items.length) return console.log('nothing new assigned to you');
      for (const i of r.items) {
        console.log(`${LABEL[i.decision]}  ${c.bold(i.id)}  ${i.title}  ${c.dim(`${i.status} · ${i.project ?? i.brainProject}`)}`);
        console.log(c.dim(`          ${i.reasons.join('; ')}`));
      }
      console.log(c.dim('\nDelegate in orca chat ("triage my tickets"): it drafts the tasks for your OK. Keep or drop items: orca triage mine <id> / skip <id>'));
    });

  for (const decision of ['mine', 'skip'] as const) {
    t.command(`${decision} <items...>`)
      .description(decision === 'mine' ? "you'll do these yourself: don't offer them again until they change" : "not relevant: don't offer them again until they change")
      .action((items: string[]) => {
        const ctx = createContext();
        for (const id of items) markTriaged(ctx, id, decision);
        console.log(`${items.join(', ')}: ${decision}`);
      });
  }
}
