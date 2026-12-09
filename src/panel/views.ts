// Ink view pieces for `orca panel`: header, the task list, the expanded
// task, and the footer. Pure functions of their props; state and keys live
// in app.ts. Written with createElement (no JSX: Node runs our .ts files
// directly and can't compile JSX).

import { VERDICT_WORDS, type Verdict } from '../verification/evidence.ts';
import { cardLines } from '../verification/card.ts';
import { Box, Text } from 'ink';
import { createElement as h, type ReactElement, type ReactNode } from 'react';
import { type Heading, type PanelDetail, type PanelModel, type PanelRow, startOfDay } from './model.ts';
import { ACCENT, age, clip, GROUPS, MUTED, NEED_WORD, SOFT, SPINNER, STATUS, wrap } from './theme.ts';

/** One rendered line of a scrollable area, with a stable key. */
export interface Line {
  key: string;
  node: ReactNode;
}

/** Local time of day, e.g. 14:05. */
const clock = (iso: string): string => new Date(iso).toTimeString().slice(0, 5);
/** "at 14:05", or "yesterday 14:05" for a task that finished before today. */
const finishedAt = (iso: string, nowMs: number): string => `${Date.parse(iso) < startOfDay(nowMs) ? 'yesterday' : 'at'} ${clock(iso)}`;

const line = (key: string, node: ReactNode): Line => ({ key, node });
const blank = (key: string): Line => line(key, h(Text, null, ' '));

/** `focused`: you are in this pane (tmux); null when unknown. */
export function Header(props: { model: PanelModel; width: number; frame: number; focused?: boolean | null }): ReactElement {
  const { model, width } = props;
  const away = props.focused === false;
  const sched = model.scheduler.running
    ? h(Text, { color: '#87d787' }, '● scheduler')
    : h(Text, { color: '#ff8787' }, '○ scheduler off');
  const counts = [
    model.counts.attention ? h(Text, { key: 'a', color: GROUPS.attention.color, bold: true }, `${model.counts.attention} need you`) : null,
    model.counts.running ? h(Text, { key: 'r', color: ACCENT }, `${model.counts.running} running`) : null,
    model.counts.waiting ? h(Text, { key: 'w', color: GROUPS.waiting.color }, `${model.counts.waiting} waiting`) : null,
  ].filter(Boolean);
  return h(
    Box,
    // Bold double border while you are in the panel; a quiet one when you are in another pane.
    { borderStyle: away ? 'round' : 'double', borderColor: away ? '#5c6370' : model.counts.attention ? GROUPS.attention.color : ACCENT, paddingX: 1, flexDirection: 'column', width },
    h(
      Box,
      { justifyContent: 'space-between' },
      props.focused ? h(Text, { bold: true, color: '#1e2229', backgroundColor: ACCENT }, ' ▶ orca ') : h(Text, { bold: true, color: away ? MUTED : ACCENT }, '◆ orca'),
      sched,
    ),
    h(
      Box,
      { gap: 1 },
      ...(counts.length ? counts.flatMap((c, i) => (i ? [h(Text, { key: `s${i}`, color: MUTED }, '·'), c] : [c])) : [h(Text, { key: 'idle', color: SOFT }, 'all quiet')]),
    ),
    // Your local site shows a task's worktree, not your checkout: easy to forget, so always visible.
    ...model.previews.map((p) => h(Text, { key: `p-${p.url}`, color: PREVIEW, wrap: 'truncate-end' }, `◉ ${p.url} → ${p.task}  (b on it: back)`)),
  );
}

const PREVIEW = '#5fd7d7';

/** Rows the header takes: border, title, counts, one per preview. */
export function headerHeight(model: PanelModel | Error): number {
  return 4 + (model instanceof Error ? 0 : model.previews.length);
}

function rowGlyph(row: PanelRow, frame: number): ReactElement {
  const look = STATUS[row.status];
  return h(Text, { color: look.color }, look.spin ? (SPINNER[frame % SPINNER.length] as string) : look.glyph);
}

