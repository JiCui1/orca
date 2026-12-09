// Colors, glyphs and small text helpers for `orca panel`. One place so the
// panel looks consistent; Ink colors are chalk names or hex.

import type { TaskStatus } from '../domain/task-states.ts';
import type { Group } from './model.ts';

export const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

export const ACCENT = '#5fd7ff';
// Fixed hex, not the terminal's "gray" (bright black), which many dark
// themes draw almost the same color as the background.
/** Secondary text: project names, second lines, timestamps. */
export const MUTED = '#a0a6b0';
/** Labels next to keys and other quiet text, still readable. */
export const SOFT = '#c3c8d0';

export const GROUPS: Record<Group, { title: string; color: string }> = {
  attention: { title: 'NEEDS YOU', color: '#ffd75f' },
  running: { title: 'RUNNING', color: ACCENT },
  waiting: { title: 'WAITING', color: '#87afd7' },
  done: { title: 'DONE', color: '#b4bcc8' },
  canceled: { title: 'CANCELED', color: '#8a929e' },
};

interface StatusLook {
  glyph: string;
  color: string;
  /** Short word shown as a badge. */
  word: string;
  /** Animated (spinner instead of glyph). */
  spin?: boolean;
}

export const STATUS: Record<TaskStatus | 'PAUSED' | 'INTAKE', StatusLook> = {
  NEEDS_APPROVAL: { glyph: '◆', color: '#ffd75f', word: 'approve' },
  REVIEW_READY: { glyph: '●', color: '#87d787', word: 'review' },
  DONE: { glyph: '✓', color: '#87d787', word: 'done' },
  COMMITTED: { glyph: '↑', color: '#87afff', word: 'push' },
  BLOCKED: { glyph: '■', color: '#ff8787', word: 'blocked' },
  RUNNING: { glyph: '●', color: ACCENT, word: 'running', spin: true },
  VERIFYING: { glyph: '●', color: '#d7afff', word: 'testing', spin: true },
  REPAIRING: { glyph: '↻', color: '#d7afff', word: 'repair' },
  READY: { glyph: '○', color: '#87afd7', word: 'ready' },
  QUEUED: { glyph: '◌', color: '#87afd7', word: 'queued' },
  PUSHED: { glyph: '✓', color: '#87d787', word: 'pushed' },
  CANCELED: { glyph: '✕', color: '#b4bcc8', word: 'canceled' },
  FAILED: { glyph: '✗', color: '#ff8787', word: 'failed' },
  CONTINUED: { glyph: '→', color: '#87afd7', word: 'continued' },
  PAUSED: { glyph: '⏸', color: '#ffd75f', word: 'paused' },
  INTAKE: { glyph: '✦', color: '#ffd75f', word: 'new' },
};

/** Words for what the human should do, by inbox kind. */
export const NEED_WORD: Record<string, string> = {
  'approve-command': 'approve',
  'run-tests': 'tests?',
  review: 'review',
  push: 'push',
  'usage-limit': 'limit',
  blocked: 'blocked',
  'agent-paused': 'paused',
  'main-checkout': 'checkout',
  'pull-request': 'PR',
  intake: 'new',
};

/** Cuts to `width` columns with an ellipsis (plain text; panel strings have no ANSI). */
export function clip(text: string, width: number): string {
  const s = text.replace(/\s+/g, ' ').trim();
  if (width <= 1) return s.slice(0, Math.max(0, width));
  return [...s].length > width ? `${[...s].slice(0, width - 1).join('')}…` : s;
}

/** Word-wraps plain text to `width` (long words such as paths are broken, not cut), keeping blank lines, at most `max` lines. */
export function wrap(text: string, width: number, max = Infinity): string[] {
  const out: string[] = [];
  for (const para of text.split('\n')) {
    if (!para.trim()) {
      if (out.length && out.at(-1) !== '') out.push('');
      continue;
    }
    let line = '';
    for (const word of para.trim().split(/\s+/)) {
      if (line && line.length + 1 + word.length > width) {
        out.push(line);
        line = '';
      }
      let rest = line ? `${line} ${word}` : word;
      while ([...rest].length > width) {
        out.push([...rest].slice(0, width).join(''));
        rest = [...rest].slice(width).join('');
      }
      line = rest;
    }
    if (line) out.push(line);
  }
  while (out.at(-1) === '') out.pop();
  return out.length > max ? [...out.slice(0, max - 1), clip(out.slice(max - 1).join(' '), width)] : out;
}

/** "3m", "2h", "4d". */
export function age(iso: string, nowMs: number): string {
  const s = Math.max(0, Math.round((nowMs - Date.parse(iso)) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86_400)}d`;
}
