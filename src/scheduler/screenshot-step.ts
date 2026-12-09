// Screenshot checks in the evidence run (docs/verification.md,
// "Screenshots"). After the tests pass, for each criterion with check
// "screenshot": make sure the local site serves the task's code (a task in
// your main checkout is there already; a worktree task is put there by
// automatic preview when that's safe, else the check waits for you), rebuild
// frontend assets with the project's own build command when the change
// touched frontend files and no Vite dev server is running, then take the
// screenshot (verification/screenshot.ts) and check the text.

import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { autoPreview } from '../actions/auto-preview.ts';
import { siteUrlFor } from '../actions/preview.ts';
import type { ProjectConfig } from '../config/project-config.ts';
import { taskLogDir } from '../config/paths.ts';
import { previewOfTask } from '../db/previews.ts';
import { updateTask } from '../db/tasks.ts';
import type { Task } from '../domain/types.ts';
import { workspaceEnv } from '../runners/env.ts';
import { runLogged } from '../supervisor/process.ts';
import type { CriterionResult, ScreenshotRun } from '../verification/evidence.ts';
import { chromeCapture, textChecks } from '../verification/screenshot.ts';
import { samePath } from '../workspace/herd.ts';
import { projectEnv } from '../workspace/node-version.ts';
import type { OrcaContext } from './context.ts';
import type { RunTracker } from './tracker.ts';

const FRONTEND = /\.(vue|jsx?|tsx?|svelte|css|scss|sass|less)$|^(resources|lang)\/.*\.json$/;

/** Where the site is, or why the task's code isn't on it. */
function servedAt(ctx: OrcaContext, task: Task, cfg: ProjectConfig): { url: string } | { why: string } {
  const configured = cfg.evidence.screenshots.url;
  const ws = task.workspacePath;
  if (!ws) return { why: 'the task has no worktree' };
  const inMain = samePath(ws, cfg.repository);
  if (configured) return inMain ? { url: configured } : { why: `${configured} serves your main checkout, not T${task.id}'s worktree` };
  const url = siteUrlFor(ctx, task);
  if (!url) return { why: `no local site for ${cfg.name} (link it in Herd, or set evidence.screenshots.url)` };
  if (inMain || previewOfTask(ctx.db, task.id)) return { url };
  const r = autoPreview(ctx, task.id);
  return 'url' in r ? { url } : { why: `the local site isn't showing T${task.id} (${r.skipped}): orca preview T${task.id}, then orca recheck T${task.id}` };
}

export async function runScreenshots(
  ctx: OrcaContext,
  task: Task,
  cfg: ProjectConfig,
  changed: readonly string[],
  criteria: readonly CriterionResult[],
  tracker: RunTracker,
): Promise<{ criteria: CriterionResult[]; screenshots: ScreenshotRun[] } | null> {
  const wanted = criteria.map((c, i) => ({ c, i })).filter(({ c }) => c.check === 'screenshot' && c.page);
  if (!wanted.length) return null;
  const out = [...criteria];
  const runs: ScreenshotRun[] = [];
  const skipAll = (why: string) => {
    for (const { c, i } of wanted) {
      out[i] = { ...c, status: 'unchecked', evidence: `no screenshot: ${why}` };
      runs.push({ criterion: i + 1, page: c.page!, outcome: 'skipped', detail: why });
    }
    return { criteria: out, screenshots: runs };
  };
  if (!cfg.evidence.screenshots.enabled) return skipAll(`screenshots are off for ${cfg.name} (evidence.screenshots.enabled)`);
  const site = servedAt(ctx, task, cfg);
  if ('why' in site) return skipAll(site.why);
  const ws = task.workspacePath!;
  const logDir = taskLogDir(ctx.paths, task.id);

  // Frontend changes need fresh assets: a running Vite dev server (public/hot), or the project's build command.
  const notes: string[] = [];
  const front = changed.filter((f) => FRONTEND.test(f));
  if (front.length && !existsSync(join(ws, 'public', 'hot'))) {
    const build = cfg.evidence.screenshots.build;
    if (build) {
      updateTask(ctx.db, task.id, { currentActivity: 'screenshot: rebuilding frontend assets' });
      const env = workspaceEnv(projectEnv(cfg));
      const spec = typeof build === 'string' ? { cmd: build, args: [], cwd: ws, env, shell: true } : { cmd: build.cmd, args: build.args, cwd: ws, env };
      const log = join(logDir, `screenshot-build-${Date.now()}.log`);
      const res = await runLogged(spec, log, 10 * 60_000);
      if (tracker.shuttingDown) return null;
      if (res.exitCode !== 0 || res.timedOut) return skipAll(`the frontend build failed (see ${log})`);
    } else {
      notes.push('frontend assets may predate the change (no Vite dev server running, no evidence.screenshots.build)');
    }
  }

  const dir = join(logDir, 'evidence-files', 'screenshots');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const capture = ctx.capture ?? chromeCapture;
  for (const { c, i } of wanted) {
    updateTask(ctx.db, task.id, { currentActivity: `screenshot: ${c.page}` });
    const file = join(dir, `criterion-${i + 1}.png`);
    const url = new URL(c.page!, site.url).toString();
    let r;
    try {
      r = await capture({ url, steps: c.steps ?? [], out: file, timeoutMs: cfg.evidence.screenshots.timeout_seconds * 1000 });
    } catch (err) {
      r = { text: '', saved: false, error: err instanceof Error ? err.message.split('\n')[0] : String(err) };
    }
    if (tracker.shuttingDown) return null;
    const attached = r.saved ? `; screenshot: ${file}` : '';
    const extra = notes.length ? `; ${notes.join('; ')}` : '';
    if (r.error) {
      // The steps didn't get there: maybe the change, maybe the steps. Yours to look at.
      out[i] = { ...c, status: 'unchecked', evidence: `screenshot of ${url} stopped: ${r.error}${attached}${extra}` };
      runs.push({ criterion: i + 1, page: c.page!, outcome: 'error', ...(r.saved ? { file } : {}), detail: r.error });
      continue;
    }
    const { missing, present } = textChecks(r.text, c.expect, c.absent);
    const problems = [...missing.map((t) => `"${t}" not on the page`), ...present.map((t) => `"${t}" still on the page`)];
    if (problems.length) {
      out[i] = { ...c, status: 'failed', evidence: `screenshot of ${url}: ${problems.join('; ')}${attached}${extra}` };
      runs.push({ criterion: i + 1, page: c.page!, outcome: 'failed', file, detail: problems.join('; ') });
    } else if (c.expect?.length || c.absent?.length) {
      out[i] = { ...c, status: notes.length ? 'unchecked' : 'supported', evidence: `screenshot of ${url}: the expected text shows${c.absent?.length ? ' and the old text is gone' : ''}${attached}${extra}` };
      runs.push({ criterion: i + 1, page: c.page!, outcome: 'passed', file, detail: 'text checks passed' });
    } else {
      out[i] = { ...c, status: 'unchecked', evidence: `screenshot of ${url} taken (no text to check): look at it${attached}${extra}` };
      runs.push({ criterion: i + 1, page: c.page!, outcome: 'passed', file, detail: 'taken, nothing to check' });
    }
  }
  return { criteria: out, screenshots: runs };
}
