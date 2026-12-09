// Spec check (docs/verification.md, "before tasks start"): fixed rules run
// when a task or plan is created, before any agent spends time on it. The
// evidence report can only be as good as the criteria it is measured
// against, and most canceled tasks were unclear, too big or aimed at the
// wrong place. block: refused with the reason; warn: shown, you decide.

import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { commandToString, type ProjectConfig } from '../config/project-config.ts';
import { listTasks } from '../db/tasks.ts';
import { FINISHED } from '../domain/task-states.ts';
import type { OrcaContext } from '../scheduler/context.ts';
import { gitTry } from '../workspace/git.ts';
import { readPlaybook } from '../config/playbook.ts';
import { type Criterion, inScope } from './criteria.ts';
import { FRONTEND_TOOL, frontendFiles } from './ui-coverage.ts';

export interface SpecFinding {
  severity: 'block' | 'warn';
  text: string;
}

export interface SpecInput {
  title: string;
  description?: string;
  /** Typed criteria; plain-text criteria count as manual. */
  checks?: readonly Criterion[];
  criteriaText?: string;
  scope?: readonly string[];
}

export const MAX_CRITERIA = 8;
/** File names mentioned in task text worth checking (code, templates, styles). */
const FILE_MENTION = /(?:^|[\s`'"(])((?:[\w.-]+\/)*[\w-]+(?:\.blade)?\.(?:php|ts|tsx|js|jsx|vue|py|rb|go|css|scss|sql|ya?ml))(?=$|[\s`'"),.:;])/g;

/** Files tracked on the project's base branch (what an agent starts from). */
function trackedFiles(cfg: ProjectConfig): string[] {
  const ref = gitTry(cfg.repository, ['rev-parse', '--verify', '--quiet', cfg.base_branch]) ? cfg.base_branch : 'HEAD';
  return (gitTry(cfg.repository, ['ls-tree', '-r', '--name-only', ref]) ?? '').split('\n').filter(Boolean);
}

export function checkSpec(ctx: OrcaContext, cfg: ProjectConfig, projectId: number, input: SpecInput): SpecFinding[] {
  const out: SpecFinding[] = [];
  const checks = input.checks ?? [];
  const plain = (input.criteriaText ?? '').split('\n').filter((l) => l.trim()).length;
  const files = trackedFiles(cfg);

  // Criteria: can the result be checked at all?
  if (!checks.length && !plain) out.push({ severity: 'warn', text: 'no acceptance criteria: nothing to check the work against, so it can at best end as "needs your eyes"' });
  else if (!checks.length) out.push({ severity: 'warn', text: 'criteria are plain text (checked by you only): add test / smoke / review checks so orca can prove them' });
  else if (!checks.some((c) => c.check !== 'manual')) out.push({ severity: 'warn', text: 'every criterion is manual: it can at best end as "needs your eyes"' });
  if (checks.length + (checks.length ? 0 : plain) > MAX_CRITERIA) out.push({ severity: 'warn', text: `${checks.length || plain} criteria: more than ${MAX_CRITERIA} usually means more than one task; consider splitting` });

  for (const [i, c] of checks.entries()) {
    const n = `criterion ${i + 1} ("${c.text}")`;
    if (c.check === 'smoke' && !cfg.evidence.smoke.some((s) => s.name === c.smoke)) {
      out.push({ severity: 'block', text: `${n} names smoke check "${c.smoke}", but ${cfg.name} has ${cfg.evidence.smoke.length ? `only: ${cfg.evidence.smoke.map((s) => s.name).join(', ')}` : 'no smoke checks (evidence.smoke in its config)'}` });
    }
    if (c.check === 'screenshot' && !cfg.evidence.screenshots.enabled) {
      out.push({ severity: 'block', text: `${n} is a screenshot check, but ${cfg.name} has screenshots off (evidence.screenshots.enabled in its config): use review + manual instead` });
    }
    if (c.check === 'test') {
      if (!cfg.verification.commands.length) out.push({ severity: 'warn', text: `${n} is a test check, but ${cfg.name} has no test command (verification.commands), so it can't be proven` });
      const t = c.test ?? '';
      if (t.includes('/') && !t.includes('*')) {
        const dir = dirname(t);
        if (!files.some((f) => f.startsWith(`${dir}/`)) && !existsSync(join(cfg.repository, dir))) out.push({ severity: 'warn', text: `${n}: folder ${dir}/ doesn't exist yet; is that where tests live in ${cfg.name}?` });
      }
    }
  }

  // A frontend task nothing will run: no smoke check, and no frontend command in verification.
  const textNames = [...`${input.title}\n${input.description ?? ''}`.matchAll(FILE_MENTION)].map((m) => m[1] as string);
  const uiTask = (input.scope ?? []).some((g) => /^resources\/(js|css|sass|scss)\b|\.(vue|jsx|tsx|svelte|css|scss|sass|less)$/.test(g)) || frontendFiles(textNames).length > 0;
  const uiRunner = cfg.verification.commands.some((c) => FRONTEND_TOOL.test(commandToString(c))) || checks.some((c) => c.check === 'smoke' || c.check === 'screenshot');
  if (uiTask && !uiRunner) out.push({ severity: 'warn', text: `frontend work, but nothing will build or run it (${cfg.name} has no frontend command like npm run build in verification, and no smoke check here): it can't be "verified" beyond a reviewer reading it` });

  // Scope: real, and not most of the repository.
  const scope = input.scope ?? [];
  if (scope.length && files.length) {
    for (const g of scope) if (!files.some((f) => inScope(f, [g]))) out.push({ severity: 'warn', text: `scope "${g}" matches no files on ${cfg.base_branch} (fine for a new folder; otherwise a typo?)` });
    const covered = files.filter((f) => inScope(f, scope)).length;
    if (files.length >= 20 && covered / files.length > 0.5) out.push({ severity: 'warn', text: `the scope covers ${Math.round((covered / files.length) * 100)}% of the repository: narrow it, or split the task` });
  }

  // Files the text names that don't exist (warn: prose can mention new files).
  const text = `${input.title}\n${input.description ?? ''}`;
  const names = new Set([...text.matchAll(FILE_MENTION)].map((m) => m[1] as string));
  const missing = [...names].filter((name) => !files.some((f) => f === name || f.endsWith(`/${name}`)));
  if (missing.length && files.length) out.push({ severity: 'warn', text: `mentioned but not in ${cfg.name}: ${missing.slice(0, 5).join(', ')} (new files, or a wrong name/project?)` });

  // The playbook's "Never delegate": paths in backticks are refused when the task's scope
  // or named files reach them; other entries warn when all their words appear in the text.
  for (const item of readPlaybook(ctx.paths, cfg.name)?.['Never delegate'] ?? []) {
    const globs = [...item.matchAll(/`([^`]+)`/g)].map((m) => m[1]!.trim()).filter((g) => /[/*.]/.test(g));
    if (globs.length) {
      const reached = files.filter((f) => inScope(f, globs) && ((scope.length && inScope(f, scope)) || names.has(f) || [...names].some((n) => f.endsWith(`/${n}`))));
      const scopeInside = scope.some((g) => globs.some((p) => g === p || g.startsWith(p.replace(/\*\*?$/, '')) || p.startsWith(g.replace(/\*\*?$/, ''))));
      if (reached.length || scopeInside) out.push({ severity: 'block', text: `the playbook says never delegate: ${item} (${reached.slice(0, 3).join(', ') || scope.join(', ')}); do it yourself, or change the playbook` });
      continue;
    }
    const words = item.toLowerCase().match(/[a-z0-9]{4,}/g) ?? [];
    if (words.length && words.every((w) => text.toLowerCase().includes(w))) out.push({ severity: 'warn', text: `the playbook says never delegate: ${item}` });
  }

  // Unfinished tasks already changing files in this scope: they would conflict.
  if (scope.length) {
    for (const t of listTasks(ctx.db, { projectId })) {
      if (FINISHED.includes(t.status) || !t.workspacePath || !t.baseCommit || !existsSync(t.workspacePath)) continue;
      const list = (args: string[]) => (gitTry(t.workspacePath!, args) ?? '').split('\n').filter(Boolean);
      const changed = [...list(['diff', '--name-only', t.baseCommit]), ...list(['ls-files', '--others', '--exclude-standard'])];
      const overlap = changed.filter((f) => inScope(f, scope));
      if (overlap.length) out.push({ severity: 'warn', text: `T${t.id} (${t.status}) already changes ${overlap.slice(0, 3).join(', ')} in this scope: use depends_on T${t.id}, or they will conflict` });
    }
  }
  return out;
}

/** Throws on blocking findings; returns the warnings. */
export function enforceSpec(findings: readonly SpecFinding[], where = ''): string[] {
  const blocks = findings.filter((f) => f.severity === 'block');
  if (blocks.length) throw new Error(`${where}${blocks.map((f) => f.text).join('; ')}`);
  return findings.filter((f) => f.severity === 'warn').map((f) => f.text);
}
