// Laravel Herd, as far as `orca preview` needs it: list the linked sites,
// and re-link a site name to another folder (`herd link <name>` run inside
// it). Herd keeps a site's certificate and PHP version by name, so the
// URL stays the same, HTTPS included; we check that after every link.
// Always argument arrays, never a shell string.

import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';

export interface HerdSite {
  site: string;
  url: string;
  path: string;
  secured: boolean;
  php: string | null;
}

const APP_BIN = join(homedir(), 'Library', 'Application Support', 'Herd', 'bin', 'herd');

/** The herd CLI: the configured path, else `herd` on PATH, else the Herd app's own bin (the scheduler's PATH may lack it). */
export function herdBinary(configured?: string): string | null {
  if (configured) return existsSync(configured) ? configured : null;
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (dir && existsSync(join(dir, 'herd'))) return join(dir, 'herd');
  }
  return existsSync(APP_BIN) ? APP_BIN : null;
}

function run(bin: string, args: string[], cwd: string): string {
  const r = spawnSync(bin, args, { cwd, env: { ...process.env, PWD: cwd }, encoding: 'utf8', timeout: 60_000 });
  if (r.error) throw new Error(`herd ${args[0]} failed: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`herd ${args[0]} failed (exit ${r.status}): ${(r.stderr || r.stdout).trim().slice(0, 500)}`);
  return r.stdout;
}

export function listSites(bin: string): HerdSite[] {
  const out = run(bin, ['links', '--json', '--no-ansi'], homedir());
  const raw = JSON.parse(out.slice(out.indexOf('['))) as { site: string; url: string; path: string; secured?: string; phpVersion?: string }[];
  return raw.map((s) => ({ site: s.site, url: s.url, path: s.path, secured: Boolean(s.secured?.trim()), php: s.phpVersion ?? null }));
}

/** Serves `site` (name.test) from `dir`. */
export function linkSite(bin: string, site: string, dir: string): void {
  run(bin, ['link', site, '--no-interaction', '--no-ansi'], dir);
}

/** Same folder, symlinks resolved (macOS /var vs /private/var). */
export function samePath(a: string, b: string): boolean {
  const real = (p: string) => {
    try {
      return realpathSync(p);
    } catch {
      return resolve(p);
    }
  };
  return real(a) === real(b);
}
