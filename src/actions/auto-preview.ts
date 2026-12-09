// Automatic preview (docs/preview.md): when a task reaches review, its work
// is already on the project's local site, so "Try it" on the review card is
// one click. Tasks in your main checkout are there anyway. A worktree task is
// previewed only when:
//   - the project allows it (preview.auto, default on) and has a Herd site
//   - no preview you started is on (orca replaces only its own)
//   - your main checkout is clean and not holding a task (you aren't using
//     the site for your own work right now)
// It ends by itself once the task is committed, done, canceled or cleaned up.

import { recordEvent } from '../db/events.ts';
import { getPreview, listPreviews } from '../db/previews.ts';
import { getTask, listTasks } from '../db/tasks.ts';
import { herdBinary, samePath } from '../workspace/herd.ts';
import { statusPorcelain } from '../workspace/git.ts';
import { type OrcaContext, projectForTask } from '../scheduler/context.ts';
import { startPreview, stopPreview } from './preview.ts';

/** Previews T<id> if it's worth it and safe; returns the URL, or why not (for the event log). */
export function autoPreview(ctx: OrcaContext, id: number): { url: string } | { skipped: string } {
  const task = getTask(ctx.db, id);
  const { cfg } = projectForTask(ctx, task);
  const ws = task.workspacePath;
  const skip = (why: string) => ({ skipped: why });
  if (!cfg.preview.auto) return skip('preview.auto is off');
  if (!ws || samePath(ws, cfg.repository)) return skip('works in your main checkout (already on the site)');
  if (!herdBinary(ctx.settings.preview.herd)) return skip('no Herd');
  const current = getPreview(ctx.db, task.projectId);
  if (current && !current.auto && current.taskId !== id) return skip(`you are previewing T${current.taskId}`);
  if (listTasks(ctx.db, { projectId: task.projectId }).some((t) => t.id !== id && t.workspacePath && samePath(t.workspacePath, cfg.repository))) return skip('a task holds your main checkout');
  if (statusPorcelain(cfg.repository) !== '') return skip('your main checkout has uncommitted changes (you may be using the site)');
  try {
    const r = startPreview(ctx, id, { auto: true });
    return { url: r.url };
  } catch (err) {
    return skip(err instanceof Error ? err.message : String(err));
  }
}

const OVER = new Set(['COMMITTED', 'PUSHED', 'DONE', 'CANCELED', 'FAILED', 'CONTINUED']);

/** Ends orca's own previews whose task is finished (each scheduler tick; only DB reads unless one ends). */
export function endAutoPreviews(ctx: OrcaContext): void {
  for (const p of listPreviews(ctx.db)) {
    if (!p.auto || !OVER.has(getTask(ctx.db, p.taskId).status)) continue;
    try {
      stopPreview(ctx, p.projectId);
      recordEvent(ctx.db, 'preview.auto_ended', { taskId: p.taskId, payload: { site: p.site } });
    } catch {
      // Herd gone or the site changed: leave it for orca preview --off
    }
  }
}
