import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OrcaPaths } from '../../src/config/paths.ts';
import { inPanes, paneHost } from '../../src/panel/panes.ts';
import { humanEnv, PANEL_LABEL, panelSplitArgs, rexBinary, TERMINAL_LABEL, terminalSplitArgs } from '../../src/panel/rex.ts';

const paths = { home: '/h/.orca' } as OrcaPaths;

describe('pane host', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('is tmux, Rex or nothing; tmux wins inside a Rex terminal', () => {
    expect(paneHost({})).toBeNull();
    expect(inPanes({})).toBe(false);
    expect(paneHost({ REX_SESSION: 'session:1', REX_BLOCK: 'block:1' })).toBe('rex');
    expect(paneHost({ REX_SESSION: 'session:1' })).toBeNull(); // no block to split from
    expect(paneHost({ REX_BLOCK: 'block:1' })).toBe('rex'); // newer Rex sets only the block
    expect(paneHost({ TMUX: '/tmp/tmux-501/default,1,0' })).toBe('tmux');
    expect(paneHost({ TMUX: '/tmp/tmux-501/default,1,0', REX_SESSION: 'session:1', REX_BLOCK: 'block:1' })).toBe('tmux');
  });
});

describe('Rex panes', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('opens the panel as a labeled human block right of this one', () => {
    vi.stubEnv('REX_SESSION', 'session:1');
    const a = panelSplitArgs(paths, '/orca/bin/orca.js', 'block:me', { focus: false });
    expect(a.slice(0, 5)).toEqual(['split', '-s', 'session:1', '-b', 'block:me']);
    expect(a).toContain('--split=right');
    expect(a).toContain('--focus=false');
    expect(a[a.indexOf('--label') + 1]).toBe(PANEL_LABEL);
    // The panel is a human pane: agent markers cleared, same orca home.
    expect(a.slice(a.indexOf('--') + 1)).toEqual(['env', '-u', 'ORCA', '-u', 'ORCA_COORDINATOR', 'ORCA_HOME=/h/.orca', process.execPath, '/orca/bin/orca.js', 'panel']);
  });

  it('opens the terminal below in the worktree with the project env', () => {
    vi.stubEnv('REX_SESSION', 'session:1');
    vi.stubEnv('SHELL', '/bin/zsh');
    const a = terminalSplitArgs(paths, 'block:panel', '/w/T3', { VP_NODE_VERSION: '22' });
    expect(a).toContain('--split=below');
    expect(a[a.indexOf('-c') + 1]).toBe('/w/T3');
    expect(a[a.indexOf('--label') + 1]).toBe(TERMINAL_LABEL);
    expect(a.slice(a.indexOf('--') + 1)).toEqual([...humanEnv(paths, { VP_NODE_VERSION: '22' }), '/bin/zsh', '-l']);
    expect(humanEnv(paths, { VP_NODE_VERSION: '22' }).at(-1)).toBe('VP_NODE_VERSION=22');
  });

  it('finds the rex CLI without it on PATH (a Rex key action runs with a bare PATH)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'orca-rex-'));
    mkdirSync(join(dir, 'bin'));
    writeFileSync(join(dir, 'bin', 'rex'), '');
    expect(rexBinary({ REX_BIN_DIR: join(dir, 'bin'), PATH: '/usr/bin:/bin' })).toBe(join(dir, 'bin', 'rex'));
    expect(rexBinary({ PATH: `/nowhere:${join(dir, 'bin')}` })).toBe(join(dir, 'bin', 'rex'));
  });
});
