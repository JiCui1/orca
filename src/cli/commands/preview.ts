// `orca preview`: serve a project's local site (Laravel Herd) from a task's
// worktree, and back. Human-only (it changes your local web server).

import type { Command } from 'commander';
import { previewProjectId, startPreview, stopPreview } from '../../actions/preview.ts';
import { getProject } from '../../db/projects.ts';
import { listPreviews } from '../../db/previews.ts';
import { parseTaskId, taskLabel } from '../../domain/types.ts';
import { createContext } from '../../scheduler/context.ts';
import { c } from '../output.ts';

export function registerPreviewCommands(program: Command): void {
  program
    .command('preview [id]')
    .description("see a task's worktree at the project's usual local URL (Herd); --off switches back to your checkout")
    .option('--off', 'serve your main checkout again')
    .option('-p, --project <name>', 'with --off: which project (when several are previewed)')
    .action((id: string | undefined, o: { off?: boolean; project?: string }) => {
      const ctx = createContext();
      if (o.off) {
        const r = stopPreview(ctx, previewProjectId(ctx, o.project));
        console.log(`${r.url} serves your checkout again (${r.path})`);
        for (const n of r.notes) console.log(c.yellow(`note: ${n}`));
        return;
      }
      if (!id) {
        const all = listPreviews(ctx.db);
        if (!all.length) return console.log('nothing is being previewed; orca preview T<id> to start');
        for (const p of all) console.log(`${p.url}  ${taskLabel(p.taskId)}  (${getProject(ctx.db, p.projectId).name}; back: orca preview --off -p ${getProject(ctx.db, p.projectId).name})`);
        return;
      }
      const r = startPreview(ctx, parseTaskId(id));
      console.log(`${r.url} now serves ${taskLabel(parseTaskId(id))} (${r.path})`);
      for (const n of r.notes) console.log(c.yellow(`note: ${n}`));
      console.log(c.dim('back to your checkout: orca preview --off'));
    });
}
