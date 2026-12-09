// `orca panel`: a live terminal side panel (Ink) showing every task by what
// it needs, with details on Enter and a few safe actions. It polls the
// database once a second; no agent or model is involved. State and keys
// live here; drawing is in views.ts, actions in actions.ts.

import { spawnSync } from 'node:child_process';
import { Box, render, Text, useAnimation, useApp, useInput, useStdin, useWindowSize } from 'ink';
import { createElement as h, type ReactElement, useEffect, useMemo, useRef, useState } from 'react';
import { getTask } from '../db/tasks.ts';
import type { OrcaContext } from '../scheduler/context.ts';
import { actionsFor, type ActionResult, type PanelAction } from './actions.ts';
import { buildIntakeDetail, type IntakeDetail, intakeDetailLines } from './intake-detail.ts';
import { buildPanelDetail, buildPanelModel, type PanelDetail, type PanelModel, type PanelRow } from './model.ts';
import { MOUSE_OFF, MOUSE_ON, type MouseEvent, parseMouse, rowKeyAt } from './mouse.ts';
import { captureScreen, copySelection, type Point, type Selection, SelectionView, selectedText } from './selection.ts';
import { MUTED } from './theme.ts';
import { inPanes, panelClosed, paneFocused, zoomPane } from './panes.ts';
import { isHeading } from './sections.ts';
import { detailLines, Footer, footerHeight, type FooterProps, Header, headerHeight, type Line, listLines } from './views.ts';

const POLL_MS = 1000;
const FOCUS_POLL_MS = 250;
const WHEEL_LINES = 3;

/** What ⏎ expands: a task, or an intake item (a drafted task or a question for the ticket). */
type DetailTarget = { task: number } | { intake: number };
function detailTarget(row: PanelRow): DetailTarget | null {
  if (row.taskId) return { task: row.taskId };
  const intake = row.items[0]?.intake;
  return intake === undefined ? null : { intake };
}

/** Turns terminal mouse reporting on while the panel runs (real terminals only). */
function setMouse(on: boolean): void {
  if (process.stdout.isTTY) process.stdout.write(on ? MOUSE_ON : MOUSE_OFF);
}

function safeModel(ctx: OrcaContext, toggled: ReadonlySet<string> = new Set()): PanelModel | Error {
  try {
    return buildPanelModel(ctx, Date.now(), { toggled });
  } catch (err) {
    return err instanceof Error ? err : new Error(String(err));
  }
}

/** Shows `lines` scrolled so that line `focus` is visible. */
function Viewport(props: { lines: Line[]; height: number; offset: number }): ReactElement {
  const visible = props.lines.slice(props.offset, props.offset + props.height);
  return h(Box, { flexDirection: 'column', height: props.height, paddingX: 1, overflow: 'hidden' }, ...visible.map((l) => h(Box, { key: l.key }, l.node)));
}