function badge(row: PanelRow): string {
  // A canceled task isn't asking for anything (its row says if it still holds your checkout).
  const need = row.items[0] && row.group !== 'canceled' ? NEED_WORD[row.items[0].kind] : null;
  const n = row.items.length > 1 && row.items[0]?.kind === 'approve-command' ? ` ×${row.items.length}` : '';
  return `${need ?? STATUS[row.status].word}${n}`;
}

/** A day or section heading: ▾ open / ▸ closed; a closed one says what it holds. */
function headingLine(row: PanelRow, isSel: boolean, inner: number): ReactElement {
  const hd = row.heading as Heading;
  const arrow = hd.open ? '▾' : '▸';
  const mark = h(Text, { color: isSel ? ACCENT : MUTED }, isSel ? '▌' : ' ');
  if (hd.level === 1) {
    const title = `${arrow} ${row.title}`;
    const rest = hd.open ? '' : `  ${clip(hd.summary, Math.max(0, inner - title.length - 3))}`;
    return h(Box, { width: inner }, mark, h(Text, { bold: true, color: isSel ? 'white' : SOFT }, title), h(Text, { color: MUTED }, rest));
  }
  const g = GROUPS[row.group];
  const title = ` ${arrow} ${g.title} `;
  const rest = hd.open ? '' : `  ${clip(hd.summary, Math.max(0, inner - title.length - String(hd.count).length - 3))}`;
  return h(Box, { width: inner }, mark, h(Text, { color: g.color, bold: true }, title), h(Text, { color: MUTED }, String(hd.count)), h(Text, { color: MUTED }, rest));
}

/** The task list as lines: day and section headings, two lines per visible task. */
export function listLines(model: PanelModel, selected: string | null, width: number, frame: number): { lines: Line[]; selectedAt: number } {
  const lines: Line[] = [];
  let selectedAt = 0;
  const inner = width - 2;
  let prev: PanelRow | null = null;
  for (const row of model.list) {
    const isSel = row.key === selected;
    if (row.heading) {
      // Space before a day, and before a section that follows tasks.
      if (prev && (row.heading.level === 1 || !prev.heading)) lines.push(blank(`gap-${row.key}`));
      if (isSel) selectedAt = lines.length;
      lines.push(line(`r-${row.key}`, headingLine(row, isSel, inner)));
      prev = row;
      continue;
    }
    prev = row;
    if (isSel) selectedAt = lines.length;
    const look = STATUS[row.status];
    const b = badge(row);
    const head = `${row.label} ${row.project}`;
    const titleWidth = Math.max(4, inner - head.length - b.length - 6);
    lines.push(
      line(
        `r-${row.key}`,
        h(
          Box,
          { width: inner },
          h(Text, { color: isSel ? ACCENT : MUTED }, isSel ? '▌' : ' '),
          rowGlyph(row, frame),
          h(Text, null, ' '),
          h(Text, { bold: true, color: isSel ? 'white' : undefined }, row.label),
          h(Text, { color: MUTED }, ` ${row.project} `),
          h(Text, { color: isSel ? 'white' : undefined, wrap: 'truncate-end' }, clip(row.title, titleWidth)),
          h(Box, { flexGrow: 1 }),
          h(Text, { color: look.color, bold: row.group === 'attention' }, b),
        ),
      ),
    );
    // A finished task: when. One that still holds your main checkout says so first (it is the useful part).
    const finished = (row.group === 'done' || row.group === 'canceled') && row.taskId !== null;
    const when = `${STATUS[row.status].word} ${finishedAt(row.updatedAt, model.builtAt)}`;
    const checkout = row.items.some((i) => i.kind === 'main-checkout');
    const detail = !finished ? row.line : checkout ? `has your main checkout · ${when}` : `${when} (${age(row.updatedAt, model.builtAt)} ago)`;
    lines.push(line(`d-${row.key}`, h(Text, { color: SOFT, wrap: 'truncate-end' }, `${isSel ? '▌' : ' '}   ${clip(detail, inner - 5)}`)));
  }
  if (!model.list.length) {
    lines.push(blank('e0'));
    lines.push(line('e1', h(Text, { color: MUTED }, '  No tasks yet.')));
    lines.push(line('e2', h(Text, { color: MUTED }, '  Ask the coordinator (orca chat)')));
    lines.push(line('e3', h(Text, { color: MUTED }, '  or: orca task add -p <project> -t …')));
  }
  return { lines, selectedAt };
}

