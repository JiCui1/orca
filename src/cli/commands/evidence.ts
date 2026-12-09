// `orca evidence <id>`: the evidence report for a task (docs/verification.md):
// verdict, what to look at, per-criterion evidence, orca's checks, the tests
// that ran, and the agent's own claim (labeled as such). Read-only.

import type { Command } from 'commander';
import { existsSync } from 'node:fs';
import { taskLogDir } from '../../config/paths.ts';
import { getTask } from '../../db/tasks.ts';
import { parseTaskId, taskLabel } from '../../domain/types.ts';
import { createContext } from '../../scheduler/context.ts';
import { type CriterionStatus, type Evidence, evidencePath, readEvidence, VERDICT_WORDS, type Verdict } from '../../verification/evidence.ts';
import type { Severity } from '../../verification/integrity.ts';
import { workingTreeHash } from '../../workspace/git.ts';
import { cardLines } from '../../verification/card.ts';
import { c, printJson } from '../output.ts';

const VERDICT_COLOR: Record<Verdict, (s: string) => string> = { verified: c.green, verified_notes: c.green, needs_eyes: c.yellow, not_done: c.red };
const STATUS: Record<CriterionStatus, string> = { proven: c.green('proven   '), supported: c.green('supported'), unchecked: c.yellow('unchecked'), failed: c.red('failed   ') };
const SEVERITY: Record<Severity, string> = { stop: c.red('stop '), block: c.yellow('block'), warn: c.dim('warn ') };
const TESTS: Record<Evidence['tests']['outcome'], string> = {
  passed: c.green('passed'),
  skipped_by_you: c.yellow('not run (you skipped them)'),
  skipped_at_creation: c.yellow('not run (task created without tests)'),
  not_run: c.yellow('not run'),
};

export function printEvidence(ev: Evidence, stale: boolean): void {
  console.log(`${c.bold(`${taskLabel(ev.taskId)} evidence`)}  ${VERDICT_COLOR[ev.verdict](VERDICT_WORDS[ev.verdict])}  ${c.dim(`tree ${ev.tree.slice(0, 10)}, ${ev.generatedAt}`)}`);
  if (stale) console.log(c.red('The worktree changed since this report: it no longer describes the code there.'));
  if (ev.card) console.log(`\n${cardLines(ev.card).join('\n')}`);
  if (ev.reasons.length) {
    console.log(c.bold(ev.verdict === 'verified_notes' ? '\nNotes' : '\nLook at'));
    for (const r of ev.reasons) console.log(`  - ${r}`);
  }
  console.log(c.bold('\nCriteria'));
  if (!ev.criteria.length) console.log(c.yellow('  (none)'));
  ev.criteria.forEach((cr, i) => console.log(`  ${i + 1}. ${STATUS[cr.status]}  ${cr.text}  ${c.dim(`[${cr.check}${cr.test ? `: ${cr.test}` : ''}] ${cr.evidence}`)}`));
  console.log(c.bold('\nChecks on the change'));
  if (!ev.checks.length) console.log(`  ${c.green('nothing flagged')}`);
  for (const f of ev.checks) {
    console.log(`  ${SEVERITY[f.severity]}  ${f.title}${f.files.length ? c.dim(`  ${f.files.slice(0, 6).join(', ')}${f.files.length > 6 ? ', ...' : ''}`) : ''}`);
    for (const l of f.lines ?? []) console.log(c.dim(`         ${l}`));
  }
  console.log(`\n${c.bold('Tests')}     ${TESTS[ev.tests.outcome]}`);
  for (const t of ev.tests.commands) console.log(c.dim(`  ${t.status} (exit ${t.exitCode ?? '?'})  ${t.command}  ${t.log}`));
  if (ev.tests.flaky?.length) console.log(c.yellow(`  flaky (failed, then passed on re-run): ${ev.tests.flaky.join(', ')}`));
  for (const sk of ev.tests.skipped ?? []) console.log(c.dim(`  not run: ${sk.command} (${sk.reason})`));
  if (ev.proof?.length) {
    console.log(c.bold('\nBefore/after') + c.dim(' (tests on the starting code, then with each criterion\'s new test)'));
    for (const p of ev.proof) {
      const what = p.label === 'baseline' ? 'starting code' : p.label === 'error' ? 'check' : `criterion ${p.label} without the change`;
      console.log(`  ${what}: ${p.outcome}${p.command ? ` (${p.command})` : ''}${p.detail ? c.dim(` ${p.detail}`) : ''}${p.log ? c.dim(`  ${p.log}`) : ''}`);
    }
  }
  if (ev.smoke?.length) {
    console.log(c.bold('\nSmoke checks'));
    for (const s of ev.smoke) {
      const color = s.outcome === 'passed' ? c.green : c.red;
      console.log(`  ${color(s.outcome)}  ${s.name}${s.log ? c.dim(`  ${s.log}`) : ''}`);
      for (const f of s.files) console.log(c.dim(`    attached: ${f}`));
    }
  }
  if (ev.review) {
    const r = ev.review;
    const state = r.outcome === 'done' ? c.green('done') : c.yellow(`${r.outcome}: ${r.detail ?? ''}`);
    console.log(`\n${c.bold('Reviewer')}  ${r.agent === '-' ? '' : `${r.agent} (read-only, a different model)  `}${state}${r.log ? c.dim(`  ${r.log}`) : ''}`);
    for (const it of r.criteria) console.log(c.dim(`  criterion ${it.n}: ${it.verdict}${it.where ? ` at ${it.where}` : ''}${it.why ? `: ${it.why}` : ''}`));
  }
  console.log(`${c.bold('Change')}    ${ev.diff.files.length} files, +${ev.diff.insertions} -${ev.diff.deletions}`);
  if (ev.agentClaim) {
    console.log(c.bold('\nThe agent says') + c.dim(' (its claim, not evidence)'));
    console.log(c.dim(ev.agentClaim.split('\n').slice(0, 15).map((l) => `  ${l}`).join('\n')));
  }
}

export function registerEvidenceCommands(program: Command): void {
  program
    .command('evidence <id>')
    .description('what orca checked for a task and its verdict: verified, needs your eyes (and what to look at), or not done')
    .option('--json', 'machine-readable output')
    .action((id: string, o: { json?: boolean }) => {
      const ctx = createContext();
      const task = getTask(ctx.db, parseTaskId(id));
      const dir = taskLogDir(ctx.paths, task.id);
      const ev = readEvidence(dir);
      if (!ev) return console.log(`${taskLabel(task.id)} has no evidence report yet (written when it reaches review)`);
      const ws = task.workspacePath;
      const stale = Boolean(ws && existsSync(ws) && !task.commitSha && workingTreeHash(ws) !== ev.tree);
      if (o.json) return printJson({ ...ev, stale, report: evidencePath(dir) });
      printEvidence(ev, stale);
    });
}
