// Which terminal multiplexer orca runs in (tmux or the Rex terminal), and
// the pane operations the panel, `orca chat` and `orca open` use, routed to
// tmux.ts or rex.ts. tmux wins when both are set: a tmux started inside a
// Rex terminal inherits REX_* but its panes are tmux's.

import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { OrcaPaths } from '../config/paths.ts';
import * as rex from './rex.ts';
import * as tmux from './tmux.ts';

export type PaneHost = 'tmux' | 'rex';

const ORCA_BIN = fileURLToPath(new URL('../../bin/orca.js', import.meta.url));

export function paneHost(env: NodeJS.ProcessEnv = process.env): PaneHost | null {
  if (tmux.inTmux(env)) return 'tmux';
  if (rex.inRex(env)) return 'rex';
  return null;
}

/** Whether side panes can be opened here (inside tmux or Rex). */
export const inPanes = (env: NodeJS.ProcessEnv = process.env): boolean => paneHost(env) !== null;

/** Opens the panel on the right (`focus` false keeps the cursor where it was). Returns the pane id, or null if refused. */
export function openPanel(paths: OrcaPaths, opts: { focus?: boolean; percent?: number; callerRole?: string } = {}): string | null {
  const host = paneHost();
  if (host === 'tmux') return tmux.openPanel(paths, opts);
  if (host === 'rex') return rex.openPanel(paths, ORCA_BIN, opts);
  return null;
}

export function togglePanel(paths: OrcaPaths): 'opened' | 'closed' | 'failed' {
  const host = paneHost();
  if (host === 'tmux') return tmux.togglePanel(paths);
  if (host === 'rex') return rex.togglePanel(paths, ORCA_BIN);
  return 'failed';
}

export function openTerminal(paths: OrcaPaths, cwd: string, env: Record<string, string> = {}): 'opened' | 'moved' | 'focused' | 'failed' {
  const host = paneHost();
  if (host === 'tmux') return tmux.openTerminal(paths, cwd, env);
  if (host === 'rex') return rex.openTerminal(paths, cwd, env);
  return 'failed';
}

/** Whether this process's pane is the one you are typing in (null when unknown). */
export function paneFocused(): Promise<boolean | null> {
  const host = paneHost();
  if (host === 'tmux') return tmux.paneFocused();
  if (host === 'rex') return rex.blockFocused();
  return Promise.resolve(null);
}

/** Zooms this pane to fill its window, or back. */
export function zoomPane(): void {
  const host = paneHost();
  if (host === 'tmux') spawnSync('tmux', ['resize-pane', '-Z'], { stdio: 'ignore' });
  else if (host === 'rex') rex.zoomBlock();
}

/** The panel closes: undo what opening it changed (tmux's window look; nothing in Rex). */
export function panelClosed(): void {
  if (paneHost() === 'tmux') tmux.unstyleWindow();
}

function tmuxCapture(pane: string, colors: boolean): string[] | null {
  const r = spawnSync('tmux', ['capture-pane', '-p', ...(colors ? ['-e'] : []), '-t', pane], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.replace(/\n$/, '').split('\n') : null;
}

/** What this pane shows right now, plain and with colors, or null. */
export function capturePane(): { plain: string[]; ansi: string[] } | null {
  const host = paneHost();
  if (host === 'rex') return rex.captureBlock();
  const pane = process.env.TMUX_PANE;
  if (host !== 'tmux' || !pane) return null;
  const plain = tmuxCapture(pane, false);
  const ansi = plain && tmuxCapture(pane, true);
  return plain && ansi ? { plain, ansi } : null;
}

/** Opens `cmd` in a new tmux window / Rex tab. False outside both. */
export function openWindow(name: string, cwd: string, cmd: string[]): boolean {
  const host = paneHost();
  if (host === 'tmux') return spawnSync('tmux', ['new-window', '-n', name, '-c', cwd, ...cmd], { stdio: 'inherit' }).status === 0;
  if (host === 'rex') return rex.openWindow(name, cwd, cmd);
  return false;
}
