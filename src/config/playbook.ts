// A project's playbook (docs/playbook.md): how the human works on it, in
// their words. ~/.orca/projects/<name>.playbook.md, outside the repository,
// so agents can't change it. Markdown with four sections:
//   ## How I work here    branches, commit style, what I check before pushing (for orca chat)
//   ## Agents must        rules for agents and the reviewer
//   ## Never delegate     areas orca must not hand to agents (spec check)
//   ## Lessons            from rejected or edited tasks, added when the human accepts them
// HTML comments (<!-- -->) are ignored, so examples can stay in the file.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { OrcaPaths } from './paths.ts';

export const SECTIONS = ['How I work here', 'Agents must', 'Never delegate', 'Lessons'] as const;
export type Section = (typeof SECTIONS)[number];
export type Playbook = Record<Section, string[]>;

export const playbookPath = (paths: OrcaPaths, project: string): string => join(paths.projectsDir, `${project}.playbook.md`);

/** Bullets per section; text outside known sections and comments is ignored. */
export function parsePlaybook(text: string): Playbook {
  const out = Object.fromEntries(SECTIONS.map((s) => [s, [] as string[]])) as Playbook;
  let current: Section | null = null;
  for (const raw of text.replace(/<!--[\s\S]*?-->/g, '').split('\n')) {
    const heading = /^##\s+(.+?)\s*$/.exec(raw);
    if (heading) {
      current = SECTIONS.find((s) => s.toLowerCase() === heading[1]!.toLowerCase()) ?? null;
      continue;
    }
    const item = /^\s*[-*]\s+(.+)$/.exec(raw)?.[1]?.trim();
    if (current && item) out[current].push(item);
  }
  return out;
}

export function readPlaybook(paths: OrcaPaths, project: string): Playbook | null {
  const p = playbookPath(paths, project);
  return existsSync(p) ? parsePlaybook(readFileSync(p, 'utf8')) : null;
}

/** Appends one bullet to a section of the file (creating the section if missing). */
export function appendToSection(paths: OrcaPaths, project: string, section: Section, bullet: string): void {
  const p = playbookPath(paths, project);
  const text = existsSync(p) ? readFileSync(p, 'utf8') : `# ${project} playbook\n`;
  const lines = text.replace(/\n+$/, '').split('\n');
  const start = lines.findIndex((l) => l.trim().toLowerCase() === `## ${section.toLowerCase()}`);
  const clean = bullet.replace(/\s+/g, ' ').trim();
  if (start === -1) {
    writeFileSync(p, `${lines.join('\n')}\n\n## ${section}\n- ${clean}\n`);
    return;
  }
  let end = lines.findIndex((l, i) => i > start && /^##\s/.test(l));
  if (end === -1) end = lines.length;
  while (end > start + 1 && lines[end - 1]!.trim() === '') end--;
  lines.splice(end, 0, `- ${clean}`);
  writeFileSync(p, `${lines.join('\n')}\n`);
}

const cap = (items: string[], max: number) => items.slice(0, max).map((s) => `- ${s.slice(0, 300)}`);

/** The part agents (and the reviewer) follow: "Agents must" and the lessons. */
export function agentRules(pb: Playbook | null): string[] {
  return pb ? [...cap(pb['Agents must'], 15), ...cap(pb.Lessons, 15)] : [];
}
