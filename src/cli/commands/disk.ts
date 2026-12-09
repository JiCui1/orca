// `orca disk`: what orca keeps on disk and when it goes away.

import { spawnSync } from 'node:child_process';
import type { Command } from 'commander';
import { createContext, type OrcaContext } from '../../scheduler/context.ts';
import { runJanitor } from '../../scheduler/janitor.ts';
import { logFolders, workspaceFolders } from '../disk.ts';
import { ago, c, printJson, table } from '../output.ts';

/** Size in MB as `du` reports it (APFS clones are counted in full although they share blocks). */
function sizeMb(paths: string[]): number {
  if (!paths.length) return 0;
  const r = spawnSync('du', ['-sk', ...paths], { encoding: 'utf8' });
  return Math.round(r.stdout.split('\n').reduce((sum, l) => sum + (Number(l.split('\t')[0]) || 0), 0) / 1024);
}

function autoRemoval(ctx: OrcaContext, status: string | null, updatedAt: string | null): string {
  const c = ctx.settings.cleanup;
  const hours = status === 'PUSHED' ? c.remove_pushed_after_hours : status === 'CANCELED' || status === 'FAILED' ? c.remove_abandoned_after_days * 24 : 0;
  if (!hours || !updatedAt) return status && ['PUSHED', 'CANCELED', 'FAILED'].includes(status) ? 'never (disabled)' : 'when finished';
  const left = Date.parse(updatedAt) + hours * 3_600_000 - Date.now();
  return left <= 0 ? 'next janitor run' : `in ${Math.ceil(left / 3_600_000)}h`;
}

export function registerDiskCommands(program: Command): void {
  program
    .command('disk')
    .description('disk used by task worktrees and logs, and when each is cleaned up')
    .option('--sizes', 'measure sizes (slower; clones of vendor/node_modules count in full)')
    .option('--janitor', 'run the automatic cleanup now instead of waiting for the scheduler')
    .option('--json', 'machine-readable output')
    .action((o: { sizes?: boolean; janitor?: boolean; json?: boolean }) => {
      const ctx = createContext();
      if (o.janitor) {
        const r = runJanitor(ctx);
        console.log(`removed worktrees: ${r.removedWorktrees.map((id) => `T${id}`).join(', ') || '-'}; logs: ${r.removedLogs.map((id) => `T${id}`).join(', ') || '-'}`);
        for (const e of r.errors) console.log(c.yellow(e));
      }
      const { owned, orphans } = workspaceFolders(ctx);
      const logs = logFolders(ctx);
      const rows = owned.map((w) => ({ ...w, removal: autoRemoval(ctx, w.status, w.updatedAt), mb: o.sizes ? sizeMb([w.path]) : null }));
      if (o.json) return printJson({ worktrees: rows, orphans, logsMb: o.sizes ? sizeMb(logs) : null });
      if (rows.length) {
        console.log(table(['TASK', 'STATUS', 'IDLE', 'AUTO-REMOVED', ...(o.sizes ? ['MB'] : []), 'PATH'], rows.map((r) => [r.task ?? '', r.status ?? '', ago(r.updatedAt), r.removal, ...(o.sizes ? [String(r.mb)] : []), r.path])));
      } else console.log(c.dim('no task worktrees'));
      if (orphans.length) {
        console.log(c.yellow(`\n${orphans.length} worktree folders no task owns (remove with: orca clean --orphans):`));
        for (const x of orphans) console.log(`  ${x.path}`);
      }
      console.log(c.dim(`\nlogs: ${logs.length} tasks${o.sizes ? `, ${sizeMb(logs)} MB` : ''} (kept ${ctx.settings.cleanup.keep_logs_days} days after a task finishes)`));
    });
}