function section(lines: Line[], key: string, title: string, color = ACCENT): void {
  lines.push(blank(`${key}-gap`));
  lines.push(line(`${key}-title`, h(Text, { color, bold: true }, title)));
}

const VERDICT_COLOR: Record<Verdict, string> = { verified: '#87d787', verified_notes: '#87d787', needs_eyes: '#ffd75f', not_done: '#ff8787' };

const FILE_COLOR: Record<string, string> = { M: '#ffd75f', A: '#87d787', '+': '#87d787', D: '#ff8787', R: '#87afff' };

/** The expanded task as lines, so it can scroll inside the pane. */
export function detailLines(d: PanelDetail, row: PanelRow | undefined, width: number): Line[] {
  const t = d.task;
  const inner = width - 2;
  const look = STATUS[t.status];
  const lines: Line[] = [];
  lines.push(
    line('title', h(Box, { width: inner }, h(Text, { bold: true, color: ACCENT }, `${t.id} `), h(Text, { color: MUTED }, t.project), h(Box, { flexGrow: 1 }), h(Text, { color: look.color, bold: true }, ` ${look.word} `))),
  );
  wrap(t.title, inner, 3).forEach((l, i) => lines.push(line(`t${i}`, h(Text, { bold: true }, l))));
  const facts = [
    `${t.agent}`,
    d.base ? `from ${d.base}` : null,
    d.pushBranch ? `→ ${d.pushBranch}` : null,
    d.skipTests ? 'no tests' : t.verificationSkipped ? 'not verified' : null,
    t.diffStat,
  ].filter(Boolean);
  wrap(facts.join(' · '), inner).forEach((l, i) => lines.push(line(`f${i}`, h(Text, { color: MUTED }, l))));

  if (row?.items.length) {
    section(lines, 'need', 'NEEDS YOU', '#ffd75f');
    row.items.forEach((item, i) => {
      // In full: you are deciding about exactly this.
      wrap(item.what, inner - 2).forEach((l, j) => lines.push(line(`n${i}-${j}`, h(Text, null, j ? `  ${l}` : `• ${l}`))));
      item.commands.forEach((c, j) =>
        wrap(c, inner - 4).forEach((l, k) => lines.push(line(`n${i}-c${j}-${k}`, h(Text, { color: ACCENT }, `${k ? '    ' : '  $ '}${l}`)))),
      );
    });
  }
  if (t.evidence) {
    // What orca itself checked (docs/verification.md); the agent's message below is only its claim.
    const ev = t.evidence;
    section(lines, 'ev', `EVIDENCE · ${VERDICT_WORDS[ev.verdict]}`, VERDICT_COLOR[ev.verdict]);
    if (ev.card) {
      // The review card: what changed, how orca checked it, what to try, what to watch.
      cardLines(ev.card).forEach((r, i) => wrap(r, inner).forEach((l, j) => lines.push(line(`card${i}-${j}`, h(Text, { color: r.startsWith('Try it') ? ACCENT : undefined }, j ? `          ${l}` : l)))));
    } else {
      if (!ev.reasons.length) lines.push(line('ev-ok', h(Text, { color: SOFT }, 'every criterion has machine evidence; nothing flagged')));
      ev.reasons.slice(0, 8).forEach((r, i) => wrap(r, inner - 2).forEach((l, j) => lines.push(line(`ev${i}-${j}`, h(Text, null, j ? `  ${l}` : `• ${l}`)))));
    }
    lines.push(line('ev-more', h(Text, { color: MUTED }, `  full report: orca evidence ${t.id}`)));
  }
  if (d.agentSays) {
    section(lines, 'agent', t.status === 'RUNNING' ? 'AGENT NOW' : t.evidence ? 'AGENT SAID (its claim)' : 'AGENT SAID');
    wrap(d.agentSays, inner, 60).forEach((l, i) => lines.push(line(`a${i}`, h(Text, null, l))));
  }
  if (d.files.length) {
    section(lines, 'files', `FILES ${d.files.length}`);
    d.files.slice(0, 20).forEach((f, i) => lines.push(line(`file${i}`, h(Text, null, h(Text, { color: FILE_COLOR[f.status] ?? MUTED }, `${f.status} `), clip(f.path, inner - 2)))));
    if (d.files.length > 20) lines.push(line('file-more', h(Text, { color: MUTED }, `  … ${d.files.length - 20} more`)));
  }
  if (t.verifications.length) {
    section(lines, 'tests', 'TESTS');
    t.verifications.slice(-3).forEach((v, i) => {
      const color = v.status === 'passed' ? '#87d787' : v.status === 'failed' ? '#ff8787' : MUTED;
      lines.push(line(`v${i}`, h(Text, null, h(Text, { color }, `${v.status} `), clip(v.command, inner - v.status.length - 1))));
    });
  }
  if (d.timeline.length) {
    section(lines, 'time', 'TIMELINE');
    d.timeline.forEach((e, i) => {
      const time = clock(e.at);
      lines.push(line(`tl${i}`, h(Text, null, h(Text, { color: MUTED }, `${time} `), clip(e.text, inner - 6))));
    });
  }
  if (t.description) {
    section(lines, 'desc', 'TASK');
    wrap(t.description, inner, 30).forEach((l, i) => lines.push(line(`desc${i}`, h(Text, { color: SOFT }, l))));
  }
  return lines;
}

