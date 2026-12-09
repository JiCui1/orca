// Terminal output helpers: colors, tables, JSON, and interactive prompts.

import { createInterface } from 'node:readline/promises';
import type { TaskStatus } from '../domain/task-states.ts';

const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const wrap = (code: string) => (s: string) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : s);
export const c = {
  bold: wrap('1'),
  dim: wrap('2'),
  red: wrap('31'),
  green: wrap('32'),
  yellow: wrap('33'),
  blue: wrap('34'),
  cyan: wrap('36'),
};

export function statusColor(status: TaskStatus): (s: string) => string {
  switch (status) {
    case 'RUNNING':
    case 'VERIFYING':
    case 'REPAIRING':
      return c.blue;
    case 'NEEDS_APPROVAL':
    case 'BLOCKED':
    case 'COMMITTED':
      return c.yellow;
    case 'REVIEW_READY':
    case 'DONE':
    case 'PUSHED':
      return c.green;
    case 'FAILED':
    case 'CANCELED':
      return c.red;
    default:
      return (s) => s;
  }
}

// eslint-disable-next-line no-control-regex -- matching ANSI escape codes is the point
const ANSI_RE = /\x1b\[[0-9;]*m/g;
const visibleLength = (s: string) => s.replace(ANSI_RE, '').length;

/** Renders rows as aligned columns. */
export function table(headers: string[], rows: string[][]): string {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => visibleLength(r[i] ?? ''))));
  const line = (cells: string[]) =>
    cells.map((cell, i) => cell + ' '.repeat(Math.max(0, (widths[i] ?? 0) - visibleLength(cell)))).join('  ').trimEnd();
  return [c.dim(line(headers)), ...rows.map(line)].join('\n');
}

export function printJson(value: unknown): void {
  console.log(JSON.stringify(value, null, 2));
}

export function ago(iso: string | null, nowMs = Date.now()): string {
  if (!iso) return '-';
  const s = Math.max(0, Math.round((nowMs - Date.parse(iso)) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h${Math.floor((s % 3600) / 60)}m`;
  return `${Math.floor(s / 86400)}d`;
}

/** Asks a yes/no question. Non-interactive stdin counts as "no". */
export async function confirm(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  const answer = (await ask(`${question} [y/N] `)).trim().toLowerCase();
  return answer === 'y' || answer === 'yes';
}

/** Asks for a line of input, with an editable default. */
export async function ask(question: string, defaultValue = ''): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    if (defaultValue) rl.write(defaultValue);
    return (await rl.question(question)).trim() || defaultValue;
  } finally {
    rl.close();
  }
}
