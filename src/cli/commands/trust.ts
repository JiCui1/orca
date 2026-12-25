// `orca trust [-p project]`: the track record (docs/verification.md, step 5):
// per verdict, what you did with the task afterwards, how often "verified"
// was right, and suggestions for more freedom backed by that record. Orca
// never applies them itself. Read-only.

import type { Command } from 'commander';
import { allTrackRecords, type TrackRecord, trackRecord } from '../../actions/track-record.ts';
import { createContext } from '../../scheduler/context.ts';
import { VERDICT_WORDS, type Verdict } from '../../verification/evidence.ts';
import { c, printJson, table } from '../output.ts';

function print(r: TrackRecord): void {
  const { right, of } = r.verifiedRight;
  console.log(`${c.bold(r.project)}  ${of ? `verified held up ${right}/${of}` : c.dim('no verified tasks settled yet')}`);
  if (r.verdicts.length) {
    const t = table(
      ['VERDICT', 'DECIDED', 'ACCEPTED AS IS', 'YOU EDITED', 'REJECTED', 'CANCELED'],
      r.verdicts.map((v) => [VERDICT_WORDS[v.verdict as Verdict] ?? v.verdict, String(v.decisions), String(v.asIs), String(v.edited), String(v.rejected), String(v.canceled)]),
    );
    console.log(t.replace(/^/gm, '  '));
  }
  const o = r.outcomes;
  if (o.decisions) {
    const rates = (rs: { label: string; of: number; held: number }[]) => rs.map((x) => `${x.label} ${x.held}/${x.of}`).join(' · ');
    console.log(`  held up   ${rates(o.verdicts) || c.dim('nothing settled yet')}${o.pending ? c.dim(` (${o.pending} finished by orca, pending a week)`) : ''}`);
    if (o.confidence.length) console.log(`  reviewer  ${rates(o.confidence)}`);
    if (o.planConfidence.length) console.log(`  plan rev. ${rates(o.planConfidence)}`);
    for (const m of o.misses.slice(0, 5)) console.log(`  ${c.yellow('missed')}    ${m.task} (${m.verdict}${m.confidence !== null ? `, ${m.confidence}/100` : ''}): ${m.why.join('; ')}`);
  }
  if (r.cancelReasons.length) console.log(`  canceled because: ${r.cancelReasons.map((x) => `${x.reason.replace(/_/g, ' ')} ${x.count}`).join(', ')}`);
  for (const s of r.suggestions) {
    const mark = s.kind === 'freedom' ? c.green('suggest') : s.kind === 'warn' ? c.yellow('warning') : c.dim('note   ');
    console.log(`  ${mark}  ${s.text}`);
  }
  console.log('');
}

export function registerTrustCommands(program: Command): void {
  program
    .command('trust')
    .description('track record: how often each evidence verdict held up when you decided, and what more freedom that record supports')
    .option('-p, --project <name>', 'only this project')
    .option('--json', 'machine-readable output')
    .action((o: { project?: string; json?: boolean }) => {
      const ctx = createContext();
      const records = o.project ? [trackRecord(ctx, o.project)] : allTrackRecords(ctx).filter((r) => r.verdicts.length || r.suggestions.some((s) => s.kind !== 'info'));
      if (o.json) return printJson(records);
      if (!records.length) return console.log('no decisions on tasks with evidence yet: the track record starts with tasks that reach review from now on');
      records.forEach(print);
    });
}
