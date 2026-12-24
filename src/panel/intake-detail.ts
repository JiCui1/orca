// The expanded intake row in `orca panel` (⏎ on an I<n> row): the whole
// question or drafted task, the context intake gathered from brain, why
// intake decided so, and the ticket's own text. Ticket text and drafts are untrusted data: shown, never acted on.

import { Box, Text } from 'ink';
import { createElement as h, type ReactNode } from 'react';
import type { ContextNote } from '../actions/intake-model.ts';
import { ticketBody } from '../actions/triage.ts';
import { getIntake, type IntakeItem } from '../db/intake.ts';
import type { OrcaContext } from '../scheduler/context.ts';
import { ACCENT, MUTED, STATUS, wrap } from './theme.ts';

export interface IntakeDetail {
  intake: IntakeItem;
  draft: { title: string; description: string; checks: { text: string }[]; scope: string[]; warnings: string[] } | null;
  reasons: string[];
  /** What intake found in brain (added to the task as background). */
  context: ContextNote[];
  ticket: string | null;
}

export function buildIntakeDetail(ctx: OrcaContext, id: number): IntakeDetail {
  const i = getIntake(ctx.db, id);
  return {
    intake: i,
    draft: i.draftJson ? (JSON.parse(i.draftJson) as IntakeDetail['draft']) : null,
    reasons: JSON.parse(i.reasons || '[]') as string[],
    context: i.contextJson ? (JSON.parse(i.contextJson) as ContextNote[]) : [],
    ticket: ticketBody(ctx, i.itemId),
  };
}

interface Line {
  key: string;
  node: ReactNode;
}

export function intakeDetailLines(d: IntakeDetail, width: number): Line[] {
  const i = d.intake;
  const inner = width - 2;
  const lines: Line[] = [];
  const push = (key: string, node: ReactNode) => lines.push({ key, node });
  const para = (key: string, text: string, color?: string, indent = '') => wrap(text, inner - indent.length).forEach((l, n) => push(`${key}${n}`, h(Text, { color }, `${indent}${l}`)));
  const section = (key: string, title: string, color = ACCENT) => {
    push(`${key}-gap`, h(Text, null, ' '));
    push(`${key}-title`, h(Text, { color, bold: true }, title));
  };

  push('title', h(Box, { width: inner }, h(Text, { bold: true, color: ACCENT }, `I${i.id} `), h(Text, { color: MUTED }, i.project ?? ''), h(Box, { flexGrow: 1 }), h(Text, { color: STATUS.INTAKE.color, bold: true }, ` ${STATUS.INTAKE.word} `)));
  para('t', `${i.source} ${i.itemId}: ${i.title}`);
  if (i.url) para('url', i.url, MUTED);

  if (i.outcome === 'ask') {
    section('q', 'ASK FIRST · c copy, send it on the ticket, then x · or s: answer it yourself and start', '#ffd75f');
    para('q', i.question ?? '');
  } else if (d.draft) {
    section('d', 'TASK DRAFTED · a starts it', '#ffd75f');
    para('dt', d.draft.title);
    push('dt-gap', h(Text, null, ' '));
    para('dd', d.draft.description);
    if (d.draft.checks.length) {
      section('c', 'DONE WHEN');
      d.draft.checks.forEach((c, n) => para(`c${n}-`, `${n + 1}. ${c.text}`));
    }
    if (d.draft.scope.length) para('scope', `scope: ${d.draft.scope.join(', ')}`, MUTED);
    d.draft.warnings.forEach((w, n) => para(`w${n}-`, `! ${w}`, '#ffd75f'));
  }
  if (d.context.length) {
    section('cx', `CONTEXT FOUND (${d.context.length}${d.draft ? ', added to the task' : ''})`);
    d.context.forEach((c, n) => {
      para(`cx${n}-`, `• ${c.ref}: ${c.note}`);
      if (c.url) para(`cxu${n}-`, c.url, MUTED, '  ');
    });
  }
  if (d.reasons.length) {
    section('why', 'WHY');
    d.reasons.forEach((r, n) => para(`why${n}-`, `• ${r}`));
  }
  section('tk', 'TICKET (as written)');
  para('tk', d.ticket?.trim() || '(not in the brain store: o opens the ticket)', d.ticket ? undefined : MUTED);
  return lines;
}
