// `orca preview T<id>`: see a task's work in your browser at the project's
// usual local URL. Your local site (Laravel Herd) serves the main checkout;
// a preview re-links the same site name to the task's worktree, so the URL,
// cookies (SESSION_DOMAIN), HTTPS and links from other local sites keep
// working, and git is not touched: the agent can keep working meanwhile.
// `orca preview --off` links the site back to your main checkout. One
// preview per project.
//
// Orca only ever re-links a site that serves this project (its repository
// or one of its task worktrees), and points it back before a previewed
// worktree is removed (clean, cleanup, move-to-main). Worktrees share your
// dev database (same .env); front-end assets are the copy made when the
// worktree was created, so we say when the task changed front-end files.

import { existsSync } from 'node:fs';
import { recordEvent } from '../db/events.ts';
import { clearPreview, getPreview, listPreviews, type Preview, previewOfTask, setPreview } from '../db/previews.ts';
import { getTask, listTasks } from '../db/tasks.ts';
import { type OrcaContext, projectForTask } from '../scheduler/context.ts';
import type { ProjectConfig } from '../config/project-config.ts';
import { gitTry } from '../workspace/git.ts';
import { loadProject } from './projects.ts';
import { herdBinary, type HerdSite, linkSite, listSites, samePath } from '../workspace/herd.ts';

export interface PreviewResult {
  url: string;
  site: string;
  path: string;
  /** Things to know: an earlier preview replaced, front-end files changed, HTTPS lost. */
  notes: string[];
}

function herd(ctx: OrcaContext): string {
  const bin = herdBinary(ctx.settings.preview.herd);
  if (!bin) throw new Error('Laravel Herd not found; install it, or set preview.herd in ~/.orca/settings.yaml');
  return bin;
}

/** The project's site: the configured name, else the one serving its repository or one of its task worktrees. */
function projectSite(ctx: OrcaContext, bin: string, projectId: number, cfg: ProjectConfig): HerdSite {
  const sites = listSites(bin);
  const ours = (s: HerdSite) =>
    samePath(s.path, cfg.repository) || listTasks(ctx.db, { projectId }).some((t) => t.workspacePath && samePath(s.path, t.workspacePath));
  if (cfg.preview.site) {
    const s = sites.find((x) => x.site === cfg.preview.site);
    if (!s) throw new Error(`Herd has no linked site "${cfg.preview.site}" (preview.site in ${cfg.name}'s config)`);
    if (!ours(s)) throw new Error(`site ${s.url} serves ${s.path}, not ${cfg.name}; orca leaves it alone`);
    return s;
  }
  const s = sites.find(ours);
  if (!s) throw new Error(`no Herd site serves ${cfg.repository}; link it once (cd there && herd link --secure <name>), or set preview.site in ${cfg.name}'s config`);
  return s;
}

/** The project's local site URL (e.g. https://acme.test), or null without Herd or a linked site. Never throws. */
export function siteUrlFor(ctx: OrcaContext, task: { projectId: number; baseBranch: string | null }): string | null {
  try {
    const bin = herdBinary(ctx.settings.preview.herd);
    if (!bin) return null;
    const { cfg } = projectForTask(ctx, task as Parameters<typeof projectForTask>[1]);
    return projectSite(ctx, bin, task.projectId, cfg).url;
  } catch {
    return null;
  }
}

/** Re-links and checks the result; returns a note if HTTPS was lost. */
function relink(bin: string, site: HerdSite, dir: string): string[] {
  linkSite(bin, site.site, dir);
  const now = listSites(bin).find((s) => s.site === site.site);
  if (!now || !samePath(now.path, dir)) throw new Error(`herd link did not point ${site.url} at ${dir}`);
  return site.secured && !now.secured ? [`${site.url} lost HTTPS; run: herd secure ${site.site}`] : [];
}

/** Front-end files the task changed: public/build in the worktree predates them. */
function frontEndChanges(ws: string, base: string | null): string[] {
  const changed = [gitTry(ws, ['diff', '--name-only', base ?? 'HEAD']) ?? '', gitTry(ws, ['ls-files', '--others', '--exclude-standard']) ?? '']
    .join('\n')
    .split('\n')
    .filter(Boolean);
  return changed.filter((f) => /\.(vue|jsx?|tsx?|css|scss|sass)$/.test(f) || /(^|\/)(package(-lock)?\.json|vite\.config\.\w+|tailwind\.config\.\w+)$/.test(f));
}