/** Key hints, or the pending question / last message. */
export interface FooterProps {
  width: number;
  hints: [string, string][];
  prompt: string | null;
  /** A line being typed (commit message, branch name). */
  input: { prompt: string; value: string } | null;
  message: { text: string; error: boolean } | null;
  busy: string | null;
  frame: number;
}

/** The question / message lines, wrapped in full ([y/N] first, so it shows even in a narrow pane). */
function statusLines(p: FooterProps): { lines: string[]; color: string; bold: boolean } {
  const inner = p.width - 2;
  const max = 12;
  if (p.input) return { lines: wrap(`${p.input.prompt}:\n${p.input.value}▏`, inner, max), color: '#ffffff', bold: false };
  if (p.prompt) return { lines: wrap(`[y/N] ${p.prompt}`, inner, max), color: '#ffd75f', bold: true };
  if (p.busy) return { lines: wrap(`${SPINNER[p.frame % SPINNER.length] as string} ${p.busy}`, inner, max), color: ACCENT, bold: false };
  if (p.message) return { lines: wrap(p.message.text, inner, max), color: p.message.error ? '#ff8787' : '#87d787', bold: false };
  return { lines: [' '], color: SOFT, bold: false };
}

const MAX_HINT_ROWS = 3;

/** The key hints laid out in rows that fit the pane (wrapping, not cutting off keys). */
export function hintRows(hints: [string, string][], inner: number): [string, string][][] {
  const rows: [string, string][][] = [[]];
  let used = 0;
  for (const hint of hints) {
    const w = hint[0].length + hint[1].length + 3;
    if (used && used + w > inner) {
      if (rows.length === MAX_HINT_ROWS) break;
      rows.push([]);
      used = 0;
    }
    rows[rows.length - 1]?.push(hint);
    used += w;
  }
  return rows;
}

/** Rows the footer needs: the status lines plus the key hints. */
export function footerHeight(p: FooterProps): number {
  return statusLines(p).lines.length + hintRows(p.hints, p.width - 2).length;
}

export function Footer(props: FooterProps): ReactElement {
  const { width } = props;
  const inner = width - 2;
  const s = statusLines(props);
  const status = h(Box, { flexDirection: 'column' }, ...s.lines.map((l, i) => h(Text, { key: i, color: s.color, bold: s.bold }, l || ' ')));
  const rows = hintRows(props.hints, inner).map((row, i) =>
    h(Box, { key: `h${i}` }, ...row.map(([k, label]) => h(Text, { key: k, wrap: 'truncate-end' }, h(Text, { color: ACCENT, bold: true }, k), h(Text, { color: SOFT }, ` ${label}  `)))),
  );
  return h(Box, { flexDirection: 'column', width, paddingX: 1 }, status, ...rows);
}
