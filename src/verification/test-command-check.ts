// What a project's test commands actually run, and whether orca may confirm
// them itself (settings projects.auto_confirm_tests; docs/verification.md,
// "Orca confirms test setup"). Fixed rules only: each command is resolved
// through Makefile targets and npm / pnpm / yarn / composer scripts down to
// the lines a shell would run, and every one of those must be a known test,
// lint, type-check or build tool, with nothing that deploys, reaches the
// network, deletes, reads credentials or hides code. Anything orca can't
// resolve (make functions, pipes, redirects, unknown tools) is the human's.
// Repository files are untrusted: they're read as data, never run here.

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, normalize } from 'node:path';
import { parse } from 'yaml';
import { alwaysYours } from '../policy/command-review.ts';

export interface ResolvedCommand {
  command: string;
  /** The lines it runs, with the folder each runs in (relative to the repository). */
  lines: { dir: string; line: string }[];
}

export type TestSetupCheck = { ok: true; resolved: ResolvedCommand[] } | { ok: false; why: string; resolved: ResolvedCommand[] };

/** Known test, lint, type-check and build tools (after env assignments and npx / pnpm exec). */
const TOOLS: RegExp[] = [
  /^go (test|vet|build)\b/,
  /^gofmt -l\b/,
  /^(golangci-lint run|staticcheck)\b/,
  /^(vitest|jest|mocha|ava|playwright test)\b/,
  /^(tsc|vue-tsc)\b/,
  /^(vite|nuxt|next) build\b/,
  /^eslint\b/,
  /^prettier\b.*\s(--check|-c)\b/,
  /^(\.\/)?(vendor\/bin\/)?(phpunit|pest|paratest|phpstan|pint --test)\b/,
  /^php artisan test\b/,
  /^php -l\b/,
  /^(python3?|py) -m (pytest|unittest|mypy|ruff)\b/,
  /^(pytest|mypy|ruff check)\b/,
  /^cargo (test|check|clippy|build)\b/,
  /^cargo fmt --check\b/,
  /^(node --test|bun test|deno test)\b/,
  /^(echo|true|printf)\b/,
];

