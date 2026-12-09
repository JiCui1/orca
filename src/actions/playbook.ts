// The playbook (docs/playbook.md): a first draft from the repository's own
// history, and lessons proposed from your rejections and edits, which reach
// the playbook only when you accept them. Orca never edits the playbook on
// its own beyond writing a draft file that doesn't exist yet.

import { existsSync, writeFileSync } from 'node:fs';
import { appendToSection, playbookPath, readPlaybook } from '../config/playbook.ts';
import type { ProjectConfig } from '../config/project-config.ts';
import { getLesson, insertLesson, type Lesson, listLessons, setLessonStatus } from '../db/lessons.ts';
import type { Task } from '../domain/types.ts';
import type { OrcaContext } from '../scheduler/context.ts';
import { isTestFile } from '../verification/integrity.ts';
import { branchPrefixes } from '../workspace/branches.ts';
import { gitTry } from '../workspace/git.ts';
import { loadProject } from './projects.ts';
import { commandToString } from '../config/project-config.ts';

const pct = (n: number, of: number) => (of ? Math.round((n / of) * 100) : 0);

/** What the repository's history says about how you work (no model: counts). */
export function observeRepo(cfg: ProjectConfig): { how: string[]; agents: string[] } {
  const repo = cfg.repository;
  const how: string[] = [];
  const agents: string[] = [];
  const prefixes = branchPrefixes(repo, cfg.remote).slice(0, 5);
  if (prefixes.length) how.push(`Branches: ${prefixes.map((p) => `${p.prefix}/ (${p.count})`).join(', ')}; base branch ${cfg.base_branch}`);

  const subjects = (gitTry(repo, ['log', '--no-merges', '-n', '200', '--format=%s', cfg.base_branch]) ?? '').split('\n').filter(Boolean);
  if (subjects.length >= 10) {
    const ticket = subjects.filter((s) => /^\[?[A-Z][A-Z0-9]+-\d+\]?[:\s]/.test(s)).length;
    const conventional = subjects.filter((s) => /^(feat|fix|chore|refactor|docs|test|perf|style|build|ci)(\(.+\))?!?:/.test(s)).length;
    const style = pct(ticket, subjects.length) >= 40 ? `ticket first, e.g. "${subjects.find((s) => /^\[?[A-Z][A-Z0-9]+-\d+/.test(s))}"` : pct(conventional, subjects.length) >= 40 ? `conventional commits, e.g. "${subjects.find((s) => /^(feat|fix)/.test(s))}"` : `plain sentences, e.g. "${subjects[0]}"`;
    how.push(`Commit messages: ${style}`);
  }
  if (cfg.verification.commands.length) how.push(`Tests: ${cfg.verification.commands.map(commandToString).join(' && ')}`);

  const files = (gitTry(repo, ['ls-tree', '-r', '--name-only', cfg.base_branch]) ?? '').split('\n').filter(Boolean);
  const tests = files.filter((f) => isTestFile(f) && !/(^|\/)(fixtures?|__snapshots__|data)\//.test(f));
  if (tests.length) {
    const dirs = new Map<string, number>();
    for (const t of tests) {
      // Up to two folder levels: tests/Feature, tests (for tests/test_x.py).
      const d = t.split('/').slice(0, -1).slice(0, 2).join('/') || '.';
      dirs.set(d, (dirs.get(d) ?? 0) + 1);
    }
    const top = [...dirs].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([d]) => `${d}/`);
    const style = files.includes('tests/Pest.php') ? 'Pest' : files.some((f) => f === 'phpunit.xml' || f === 'phpunit.xml.dist') ? 'PHPUnit' : files.some((f) => /^vitest\.config\./.test(f)) ? 'Vitest' : files.some((f) => /^jest\.config\./.test(f)) ? 'Jest' : files.some((f) => f === 'pytest.ini' || f.endsWith('conftest.py')) || tests.some((t) => /(^|\/)test_[^/]+\.py$/.test(t)) ? 'pytest' : null;
    agents.push(`Put new tests next to the existing ones (${top.join(', ')})${style ? `, ${style} style` : ''}, and copy the structure of a nearby test`);
  }
  return { how, agents };
}

/** Writes a first draft. Never overwrites: an existing playbook gets a .draft.md next to it. */
export function draftPlaybook(ctx: OrcaContext, project: string): { path: string; draft: boolean } {
  const { cfg } = loadProject(ctx, project);
  const { how, agents } = observeRepo(cfg);
  const text = `# ${cfg.name} playbook

How you work on ${cfg.name}, in your words. orca chat plans with all of it;
agents and the reviewer get "Agents must" and "Lessons"; "Never delegate"
stops tasks from being handed to agents. Edit freely: this is yours.
Lines inside <!-- --> are ignored.

## How I work here
${how.map((l) => `- ${l}`).join('\n') || '<!-- - Branches: feature/<ticket>-short, hotfix/ off master -->'}
<!-- - Before I push: run the tests for the area, check the quote PDF by hand -->

## Agents must
${agents.map((l) => `- ${l}`).join('\n')}
<!-- - Use the existing Money helper for amounts, never floats -->

## Never delegate
<!-- Paths in backticks are matched against a task's scope and files (refused); other words are matched in its text (a warning). -->
<!-- - Anything touching \`app/Payments/**\` -->
<!-- - PEI rate changes -->

## Lessons
<!-- Added by "orca playbook accept L<n>" from your rejections and edits. -->
`;
  const path = playbookPath(ctx.paths, cfg.name);
  const target = existsSync(path) ? path.replace(/\.md$/, '.draft.md') : path;
  writeFileSync(target, text);
  return { path: target, draft: target !== path };
}

/** A lesson proposal from a rejection or from your edits before accepting. Best effort, never throws. */
export function proposeLesson(ctx: OrcaContext, task: Task, source: Lesson['source'], detail: string): void {
  try {
    const text = source === 'rejected' ? `T${task.id} "${task.title}": ${detail.split('\n')[0]!.slice(0, 200)}` : `T${task.id} "${task.title}": you changed ${detail} before accepting; what should agents do differently?`;
    insertLesson(ctx.db, { projectId: task.projectId, taskId: task.id, source, text });
  } catch {
    // proposals are a convenience
  }
}

/** Accepts a proposed lesson (optionally reworded) into the playbook's Lessons section. */
export function acceptLesson(ctx: OrcaContext, id: number, text?: string): { project: string; text: string } {
  const lesson = getLesson(ctx.db, id);
  if (lesson.status !== 'proposed') throw new Error(`L${id} is already ${lesson.status}`);
  const project = ctx.db.prepare('SELECT name FROM projects WHERE id = ?').get(lesson.projectId) as { name: string };
  const final = (text ?? lesson.text).trim();
  if (!final) throw new Error('a lesson needs text');
  appendToSection(ctx.paths, project.name, 'Lessons', `${new Date().toISOString().slice(0, 10)} ${final}`);
  setLessonStatus(ctx.db, id, 'accepted', final);
  return { project: project.name, text: final };
}

export function dismissLesson(ctx: OrcaContext, id: number): void {
  if (getLesson(ctx.db, id).status !== 'proposed') throw new Error(`L${id} is not a proposal`);
  setLessonStatus(ctx.db, id, 'dismissed');
}

export const proposedLessons = (ctx: OrcaContext, projectId?: number): Lesson[] => listLessons(ctx.db, { projectId, status: 'proposed' });

export { readPlaybook };
