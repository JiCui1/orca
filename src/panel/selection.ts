// Click-and-drag text selection inside `orca panel`. The panel has the
// mouse (for the wheel and clicks), so the terminal's own selection does not
// reach it. Instead: on the first drag, take a copy of the pane's text from
// the multiplexer, show it with the dragged range highlighted, and copy the range to
// the clipboard (and tmux's paste buffer) when you let go. Like a terminal
// selection it runs in reading order from where you pressed to where you
// let go. The copy comes from tmux or Rex (panes.ts); outside both there is
// none to take; hold Shift to use the terminal's own selection there.

import { spawnSync } from 'node:child_process';
import { Box, Text } from 'ink';
import { createElement as h, type ReactElement } from 'react';
import { capturePane } from './panes.ts';

/** A screen cell, 1-based like mouse reports. */
export interface Point {
  x: number;
  y: number;
}

/** The pane's text: plain (to copy) and with colors (to show). */
export interface Screen {
  plain: string[];
  ansi: string[];
}

export interface Selection {
  screen: Screen;
  from: Point;
  to: Point;
}

/** What the pane shows right now (tmux or Rex), or null. */
export function captureScreen(): Screen | null {
  return capturePane();
}

/** Start and end of a selection in reading order. */
export function ordered(a: Point, b: Point): [Point, Point] {
  return a.y < b.y || (a.y === b.y && a.x <= b.x) ? [a, b] : [b, a];
}

/** The columns of row `y` that are selected: [start, end) 0-based, or null. */
function columnsOn(y: number, a: Point, b: Point, length: number): [number, number] | null {
  const [s, e] = ordered(a, b);
  if (y < s.y || y > e.y) return null;
  return [y === s.y ? s.x - 1 : 0, y === e.y ? e.x : length];
}

/** The selected text, lines trimmed at the end like a terminal copy. */
export function selectedText(plain: readonly string[], a: Point, b: Point): string {
  const [s, e] = ordered(a, b);
  const out: string[] = [];
  for (let y = s.y; y <= e.y; y++) {
    const chars = Array.from(plain[y - 1] ?? '');
    const cols = columnsOn(y, a, b, chars.length);
    if (cols) out.push(chars.slice(cols[0], cols[1]).join('').trimEnd());
  }
  return out.join('\n');
}

/** Puts text on the clipboard and in tmux's paste buffer (prefix ] pastes it). */
export function copySelection(text: string): boolean {
  const ok = spawnSync('pbcopy', { input: text }).status === 0;
  if (process.env.TMUX) spawnSync('tmux', ['load-buffer', '-'], { input: text });
  return ok;
}

/** The frozen screen with the selection highlighted (selected rows lose their colors until you let go). */
export function SelectionView(props: { sel: Selection; width: number; height: number }): ReactElement {
  const { sel, width, height } = props;
  const rows: ReactElement[] = [];
  for (let y = 1; y <= height; y++) {
    const plain = Array.from(sel.screen.plain[y - 1] ?? '');
    const cols = columnsOn(y, sel.from, sel.to, Math.max(plain.length, width));
    const padded = plain.concat(Array(Math.max(0, width - plain.length)).fill(' '));
    const content = cols
      ? h(
          Text,
          { wrap: 'truncate' },
          padded.slice(0, cols[0]).join(''),
          h(Text, { inverse: true }, padded.slice(cols[0], cols[1]).join('')),
          padded.slice(cols[1]).join(''),
        )
      : h(Text, { wrap: 'truncate' }, sel.screen.ansi[y - 1] || ' ');
    rows.push(h(Box, { key: y, height: 1, width }, content));
  }
  return h(Box, { flexDirection: 'column', width, height }, ...rows);
}
