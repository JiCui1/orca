// The panel list as days and sections, each heading opening and closing:
//
//   TODAY      NEEDS YOU · RUNNING · WAITING · DONE · CANCELED
//   YESTERDAY  NEEDS YOU · DONE · CANCELED
//
// Open by default, except YESTERDAY and every CANCELED section (you stopped
// those on purpose). The human toggles a heading with ⏎ or a click; the
// panel keeps the set of toggled heading keys (see buildPanelModel).

import type { Day, Group, PanelRow } from './model.ts';

const DAYS: Day[] = ['today', 'yesterday'];
const SECTIONS: Group[] = ['attention', 'running', 'waiting', 'done', 'canceled'];
export const DAY_TITLE: Record<Day, string> = { today: 'TODAY', yesterday: 'YESTERDAY' };
/** Words for a closed day's summary. */
const SUMMARY_WORD: Record<Group, string> = { attention: 'need you', running: 'running', waiting: 'waiting', done: 'done', canceled: 'canceled' };

export const headingKey = (day: Day, group?: Group): string => (group ? `h:${day}:${group}` : `h:${day}`);
export const isHeading = (key: string | undefined): boolean => Boolean(key?.startsWith('h:'));

function openByDefault(day: Day, group?: Group): boolean {
  return group ? group !== 'canceled' : day !== 'yesterday';
}

export function isOpen(toggled: ReadonlySet<string>, day: Day, group?: Group): boolean {
  return openByDefault(day, group) !== toggled.has(headingKey(day, group));
}

/** Rows in a section: what needs you oldest first (it has waited longest), the rest newest first. */
function sorted(rows: PanelRow[], group: Group): PanelRow[] {
  return rows.sort((a, b) => (group === 'attention' ? a.updatedAt.localeCompare(b.updatedAt) : b.updatedAt.localeCompare(a.updatedAt)));
}

function heading(day: Day, group: Group | undefined, level: 1 | 2, open: boolean, count: number, summary: string, at: string): PanelRow {
  return {
    key: headingKey(day, group),
    taskId: null,
    group: group ?? 'attention',
    day,
    label: '',
    project: '',
    title: group ? '' : DAY_TITLE[day],
    status: group === 'canceled' ? 'CANCELED' : 'DONE',
    line: '',
    items: [],
    updatedAt: at,
    heading: { level, open, count, summary },
  };
}

/** Headings and the task rows under open ones, in list order. Empty days and sections are left out. */
export function buildList(rows: readonly PanelRow[], toggled: ReadonlySet<string>): PanelRow[] {
  const out: PanelRow[] = [];
  for (const day of DAYS) {
    const ofDay = rows.filter((r) => r.day === day);
    if (!ofDay.length) continue;
    const sections = SECTIONS.map((g) => ({ g, rows: sorted(ofDay.filter((r) => r.group === g), g) })).filter((s) => s.rows.length);
    const dayOpen = isOpen(toggled, day);
    const summary = sections.map((s) => `${s.rows.length} ${SUMMARY_WORD[s.g]}`).join(' · ');
    out.push(heading(day, undefined, 1, dayOpen, ofDay.length, summary, ''));
    if (!dayOpen) continue;
    for (const s of sections) {
      const open = isOpen(toggled, day, s.g);
      const ids = s.rows.map((r) => r.label).join(', ');
      out.push(heading(day, s.g, 2, open, s.rows.length, ids, ''));
      if (open) out.push(...s.rows);
    }
  }
  return out;
}
