// The Rex terminal (https://www.superlogical.com/rex) counterpart of
// tmux.ts: opens / closes `orca panel` as a block on the right of the
// current Rex window, and the terminal block under it. Blocks are found
// again by their label ("orca panel", "orca terminal"). Rex sets REX_BLOCK
// in every terminal it opens (older versions also REX_SESSION); the rex CLI
// takes a block ID wherever a session goes (it uses that block's session).
// Only the `rex` CLI is used, with argument arrays.

import { execFile, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import type { OrcaPaths } from '../config/paths.ts';

export const PANEL_LABEL = 'orca panel';
export const TERMINAL_LABEL = 'orca terminal';

export const inRex = (env: NodeJS.ProcessEnv = process.env): boolean => Boolean(env.REX_BLOCK);

const session = (): string => process.env.REX_SESSION || process.env.REX_BLOCK || '';

/**
 * The rex CLI: REX_BIN_DIR (set in Rex terminals), then PATH, then where
 * the Rex server installs it on macOS. A Rex key action runs orca with the
 * server's bare PATH (/usr/bin:/bin…), which has no rex on it.
 */
export function rexBinary(env: NodeJS.ProcessEnv = process.env): string {
  const dirs = [env.REX_BIN_DIR, ...(env.PATH ?? '').split(delimiter), join(homedir(), 'Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS')];
  for (const dir of dirs) if (dir && existsSync(join(dir, 'rex'))) return join(dir, 'rex');
  return 'rex';
}

let bin: string | undefined;
const rexBin = (): string => (bin ??= rexBinary());

function rex(args: string[]): string | null {
  const r = spawnSync(rexBin(), args, { encoding: 'utf8', timeout: 10_000 });
  return r.status === 0 ? r.stdout : null;
}

function json<T>(args: string[]): T | null {
  const out = rex(args);
  if (out === null) return null;
  try {
    return JSON.parse(out) as T;
  } catch {
    return null;
  }
}

interface BlockInfo {
  block_id: string;
  label?: string;
  window_id?: string;
}

/** The window our own block (REX_BLOCK) is in, or null if Rex doesn't know it. */
function ownWindow(): string | null {
  const block = process.env.REX_BLOCK;
  if (!block) return null;
  return json<{ block?: BlockInfo }>(['block', 'inspect', '-s', session(), block, '--json'])?.block?.window_id ?? null;
}

/** The block labeled `label` in our window, if any. */
function findLabeled(label: string): string | null {
  const win = ownWindow();
  if (!win) return null;
  const blocks = json<{ blocks?: BlockInfo[] }>(['block', 'ls', '-s', session(), '-w', win, '--json'])?.blocks ?? [];
  return blocks.find((b) => b.label === label)?.block_id ?? null;
}

export const findPanelBlock = (): string | null => findLabeled(PANEL_LABEL);

/**
 * `env` prefix for a human block: never inherits the agent markers, same
 * orca home as this process, plus `extra` (e.g. the project's Node).
 * Rex has no per-split environment option, so `env` sets it.
 */
export function humanEnv(paths: OrcaPaths, extra: Record<string, string> = {}): string[] {
  return ['env', '-u', 'ORCA', '-u', 'ORCA_COORDINATOR', `ORCA_HOME=${paths.home}`, ...Object.entries(extra).map(([k, v]) => `${k}=${v}`)];
}

/** `rex split` arguments that open the panel right of `anchor`. */
export function panelSplitArgs(paths: OrcaPaths, orcaBin: string, anchor: string, opts: { focus?: boolean; percent?: number }): string[] {
  return [
    'split', '-s', session(), '-b', anchor, '--split=right', '--ratio', String(opts.percent ?? 38),
    '--label', PANEL_LABEL, `--focus=${opts.focus ? 'true' : 'false'}`, '--json',
    '--', ...humanEnv(paths), process.execPath, orcaBin, 'panel',
  ];
}

/** `rex split` arguments that open a login shell in `cwd` below `anchor`. */
export function terminalSplitArgs(paths: OrcaPaths, anchor: string, cwd: string, env: Record<string, string>): string[] {
  return [
    'split', '-s', session(), '-b', anchor, '--split=below', '--ratio', '40', '-c', cwd,
    '--label', TERMINAL_LABEL, '--json',
    '--', ...humanEnv(paths, env), process.env.SHELL || '/bin/zsh', '-l',
  ];
}

function split(args: string[]): string | null {
  return json<{ block_ids?: string[] }>(args)?.block_ids?.[0] ?? null;
}

/** Opens the panel on the right of this block. Returns its block id, or null if Rex refused. */
export function openPanel(paths: OrcaPaths, orcaBin: string, opts: { focus?: boolean; percent?: number } = {}): string | null {
  const anchor = process.env.REX_BLOCK;
  if (!anchor) return null;
  return findPanelBlock() ?? split(panelSplitArgs(paths, orcaBin, anchor, opts));
}

/** Closes the panel if open, else opens it focused. */
export function togglePanel(paths: OrcaPaths, orcaBin: string): 'opened' | 'closed' | 'failed' {
  const block = findPanelBlock();
  if (block) return rex(['block', 'close', '-s', session(), block]) === null ? 'failed' : 'closed';
  return openPanel(paths, orcaBin, { focus: true }) ? 'opened' : 'failed';
}

const SHELLS = new Set(['zsh', 'bash', 'fish', 'sh', '-zsh', '-bash']);

/** Like tmux.ts#openTerminal: a shell block under the panel in `cwd`, or focus (and cd) the open one. */
export function openTerminal(paths: OrcaPaths, cwd: string, env: Record<string, string> = {}): 'opened' | 'moved' | 'focused' | 'failed' {
  const existing = findLabeled(TERMINAL_LABEL);
  if (existing) {
    rex(['focus', '-s', session(), existing]);
    const proc = json<{ foreground?: { name?: string } }>(['block', 'call', '-s', session(), '-b', existing, 'process']);
    if (!SHELLS.has(proc?.foreground?.name ?? '')) return 'focused';
    rex(['send', '-s', session(), '-b', existing, `cd '${cwd.replace(/'/g, "'\\''")}'`]);
    rex(['send-key', '-s', session(), '-b', existing, 'enter']);
    return 'moved';
  }
  const anchor = process.env.REX_BLOCK;
  if (!anchor) return 'failed';
  return split(terminalSplitArgs(paths, anchor, cwd, env)) ? 'opened' : 'failed';
}

/** Whether this block is the focused block of the session's active window (null if unknown). Async: polled. */
export function blockFocused(): Promise<boolean | null> {
  const block = process.env.REX_BLOCK;
  if (!block) return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile(rexBin(), ['session', 'inspect', session(), '--json'], { timeout: 5_000 }, (err, out) => {
      if (err) return resolve(null);
      try {
        const s = JSON.parse(out) as { active_window_id?: string; windows?: { window_id: string; focused_block_id?: string }[] };
        const win = s.windows?.find((w) => w.window_id === s.active_window_id);
        resolve(win ? win.focused_block_id === block : null);
      } catch {
        resolve(null);
      }
    });
  });
}

/** Zooms this block to fill its window, or back. */
export function zoomBlock(): void {
  const block = process.env.REX_BLOCK;
  if (block) rex(['zoom', '-s', session(), block]);
}

/** What this block shows right now: plain text and with colors (SGR codes), line by line. */
export function captureBlock(): { plain: string[]; ansi: string[] } | null {
  const block = process.env.REX_BLOCK;
  if (!block) return null;
  const lines = (out: string | null) => out?.replace(/\r/g, '').replace(/\n$/, '').split('\n') ?? null;
  const plain = lines(rex(['capture', '-s', session(), '-b', block]));
  const ansi = plain && lines(rex(['capture', '-s', session(), '-b', block, '--format=vt']));
  return plain && ansi ? { plain, ansi } : null;
}

/** Opens `cmd` in a new Rex tab named `name`, in `cwd`. */
export function openWindow(name: string, cwd: string, cmd: string[]): boolean {
  return rex(['window', 'new', '-s', session(), name, '-c', cwd, '--', ...cmd]) !== null;
}