/** Shell features orca doesn't follow: the command is the human's to confirm. */
const OPAQUE: [RegExp, string][] = [
  [/`|\$\(/, 'command substitution'],
  [/(^|[^|])\|(?!\|)/, 'a pipe'],
  [/(?<![0-9&])>|<(?!\()/, 'a redirect'],
  [/&\s*$|&(?![&>])/, 'a background job'],
];

const MAX_DEPTH = 6;
const MAX_LINES = 60;

class Unresolved extends Error {}

/** Splits a shell line on &&, || and ; (outside quotes). */
function splitChain(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if ((ch === '&' && line[i + 1] === '&') || (ch === '|' && line[i + 1] === '|')) {
      out.push(cur);
      cur = '';
      i++;
    } else if (ch === ';') {
      out.push(cur);
      cur = '';
    } else cur += ch;
  }
  out.push(cur);
  return out.map((s) => s.trim()).filter(Boolean);
}

const inside = (dir: string, sub: string): string => {
  const d = normalize(join(dir, sub.replace(/^["']|["']$/g, '')));
  if (sub.startsWith('/') || sub.startsWith('~') || d === '..' || d.startsWith('../')) throw new Unresolved(`leaves the repository (cd ${sub})`);
  return d === '.' ? '' : d;
};

function readJson(file: string): Record<string, unknown> | null {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
  } catch {
    return null;
  }
}

interface Make {
  vars: Map<string, string>;
  targets: Map<string, { prereqs: string[]; recipe: string[] }>;
  first: string | null;
}

function readMakefile(root: string, dir: string): Make {
  const file = ['GNUmakefile', 'makefile', 'Makefile'].map((f) => join(root, dir, f)).find((f) => existsSync(f));
  if (!file) throw new Unresolved(`no Makefile in ${dir || 'the repository'}`);
  const raw = readFileSync(file, 'utf8').replace(/\\\n[ \t]*/g, ' ');
  const vars = new Map<string, string>();
  const targets = new Map<string, { prereqs: string[]; recipe: string[] }>();
  let first: string | null = null;
  let current: { prereqs: string[]; recipe: string[] } | null = null;
  for (const line of raw.split('\n')) {
    if (line.startsWith('\t')) {
      if (current && line.trim() && !line.trim().startsWith('#')) current.recipe.push(line.trim());
      continue;
    }
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const v = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*(?:\?|:|::|\+)?=\s*(.*)$/);
    if (v) {
      vars.set(v[1]!, v[2]!.trim());
      current = null;
      continue;
    }
    const t = line.match(/^([^:#=]+?)\s*::?(?!=)\s*([^;#]*)/);
    if (!t) {
      current = null;
      continue;
    }
    const names = t[1]!.trim().split(/\s+/);
    const entry = { prereqs: t[2]!.split('|')[0]!.trim().split(/\s+/).filter(Boolean), recipe: [] as string[] };
    for (const n of names) if (!n.startsWith('.')) targets.set(n, entry);
    if (!first) first = names.find((n) => !n.startsWith('.')) ?? null;
    current = entry;
  }
  return { vars, targets, first };
}

function expand(line: string, vars: Map<string, string>): string {
  let s = line;
  for (let i = 0; i < 6; i++) {
    const next = s.replace(/\$[({]([A-Za-z_][A-Za-z0-9_]*)[)}]/g, (_, name: string) => (name === 'MAKE' ? 'make' : (vars.get(name) ?? process.env[name] ?? '')));
    if (next === s) break;
    s = next;
  }
  s = s.replace(/\$\$/g, '$');
  if (/\$[({]/.test(s)) throw new Unresolved(`a make function or variable orca can't expand (${line.slice(0, 80)})`);
  return s;
}

/** Workspace package folders (pnpm-workspace.yaml, or package.json workspaces), relative to the repository. */
function workspacePackages(root: string, dir: string): string[] {
  let globs: unknown = null;
  try {
    const f = join(root, dir, 'pnpm-workspace.yaml');
    if (existsSync(f)) globs = (parse(readFileSync(f, 'utf8')) as { packages?: unknown } | null)?.packages;
  } catch {
    throw new Unresolved('unreadable pnpm-workspace.yaml');
  }
  if (!globs) {
    const ws = readJson(join(root, dir, 'package.json'))?.workspaces;
    globs = Array.isArray(ws) ? ws : (ws as { packages?: unknown } | undefined)?.packages;
  }
  if (!Array.isArray(globs)) throw new Unresolved('no workspace packages listed');
  const out: string[] = [];
  for (const g of globs) {
    if (typeof g !== 'string' || g.startsWith('!')) continue;
    if (g.includes('**') || /[?[{]/.test(g)) throw new Unresolved(`workspace pattern orca doesn't follow (${g})`);
    if (g.endsWith('/*')) {
      const base = inside(dir, g.slice(0, -2));
      try {
        for (const e of readdirSync(join(root, base))) if (statSync(join(root, base, e)).isDirectory() && existsSync(join(root, base, e, 'package.json'))) out.push(join(base, e));
      } catch {
        // missing folder: no packages there
      }
    } else if (!g.includes('*')) out.push(inside(dir, g));
    else throw new Unresolved(`workspace pattern orca doesn't follow (${g})`);
  }
  return out.sort();
}

export function resolveCommand(root: string, command: string): ResolvedCommand {
  const lines: ResolvedCommand['lines'] = [];
  const run = (line: string, dir: string, depth: number) => {
    if (depth > MAX_DEPTH) throw new Unresolved('scripts nest too deep');
    if (lines.length > MAX_LINES) throw new Unresolved('too many steps');
    let cwd = dir;
    for (const seg of splitChain(line)) {
      for (const [re, what] of OPAQUE) if (re.test(seg.replace(/2>&1/g, '').replace(/"[^"]*"|'[^']*'/g, '""'))) throw new Unresolved(`${what} in "${seg.slice(0, 80)}"`);
      const s = seg.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+)+/, '').replace(/^[@+-]+/, '').trim();
      if (!s) continue;
      const cd = s.match(/^cd\s+(\S+)$/);
      if (cd) {
        cwd = inside(cwd, cd[1]!);
        continue;
      }
      const make = s.match(/^make\b(.*)$/);
      if (make) {
        const args = make[1]!.trim().split(/\s+/).filter(Boolean);
        let mdir = cwd;
        const goals: string[] = [];
        for (let i = 0; i < args.length; i++) {
          const a = args[i]!;
          if (a === '-C') mdir = inside(cwd, args[++i] ?? '');
          else if (/^-(s|j\d*|k)$|^--(no-print-directory|silent|keep-going)$/.test(a)) continue;
          else if (a.startsWith('-') || a.includes('=')) throw new Unresolved(`make option orca doesn't follow (${a})`);
          else goals.push(a);
        }
        const mk = readMakefile(root, mdir);
        const seen = new Set<string>();
        const target = (name: string, d: number) => {
          if (seen.has(name)) return;
          seen.add(name);
          const t = mk.targets.get(name);
          if (!t) {
            if (existsSync(join(root, mdir, name))) return; // a file prerequisite
            throw new Unresolved(`no make target "${name}"`);
          }
          for (const p of t.prereqs) target(p, d + 1);
          for (const r of t.recipe) run(expand(r, mk.vars), mdir, d + 1);
        };
        const want = goals.length ? goals : mk.first ? [mk.first] : [];
        if (!want.length) throw new Unresolved('the Makefile has no targets');
        for (const g of want) target(g, depth + 1);
        continue;
      }
      const pm = s.match(/^(npm|pnpm|yarn|bun)\s+(.*)$/);
      if (pm) {
        const words = pm[2]!.split(/\s+/);
        let pdir = cwd;
        let everyPackage = false;
        let ifPresent = false;
        for (;;) {
          const w = words[0];
          if (w === '--prefix' || w === '-C' || w === '--dir' || w === '--cwd') {
            words.shift();
            pdir = inside(cwd, words.shift() ?? '');
          } else if (w === '-r' || w === '--recursive' || w === '--workspaces' || w === '-ws') {
            words.shift();
            everyPackage = true;
          } else if (w === '--if-present') {
            words.shift();
            ifPresent = true;
          } else if (w && /^(--workspace-concurrency=\d+|--silent|-s|--stream|--sequential|--no-bail)$/.test(w)) words.shift();
          else break;
        }
        if (words[0]?.startsWith('-')) throw new Unresolved(`${pm[1]} option orca doesn't follow (${words[0]})`);
        let name = words[0] ?? '';
        if (['run', 'run-script'].includes(name)) {
          name = words[1] ?? '';
          if (words[2] === '--if-present') ifPresent = true;
        } else if (name === 'exec' || (pm[1] === 'npm' && name === 'x')) {
          run(words.slice(1).join(' '), pdir, depth + 1);
          continue;
        }
        const extra = words.slice(['run', 'run-script'].includes(words[0] ?? '') ? 2 : 1).filter((w) => w !== '--' && w !== '--if-present').join(' ');
        const script = (d: string) => ((readJson(join(root, d, 'package.json'))?.scripts ?? {}) as Record<string, unknown>)[name];
        if (everyPackage) {
          for (const d of workspacePackages(root, pdir)) {
            const body = script(d);
            if (typeof body === 'string') run(`${body}${extra ? ` ${extra}` : ''}`, d, depth + 1);
            else if (!ifPresent) throw new Unresolved(`no ${name} script in ${join(d, 'package.json')}`);
          }
          continue;
        }
        const body = script(pdir);
        if (typeof body === 'string') run(`${body}${extra ? ` ${extra}` : ''}`, pdir, depth + 1);
        else if (ifPresent) continue;
        else if (pm[1] !== 'npm' && name && !['install', 'i', 'add', 'publish', 'dlx', 'create'].includes(name)) run(words.join(' '), pdir, depth + 1); // pnpm vitest: the package's own bin
        else throw new Unresolved(`no ${name || 'such'} script in ${join(pdir, 'package.json')}`);
        continue;
      }
      const runner = s.match(/^(?:uv|poetry|pipenv)\s+run\s+(.*)$/);
      if (runner) {
        run(runner[1]!, cwd, depth + 1);
        continue;
      }
      const npx = s.match(/^(?:npx|pnpx|bunx)\s+(?:--no-install\s+|--no\s+)?(.*)$/);
      if (npx) {
        run(npx[1]!, cwd, depth + 1);
        continue;
      }
      const composer = s.match(/^composer\s+(?:run(?:-script)?\s+)?([\w:-]+)(.*)$/);
      if (composer && !['install', 'update', 'require', 'remove', 'dump-autoload', 'global'].includes(composer[1]!)) {
        const scripts = (readJson(join(root, cwd, 'composer.json'))?.scripts ?? {}) as Record<string, unknown>;
        const body = scripts[composer[1]!];
        const list = typeof body === 'string' ? [body] : Array.isArray(body) ? body.filter((b): b is string => typeof b === 'string') : null;
        if (!list) throw new Unresolved(`no ${composer[1]} script in composer.json`);
        for (const b of list) run(b.startsWith('@php ') ? b.slice(1) : b.startsWith('@') ? `composer ${b.slice(1)}` : b, cwd, depth + 1);
        continue;
      }
      lines.push({ dir: cwd, line: s.replace(/^(\.\/)?node_modules\/\.bin\//, '') });
    }
  };
  run(command, '', 0);
  return { command, lines };
}

/** Why a resolved line isn't a known test tool, or null when it is. */
export function lineProblem(line: string, root: string): string | null {
  const danger = alwaysYours(line, [root]);
  if (danger) return `${danger}: ${line}`;
  if (/\b(deploy|publish|release|upload|curl|wget|ssh|scp|rsync|git\s+(push|commit|reset|checkout|clean))\b/.test(line)) return `reaches outside or changes things: ${line}`;
  if (/\brm\b/.test(line)) return `deletes files: ${line}`;
  return TOOLS.some((re) => re.test(line)) ? null : `not a test tool orca knows: ${line}`;
}

/** Resolves every command and checks each line. `dir`: the repository (or a task's worktree). */
export function checkTestSetup(dir: string, commands: readonly string[]): TestSetupCheck {
  const resolved: ResolvedCommand[] = [];
  if (!commands.length) return { ok: false, why: 'no test commands', resolved };
  for (const c of commands) {
    let r: ResolvedCommand;
    try {
      r = resolveCommand(dir, c);
    } catch (err) {
      if (err instanceof Unresolved) return { ok: false, why: `${c}: ${err.message}`, resolved };
      throw err;
    }
    resolved.push(r);
    if (!r.lines.length) return { ok: false, why: `${c} runs nothing orca can see`, resolved };
    for (const l of r.lines) {
      const why = lineProblem(l.line, dir);
      if (why) return { ok: false, why: `${c}: ${why}`, resolved };
    }
  }
  return { ok: true, resolved };
}

/** One line per resolved step, for events, the CLI and the reviewer. */
export const resolvedText = (resolved: readonly ResolvedCommand[]): string[] =>
  resolved.flatMap((r) => [`${r.command}:`, ...r.lines.map((l) => `  ${l.dir ? `(in ${l.dir}) ` : ''}${l.line}`)]);