function App({ ctx }: { ctx: OrcaContext }): ReactElement {
  const { exit, suspendTerminal } = useApp();
  const { stdin } = useStdin();
  const { columns, rows } = useWindowSize();
  const { frame } = useAnimation({ interval: 120 });
  const [model, setModel] = useState<PanelModel | Error>(() => safeModel(ctx));
  const [selected, setSelected] = useState<string | null>(null);
  const [detail, setDetail] = useState<PanelDetail | IntakeDetail | null>(null);
  const [scroll, setScroll] = useState(0);
  const [pending, setPending] = useState<PanelAction | null>(null);
  /** A line being typed for an action (commit message, branch). */
  const [editing, setEditing] = useState<{ action: PanelAction; value: string } | null>(null);
  const [focused, setFocused] = useState<boolean | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const seen = useRef<Set<string> | null>(null);
  /** Headings opened or closed by the human (⏎ / click on one toggles it; see sections.ts). */
  const toggled = useRef(new Set<string>());
  const detailId = useRef<DetailTarget | null>(null);
  /** What the body shows now, for mouse hit-testing and scroll limits. */
  const view = useRef<{ lines: Line[]; offset: number; maxScroll: number }>({ lines: [], offset: 0, maxScroll: 0 });
  /** Mouse drag-select: where the button went down, and the selection once you drag. */
  const press = useRef<Point | null>(null);
  const selRef = useRef<Selection | null>(null);
  const [sel, setSel] = useState<Selection | null>(null);
  const loadDetail = (t: DetailTarget) => ('task' in t ? buildPanelDetail(ctx, t.task) : buildIntakeDetail(ctx, t.intake));
  const openDetail = (id: DetailTarget | null) => {
    detailId.current = id;
    setScroll(0);
    if (id === null) return setDetail(null);
    try {
      setDetail(loadDetail(id));
    } catch (err) {
      detailId.current = null;
      setMessage({ text: err instanceof Error ? err.message : String(err), error: true });
    }
  };

  const refresh = () => {
    const m = safeModel(ctx, toggled.current);
    setModel(m);
    if (m instanceof Error) return;
    // Ring the terminal bell (tmux flags the window) when something new needs you.
    const now = new Set(m.rows.filter((r) => r.group === 'attention').map((r) => `${r.key}:${r.status}:${r.items.length}`));
    if (seen.current && [...now].some((k) => !seen.current?.has(k))) {
      process.stdout.write('\x07');
      const fresh = m.rows.find((r) => r.group === 'attention' && !seen.current?.has(`${r.key}:${r.status}:${r.items.length}`));
      if (fresh) setMessage({ text: `${fresh.label} needs you: ${fresh.line}`, error: false });
    }
    seen.current = now;
    if (detailId.current !== null) {
      try {
        setDetail(loadDetail(detailId.current));
      } catch {
        openDetail(null);
      }
    }
  };
  // The interval calls the latest refresh (it closes over fresh state).
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  useEffect(() => {
    const timer = setInterval(() => refreshRef.current(), POLL_MS);
    return () => clearInterval(timer);
  }, []);
  // Whether you are in this pane (tmux / Rex), so the header can show it.
  useEffect(() => {
    if (!inPanes()) return;
    let alive = true;
    const poll = () => void paneFocused().then((f) => alive && setFocused(f));
    poll();
    const timer = setInterval(poll, FOCUS_POLL_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, []);

  // Mouse: wheel scrolls, click selects (click the selected row to open it).
  const onMouseRef = useRef<(e: MouseEvent) => void>(() => {});
  useEffect(() => {
    setMouse(true);
    const onData = (chunk: string | Buffer) => {
      for (const e of parseMouse(chunk.toString())) onMouseRef.current(e);
    };
    stdin.on('data', onData);
    const off = () => setMouse(false);
    process.on('exit', off);
    return () => {
      stdin.off('data', onData);
      process.off('exit', off);
      off();
    };
  }, [stdin]);

  // Headings are in the list too: select one and ⏎ (or click it) to open or close it.
  const rowsList = model instanceof Error ? [] : model.list;
  const current = rowsList.find((r) => r.key === selected) ?? rowsList.find((r) => !r.heading) ?? rowsList[0];
  useEffect(() => {
    if (!selected && current) setSelected(current.key);
  }, [selected, rowsList]);

  const width = Math.max(30, columns);
  // Footer height depends on the message (wrapped in full); the list gets the rest.
  const typing = editing ? { prompt: editing.action.input?.prompt ?? '', value: editing.value } : null;
  const footerBase = { width, prompt: pending?.confirm ?? null, input: typing, message, busy, frame };
  const actions = useMemo(() => {
    if (!current) return [];
    try {
      return actionsFor(ctx, current);
    } catch {
      return [];
    }
  }, [ctx, current]);

  /** Key hints: this task's actions and diff first (they matter most), then moving around. */
  const hintsFor = (scrollHint: string): [string, string][] =>
    editing
      ? [['⏎', 'ok'], ['esc', 'cancel'], ['^U', 'clear']]
      : [
          ...(detail ? ([['↑↓', scrollHint]] as [string, string][]) : []),
          ...actions.map((a): [string, string] => [a.key, a.label]),
          ...(current?.taskId ? ([['g', 'diff']] as [string, string][]) : []),
          ...(detail ? ([['esc', 'back']] as [string, string][]) : ([['⏎', 'open']] as [string, string][])),
          ['q', 'quit'],
          ...(inPanes() ? ([['z', 'zoom']] as [string, string][]) : []),
          ...(detail ? [] : ([['↑↓', scrollHint]] as [string, string][])),
        ];
  // The footer wraps its hints; size the body for the longest scroll label.
  const bodyHeight = Math.max(3, rows - headerHeight(model) - footerHeight({ ...footerBase, hints: hintsFor('scroll 100%') }));

  /** Starts an action: ask for text, ask y/N, or run. */
  const start = (action: PanelAction) => {
    if (action.input) return setEditing({ action, value: action.input.initial });
    if (action.confirm) return setPending(action);
    void run(action, '');
  };

  const run = async (action: PanelAction, text: string) => {
    setBusy(`${action.label}…`);
    setMessage(null);
    try {
      const result: ActionResult = await action.run(text);
      if (typeof result === 'string') setMessage({ text: result, error: false });
      else start(result); // a follow-up question, e.g. "Push to …?"
    } catch (err) {
      setMessage({ text: err instanceof Error ? err.message : String(err), error: true });
    } finally {
      setBusy(null);
      refresh();
    }
  };

  const showDiff = async () => {
    if (!current?.taskId) return;
    const t = getTask(ctx.db, current.taskId);
    if (!t.workspacePath || !t.baseCommit) return setMessage({ text: 'no workspace to diff', error: true });
    const ws = t.workspacePath;
    const base = t.baseCommit;
    setMouse(false);
    await suspendTerminal(() => {
      spawnSync('git', ['-C', ws, '-c', 'core.pager=less -R', 'diff', base], { stdio: 'inherit' });
    });
    setMouse(true);
  };

  const idx = Math.max(0, rowsList.findIndex((r) => r.key === current?.key));
  const move = (d: number) => {
    const next = rowsList[Math.min(rowsList.length - 1, Math.max(0, idx + d))];
    if (next) setSelected(next.key);
  };
  const scrollBy = (d: number) => setScroll((s) => Math.max(0, Math.min(view.current.maxScroll, s + d)));

  const updateSel = (next: Selection | null) => {
    selRef.current = next;
    setSel(next);
  };

  onMouseRef.current = (e) => {
    if (e.kind === 'press') {
      press.current = { x: e.x, y: e.y };
      return;
    }
    if (e.kind === 'drag') {
      const at = { x: Math.max(1, Math.min(width, e.x)), y: Math.max(1, Math.min(rows, e.y)) };
      if (selRef.current) return updateSel({ ...selRef.current, to: at });
      if (!press.current) return;
      const screen = captureScreen();
      if (!screen) {
        press.current = null;
        return setMessage({ text: 'to select text here, hold Shift while you drag', error: false });
      }
      return updateSel({ screen, from: press.current, to: at });
    }
    if (e.kind === 'release') {
      const done = selRef.current;
      const down = press.current;
      press.current = null;
      if (done) {
        updateSel(null);
        const text = selectedText(done.screen.plain, done.from, done.to);
        if (!text.trim()) return;
        const n = text.split('\n').length;
        return setMessage(copySelection(text) ? { text: `copied ${n > 1 ? `${n} lines` : `"${text.length > 40 ? `${text.slice(0, 40)}…` : text}"`}`, error: false } : { text: 'copy failed', error: true });
      }
      if (down && down.x === e.x && down.y === e.y) clickAt(e.y);
      return;
    }
    if (selRef.current || editing || pending || busy) return;
    const d = e.kind === 'wheel-up' ? -1 : 1;
    if (detail) scrollBy(d * WHEEL_LINES);
    else move(d);
  };

  const toggleHeading = (key: string) => {
    const t = toggled.current;
    if (t.has(key)) t.delete(key);
    else t.add(key);
    refresh();
  };

  /** A click: select the task under it, or open it if it is already selected. */
  const clickAt = (y: number) => {
    if (editing || pending || busy || detail) return;
    const key = rowKeyAt(view.current.lines, headerHeight(model) + 1, view.current.offset, y);
    const row = key ? rowsList.find((r) => r.key === key) : undefined;
    if (!row) return;
    if (row.key === current?.key && isHeading(row.key)) toggleHeading(row.key);
    else if (row.key === current?.key && detailTarget(row)) openDetail(detailTarget(row));
    else setSelected(row.key);
  };

  useInput((input, key) => {
    if (editing) {
      if (key.escape) return (setEditing(null), setMessage({ text: 'not done', error: false }));
      if (key.return) {
        const { action, value } = editing;
        setEditing(null);
        return action.confirm ? setPending({ ...action, run: () => action.run(value), input: undefined }) : void run(action, value);
      }
      if (key.backspace || key.delete) return setEditing({ ...editing, value: [...editing.value].slice(0, -1).join('') });
      if (key.ctrl && input === 'u') return setEditing({ ...editing, value: '' });
      if (input && !key.ctrl && !key.meta) setEditing({ ...editing, value: editing.value + input.replace(/[\r\n]+/g, ' ') });
      return;
    }
    if (pending) {
      const action = pending;
      setPending(null);
      if (input.toLowerCase() === 'y') void run(action, '');
      else setMessage({ text: 'not done', error: false });
      return;
    }
    if (input === 'q' || (key.ctrl && input === 'c')) return exit();
    if (busy) return;
    const page = Math.max(1, bodyHeight - 2);
    if (detail) {
      if (key.escape || key.leftArrow || key.backspace || key.return) return openDetail(null);
      if (key.upArrow || input === 'k') return scrollBy(-1);
      if (key.downArrow || input === 'j') return scrollBy(1);
      if (key.pageDown || input === ' ') return scrollBy(page);
      if (key.pageUp) return scrollBy(-page);
      if (key.home) return setScroll(0);
      if (key.end) return setScroll(view.current.maxScroll);
    } else {
      if (key.upArrow || input === 'k') return move(-1);
      if (key.downArrow || input === 'j') return move(1);
      // A task takes two lines.
      if (key.pageDown || input === ' ') return move(Math.max(1, Math.floor(page / 2)));
      if (key.pageUp) return move(-Math.max(1, Math.floor(page / 2)));
      if (key.home) return move(-rowsList.length);
      if (key.end) return move(rowsList.length);
      if ((key.return || key.rightArrow) && current && isHeading(current.key)) return toggleHeading(current.key);
      if ((key.return || key.rightArrow) && current && detailTarget(current)) return openDetail(detailTarget(current));
    }
    if (input === 'g') return void showDiff();
    if (input === 'z' && inPanes()) return void zoomPane();
    const action = actions.find((a) => a.key === input);
    if (action) start(action);
  });

  if (sel) return h(SelectionView, { sel, width, height: rows });

  if (model instanceof Error) {
    return h(Box, { flexDirection: 'column', padding: 1 }, h(Text, { color: '#ff8787' }, `orca panel: ${model.message}`), h(Text, { color: MUTED }, 'retrying every second… (q to quit)'));
  }

  let body: ReactElement;
  let scrollHint = 'move';
  if (detail) {
    const lines = 'intake' in detail ? intakeDetailLines(detail, width) : detailLines(detail, current, width);
    const maxScroll = Math.max(0, lines.length - bodyHeight);
    const offset = Math.min(scroll, maxScroll);
    view.current = { lines, offset, maxScroll };
    scrollHint = maxScroll ? `scroll ${Math.round((offset / maxScroll) * 100)}%` : 'scroll';
    body = h(Viewport, { lines, height: bodyHeight, offset });
  } else {
    const { lines, selectedAt } = listLines(model, current?.key ?? null, width, frame);
    // Keep the selected row (and its detail line) in view.
    const offset = Math.max(0, Math.min(selectedAt - Math.floor(bodyHeight / 3), lines.length - bodyHeight));
    view.current = { lines, offset, maxScroll: 0 };
    body = h(Viewport, { lines, height: bodyHeight, offset });
  }

  const hints = hintsFor(scrollHint);


  return h(
    Box,
    { flexDirection: 'column', width, height: rows },
    h(Header, { model, width, frame, focused }),
    body,
    h(Footer, { ...footerBase, hints } satisfies FooterProps),
  );
}

export async function runPanel(ctx: OrcaContext): Promise<void> {
  if (!process.stdout.isTTY) throw new Error('orca panel needs a terminal');
  const app = render(h(App, { ctx }), { alternateScreen: true, exitOnCtrlC: false });
  await app.waitUntilExit();
  panelClosed(); // the pane closes with us: put tmux's window look back
}

