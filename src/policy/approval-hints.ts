// Fewer approval prompts (docs/approvals.md): why a command needs you, how
// often you approved the same kind before, and allow rules worth adding,
// mined from your own decisions. Suggestions only: a rule is added when you
// accept it, per project, and deny rules always win.

import type { Db } from '../db/database.ts';
import { listCommandRules } from '../db/projects.ts';
import { matchesPattern } from './command-policy.ts';
import { similarPatterns } from './similar-rule.ts';

/** Why a command isn't allowed unattended, in a few words. */
export function commandReason(command: string): string {
  if (/\b(composer (require|remove|update|install)|npm (i|install|uninstall|update)|pnpm (add|remove|install|update)|yarn (add|remove|install|upgrade)|pip install|brew)\b/.test(command)) return 'installs or changes packages';
  if (/\b(migrate|db:|seed|tinker|mysql|psql|sqlite3)\b/.test(command)) return 'touches a database';
  if (/\b(test|phpunit|pest|vitest|jest|dusk)\b/.test(command)) return 'runs tests';
  if (/\b(curl|wget|ssh|scp|rsync|git (fetch|pull|clone))\b/.test(command)) return 'reaches the network';
  if (/(^|\s)(rm|mv|rmdir|truncate)\s/.test(command)) return 'deletes or moves files';
  if (/\b(queue:|schedule:run|horizon|mail)/.test(command)) return 'runs jobs that may send mail';
  return 'not on the allow list';
}

interface Decided {
  command: string;
  status: string;
}

function decided(db: Db, projectId: number): Decided[] {
  return db
    .prepare("SELECT a.command, a.status FROM approvals a JOIN tasks t ON t.id = a.task_id WHERE t.project_id = ? AND a.status IN ('approved', 'denied')")
    .all(projectId) as unknown as Decided[];
}

/** How many times you approved commands of the same kind (same allow patterns) in this project. */
export function timesApproved(db: Db, projectId: number, command: string): number {
  const key = similarPatterns(command)?.join('|');
  return decided(db, projectId).filter((d) => d.status === 'approved' && (d.command === command || (key && similarPatterns(d.command)?.join('|') === key))).length;
}

export interface RuleSuggestion {
  patterns: string[];
  approved: number;
  examples: string[];
}

/** Allow patterns for commands you approved at least `min` times and never denied, not covered by a rule yet. */
export function suggestRules(db: Db, projectId: number, min = 2): RuleSuggestion[] {
  const rules = listCommandRules(db, projectId);
  const groups = new Map<string, { patterns: string[]; approved: number; denied: number; examples: Set<string> }>();
  for (const d of decided(db, projectId)) {
    const patterns = similarPatterns(d.command);
    if (!patterns) continue; // tests, migrations, installs: each run deserves a look
    const key = patterns.join('|');
    const g = groups.get(key) ?? { patterns, approved: 0, denied: 0, examples: new Set<string>() };
    if (d.status === 'approved') g.approved++;
    else g.denied++;
    g.examples.add(d.command);
    groups.set(key, g);
  }
  return [...groups.values()]
    .filter((g) => g.approved >= min && g.denied === 0 && !g.patterns.every((p) => rules.some((r) => r === p || matchesPattern(p, r))))
    .sort((a, b) => b.approved - a.approved)
    .map((g) => ({ patterns: g.patterns, approved: g.approved, examples: [...g.examples].slice(0, 3) }));
}
