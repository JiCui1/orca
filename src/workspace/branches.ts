// Branch naming conventions of a repository, read from its existing
// branches ("feature/", "bugfix/", "hotfix/", "release/"), so orca suggests
// names the team already uses instead of inventing its own.

import { gitTry } from './git.ts';

/** "<prefix>/" groups among local and remote branches, most used first (orca's own excluded). */
export function branchPrefixes(repo: string, remote = 'origin'): { prefix: string; count: number }[] {
  const out = gitTry(repo, ['for-each-ref', '--format=%(refname:short)', 'refs/heads', `refs/remotes/${remote}`]) ?? '';
  const names = new Set(out.split('\n').filter(Boolean).map((r) => (r.startsWith(`${remote}/`) ? r.slice(remote.length + 1) : r)));
  const counts = new Map<string, number>();
  for (const name of names) {
    const prefix = /^([A-Za-z][\w-]*)\//.exec(name)?.[1];
    if (prefix && prefix !== 'orca') counts.set(`${prefix}/`, (counts.get(`${prefix}/`) ?? 0) + 1);
  }
  return [...counts.entries()].map(([prefix, count]) => ({ prefix, count })).sort((a, b) => b.count - a.count || a.prefix.localeCompare(b.prefix));
}

const LONG_LIVED = /^(main|master|develop|development|staging|production|prod|release|releases|uat)$/i;
const BUGGY = /\b(fix|fixes|fixed|bug|bugs|break|breaks|broken|error|errors|incorrect|wrong|issue|crash|fails?|failing|not working|regression|typo)\b/i;
const KEY = /^([A-Za-z][A-Za-z0-9]*)-(\d+)\b/;

/** Branch names of the repository (local and remote, without "<remote>/"), orca's own and long-lived ones left out. */
function branchNames(repo: string, remote: string): string[] {
  const out = gitTry(repo, ['for-each-ref', '--format=%(refname:short)', 'refs/heads', `refs/remotes/${remote}`]) ?? '';
  return [...new Set(out.split('\n').filter(Boolean).map((r) => (r.startsWith(`${remote}/`) ? r.slice(remote.length + 1) : r)))].filter(
    (n) => n !== remote && n !== 'HEAD' && !n.startsWith('orca/') && !LONG_LIVED.test(n) && !/^release[s]?\//i.test(n),
  );
}

const slugOf = (text: string) =>
  text
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .split('-')
    .filter(Boolean)
    .slice(0, 8)
    .join('-')
    .slice(0, 50)
    .replace(/-+$/, '');

/**
 * A new branch name in the repository's own convention, e.g.
 * "bugfixes/qa-118-accessibility-update" or "features/ACME-1202-add-entry-points":
 * the prefix its branches use for fixes or features, the ticket key when its
 * branches carry one (written the way they write it), and the title as a slug.
 * `taken` names are avoided too (other tasks' branches not created yet).
 */
export function conventionBranch(repo: string, remote: string, task: { title: string; description?: string; ticket?: string | null }, taken: ReadonlySet<string> = new Set()): string {
  const names = branchNames(repo, remote);
  const prefixes = branchPrefixes(repo, remote).filter((p) => !/^release[s]?\/$/i.test(p.prefix) && !LONG_LIVED.test(p.prefix.slice(0, -1)));
  const pick = (re: RegExp) => prefixes.find((p) => re.test(p.prefix))?.prefix;
  // Issue-tracker items (DoneDone "<list>#<n>") are bug reports.
  const isBug = BUGGY.test(task.title) || BUGGY.test((task.description ?? '').slice(0, 300)) || /#\d+$/.test(task.ticket ?? '');
  const prefix = (isBug ? (pick(/fix|bug/i) ?? pick(/feat/i)) : (pick(/feat/i) ?? pick(/fix|bug/i))) ?? prefixes[0]?.prefix ?? 'feature/';

  // Ticket keys: the tracker's own key (ACME-1202), or for numbered items (DoneDone "12345#118")
  // the word the team writes before the number in branch names ("qa-118").
  const keyed = names.map((n) => KEY.exec(n.replace(/^[^/]+\//, ''))).filter((m): m is RegExpExecArray => Boolean(m));
  const usesKeys = names.length > 0 && keyed.length / names.length >= 0.3;
  let key: string | null = null;
  const raw = task.ticket?.trim() || KEY.exec(task.title.trim())?.[0] || /\b([A-Z][A-Z0-9]+-\d+)\b/.exec(task.title)?.[1] || null;
  if (usesKeys && raw) {
    const jira = /^([A-Za-z][A-Za-z0-9]*)-(\d+)$/.exec(raw);
    const numbered = /#(\d+)$/.exec(raw);
    if (jira) {
      const seen = keyed.find((m) => m[1]!.toLowerCase() === jira[1]!.toLowerCase());
      key = `${seen ? seen[1] : jira[1]}-${jira[2]}`;
    } else if (numbered) {
      const words = new Map<string, number>();
      for (const m of keyed) if (m[1] === m[1]!.toLowerCase()) words.set(m[1]!, (words.get(m[1]!) ?? 0) + 1);
      const word = [...words.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
      if (word) key = `${word}-${numbered[1]}`;
    }
  }
  const title = key ? task.title.replace(new RegExp(`\\b${key.replace(/[-]/g, '[- ]?')}\\b[:\\s-]*`, 'i'), '') : task.title;
  const base = `${prefix}${[key, slugOf(title) || 'change'].filter(Boolean).join('-')}`;
  const existing = new Set(names);
  let name = base;
  for (let n = 2; existing.has(name) || taken.has(name) || gitTry(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${name}`]); n++) name = `${base}-${n}`;
  return name;
}
