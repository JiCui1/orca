// Opens / closes `orca panel` as a side pane in the current tmux window,
// and the terminal pane under it. Panes are marked with pane options
// (@orca_panel, @orca_term) so toggling finds them again, and @orca_role
// names them in the border ("orca chat", "orca panel", "terminal"), with
// the active pane highlighted. Only tmux's own CLI is used, with argument
// arrays.

import { execFile, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { OrcaPaths } from '../config/paths.ts';

const ORCA_BIN = fileURLToPath(new URL('../../bin/orca.js', import.meta.url));

export const inTmux = (env: NodeJS.ProcessEnv = process.env): boolean => Boolean(env.TMUX);

function tmux(args: string[]): string | null {
  const r = spawnSync('tmux', args, { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : null;
}

/**
 * The pane this process runs in (TMUX_PANE) when it belongs to this tmux
 * server, else '' (tmux then uses the current window). From a key binding
 * (run-shell) TMUX_PANE can be missing or point at another server's pane.
 */
function target(): string {
  const pane = process.env.TMUX_PANE;
  return pane && tmux(['display-message', '-p', '-t', pane, '#{pane_id}']) === pane ? pane : '';
}

/** The pane in the current window marked with `option` (e.g. @orca_panel), if any. */
function findMarked(option: string): string | null {
  const out = tmux(['list-panes', ...(target() ? ['-t', target()] : []), '-F', `#{pane_id} #{${option}}`]) ?? '';
  return out.split('\n').find((l) => l.endsWith(' 1'))?.split(' ')[0] ?? null;
}

/** The panel's pane id in the current window, if open. */
export const findPanelPane = (): string | null => findMarked('@orca_panel');

const ACTIVE = '#5fd7ff';
const ROLE = '#{?@orca_role,#{@orca_role},#{pane_current_command}}';
/**
 * Window options that make the active pane obvious: a label on every pane's
 * top border (highlighted on the active one), a bright active border, and a
 * slightly darker background on the inactive panes. Only this window.
 */
const WINDOW_LOOK: [string, string][] = [
  ['pane-border-status', 'top'],
  ['pane-border-lines', 'heavy'],
  ['pane-border-style', 'fg=#3e4452'],
  ['pane-active-border-style', `fg=${ACTIVE}`],
  ['pane-border-format', `#{?pane_active,#[fg=#1e2229 bg=${ACTIVE} bold] ▶ ${ROLE} #[default],#[fg=#a0a6b0]  ${ROLE} }`],
  ['window-style', 'bg=#16191e'],
  ['window-active-style', 'bg=default'],
];

function styleWindow(pane: string): void {
  for (const [k, v] of WINDOW_LOOK) tmux(['set-option', '-w', '-t', pane, k, v]);
}

/** Puts the window's look back (when the panel closes). */
export function unstyleWindow(pane: string = target()): void {
  if (!pane) return;
  for (const [k] of WINDOW_LOOK) tmux(['set-option', '-wu', '-t', pane, k]);
}

function setRole(pane: string, role: string): void {
  tmux(['set-option', '-p', '-t', pane, '@orca_role', role]);
}

/** Whether this process's pane is the one you are typing in (null outside tmux). Async: polled. */
export function paneFocused(): Promise<boolean | null> {
  const pane = process.env.TMUX_PANE;
  if (!pane) return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile('tmux', ['display-message', '-p', '-t', pane, '#{&&:#{pane_active},#{window_active}}'], (err, out) => resolve(err ? null : out.trim() === '1'));
  });
}

/**
 * Opens the panel on the right. `focus` false keeps the cursor where it was
 * (used by `orca chat`). Returns the pane id, or null if tmux refused.
 */
export function openPanel(paths: OrcaPaths, opts: { focus?: boolean; percent?: number; /** Label for the pane we split from, e.g. "orca chat". */ callerRole?: string } = {}): string | null {
  const existing = findPanelPane();
  if (existing) return existing;
  if (opts.callerRole && target()) setRole(target(), opts.callerRole);
  const pane = tmux([
    'split-window', '-h', ...(opts.focus ? [] : ['-d']), '-l', `${opts.percent ?? 38}%`,
    ...(target() ? ['-t', target()] : []),
    '-P', '-F', '#{pane_id}',
    // A human pane: never inherits the agent markers; same orca home as this process.
    '-e', `ORCA_HOME=${paths.home}`, '-e', 'ORCA=', '-e', 'ORCA_COORDINATOR=',
    process.execPath, ORCA_BIN, 'panel',
  ]);
  if (!pane) return null;
  tmux(['set-option', '-p', '-t', pane, '@orca_panel', '1']);
  setRole(pane, 'orca panel');
  styleWindow(pane);
  return pane;
}

const SHELLS = new Set(['zsh', 'bash', 'fish', 'sh']);

/**
 * Opens a shell pane under the panel in `cwd` (the task's worktree), or,
 * if one is open, focuses it and `cd`s there when it sits at a prompt.
 * The shell is a human one: agent markers are cleared.
 */
export function openTerminal(paths: OrcaPaths, cwd: string, env: Record<string, string> = {}): 'opened' | 'moved' | 'focused' | 'failed' {
  const existing = findMarked('@orca_term');
  if (existing) {
    tmux(['select-pane', '-t', existing]);
    const cmd = tmux(['display-message', '-p', '-t', existing, '#{pane_current_command}']) ?? '';
    if (!SHELLS.has(cmd)) return 'focused';
    tmux(['send-keys', '-t', existing, '-l', `cd '${cwd.replace(/'/g, "'\\''")}'`]);
    tmux(['send-keys', '-t', existing, 'Enter']);
    return 'moved';
  }
  const pane = tmux([
    'split-window', '-v', '-l', '40%', ...(target() ? ['-t', target()] : []), '-c', cwd, '-P', '-F', '#{pane_id}',
    '-e', `ORCA_HOME=${paths.home}`, '-e', 'ORCA=', '-e', 'ORCA_COORDINATOR=',
    ...Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]), // e.g. the project's Node (VP_NODE_VERSION)
  ]);
  if (!pane) return 'failed';
  tmux(['set-option', '-p', '-t', pane, '@orca_term', '1']);
  setRole(pane, 'terminal');
  return 'opened';
}

/** Closes the panel if open, else opens it focused. Returns what happened. */
export function togglePanel(paths: OrcaPaths): 'opened' | 'closed' | 'failed' {
  const pane = findPanelPane();
  if (pane) {
    unstyleWindow(pane);
    return tmux(['kill-pane', '-t', pane]) === null ? 'failed' : 'closed';
  }
  return openPanel(paths, { focus: true }) ? 'opened' : 'failed';
}