/** Serves the project's site from T<id>'s worktree (replacing another task's preview). */
export function startPreview(ctx: OrcaContext, id: number, opts: { auto?: boolean } = {}): PreviewResult {
  const task = getTask(ctx.db, id);
  const { cfg } = projectForTask(ctx, task);
  const ws = task.workspacePath;
  if (!ws || !existsSync(ws)) throw new Error(`T${id} has no worktree to preview`);
  const bin = herd(ctx);
  const site = projectSite(ctx, bin, task.projectId, cfg);
  if (samePath(ws, cfg.repository)) throw new Error(`T${id} works in your main checkout: it is already at ${site.url}`);
  const before = getPreview(ctx.db, task.projectId);
  if (before?.taskId === id && samePath(site.path, ws)) return { url: site.url, site: site.site, path: ws, notes: ['already previewing'] };
  const notes = relink(bin, site, ws);
  if (before && before.taskId !== id) notes.unshift(`T${before.taskId} is no longer previewed`);
  const front = frontEndChanges(ws, task.baseCommit);
  if (front.length) notes.push(`front-end files changed (${front.slice(0, 3).join(', ')}${front.length > 3 ? ', …' : ''}): rebuild in the worktree (npm run build) to see them`);
  setPreview(ctx.db, { projectId: task.projectId, taskId: id, site: site.site, url: site.url, homePath: before?.homePath ?? cfg.repository, auto: opts.auto });
  recordEvent(ctx.db, 'preview.started', { taskId: id, payload: { site: site.site, url: site.url, path: ws, auto: Boolean(opts.auto) } });
  return { url: site.url, site: site.site, path: ws, notes };
}

/** Links the project's site back to your main checkout. */
export function stopPreview(ctx: OrcaContext, projectId: number): { url: string; path: string; notes: string[] } {
  const p = getPreview(ctx.db, projectId);
  if (!p) throw new Error('nothing is being previewed for this project');
  const bin = herd(ctx);
  const site = listSites(bin).find((s) => s.site === p.site);
  if (!site) {
    clearPreview(ctx.db, projectId);
    return { url: p.url, path: p.homePath, notes: [`Herd no longer has site ${p.site}; nothing to switch back`] };
  }
  const notes = samePath(site.path, p.homePath) ? [] : relink(bin, site, p.homePath);
  clearPreview(ctx.db, projectId);
  recordEvent(ctx.db, 'preview.stopped', { taskId: p.taskId, payload: { site: p.site, path: p.homePath } });
  return { url: p.url, path: p.homePath, notes };
}

/**
 * Before a task folder is removed or moved (clean, task delete, janitor,
 * move-to-main, orphan removal): every Herd site serving it goes back to
 * the project's main checkout. First the preview orca recorded; then, as a
 * safety net, any other site Herd says points there (linked by hand, or a
 * record lost). Throws if Herd refuses, so the folder is not removed under
 * a live site. No Herd installed, or its list unreadable: nothing to do.
 */
export function releaseSitesFrom(ctx: OrcaContext, folder: string, repository: string, taskId: number | null): string[] {
  if (samePath(folder, repository)) return []; // the main checkout itself: the site belongs there
  const notes: string[] = [];
  const recorded = taskId !== null ? previewOfTask(ctx.db, taskId) : null;
  if (recorded) notes.push(`${stopPreview(ctx, recorded.projectId).url} serves your checkout again`);
  const bin = herdBinary(ctx.settings.preview.herd);
  if (!bin || !existsSync(folder)) return notes;
  let sites: HerdSite[];
  try {
    sites = listSites(bin);
  } catch {
    return notes;
  }
  for (const site of sites.filter((s) => samePath(s.path, folder))) {
    notes.push(...relink(bin, site, repository), `${site.url} serves your checkout again`);
    recordEvent(ctx.db, 'preview.stopped', { taskId: taskId ?? undefined, payload: { site: site.site, path: repository, reason: 'folder removed' } });
  }
  // Forget previews of this folder (or of a site we just pointed back).
  const moved = new Set(sites.filter((x) => samePath(x.path, folder)).map((x) => x.site));
  for (const p of listPreviews(ctx.db)) {
    const t = getTask(ctx.db, p.taskId);
    if (moved.has(p.site) || (t.workspacePath && samePath(t.workspacePath, folder))) clearPreview(ctx.db, p.projectId);
  }
  return notes;
}

/** `-p name`, or the only project with a preview. */
export function previewProjectId(ctx: OrcaContext, project?: string): number {
  if (project) return loadProject(ctx, project).row.id;
  const all = listPreviews(ctx.db);
  if (all.length === 1) return (all[0] as Preview).projectId;
  throw new Error(all.length ? `several previews (${all.map((p) => p.url).join(', ')}); pass -p <project>` : 'nothing is being previewed');
}
