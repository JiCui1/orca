// The review card (docs/verification.md, "review card"): the few lines a
// human needs before clicking through: what changed, how orca checked it,
// what to try and where, what to watch. "Checked" comes only from what orca
// observed; "Changed", "Try it" and "Watch" come from the independent
// reviewer (untrusted text, never part of the verdict), else the agent's own
// claim, labeled as such.

import { followUps } from './evidence.ts';
import type { Evidence } from './evidence.ts';

export interface ReviewCard {
  changed: string;
  /** Who wrote "changed": the reviewer, the agent (its claim), or orca (just the file count). */
  changedBy: 'reviewer' | 'agent' | 'orca';
  size: string;
  checked: string[];
  tryIt: { url: string | null; steps: string[] } | null;
  watch: string[];
  /** Manual checks: yours to do later; they didn't hold the verdict. */
  later: string[];
  /** The reviewer's confidence that the change resolves the issue as asked, and why (its last round). */
  confidence: { score: number; before?: number; why?: string; sources: string[] } | null;
  /** The whole-plan review, on a plan's last task. */
  plan?: { id: number; tasks: number; outcome: string; score?: number; before?: number; why?: string; summary?: string; detail?: string } | null;
}

const firstSentences = (text: string, max = 240) => {
  const plain = text.replace(/```[\s\S]*?```/g, ' ').replace(/^#+\s.*$/gm, ' ').replace(/ORCA_BRANCH:.*$/gm, '').replace(/\s+/g, ' ').trim();
  const cut = plain.slice(0, max);
  const end = cut.search(/[.!?](\s|$)(?![\s\S]*[.!?](\s|$))/);
  return end > 40 ? cut.slice(0, end + 1) : cut;
};

export function buildCard(ev: Omit<Evidence, 'card'>, siteUrl: string | null): ReviewCard {
  const notes = ev.review?.outcome === 'done' ? ev.review.notes : undefined;
  const n = ev.diff.files.length;
  const size = `${n} file${n === 1 ? '' : 's'}, +${ev.diff.insertions} −${ev.diff.deletions}`;
  const [changed, changedBy] = notes?.summary
    ? [notes.summary, 'reviewer' as const]
    : ev.agentClaim
      ? [firstSentences(ev.agentClaim), 'agent' as const]
      : [`${size} changed`, 'orca' as const];

  const checked: string[] = [];
  const t = ev.tests;
  if (t.outcome === 'passed') checked.push(t.commands.length ? `${t.commands.filter((c) => c.status === 'passed').map((c) => c.command).join(' + ')} passed` : 'no test command applied to this change');
  else checked.push({ skipped_by_you: 'tests NOT run (you skipped them)', skipped_at_creation: 'tests NOT run (task created without tests)', not_run: 'tests NOT run' }[t.outcome]);
  for (const s of t.skipped ?? []) checked.push(`not run: ${s.command} (${s.reason})`);
  const proven = ev.criteria.filter((c) => c.status === 'proven').length;
  if (proven) checked.push(`${proven} new test${proven === 1 ? '' : 's'} fail${proven === 1 ? 's' : ''} without the change and pass${proven === 1 ? 'es' : ''} with it`);
  for (const s of ev.screenshots ?? []) checked.push(`screenshot ${s.page}: ${s.outcome === 'passed' ? s.detail : `${s.outcome}, ${s.detail}`}${s.file ? ` (${s.file})` : ''}`);
  for (const s of ev.smoke ?? []) checked.push(`smoke check ${s.name}: ${s.outcome}${s.files.length ? ` (${s.files.length} file${s.files.length === 1 ? '' : 's'} attached)` : ''}`);
  const confirmed = ev.criteria.filter((c) => c.check === 'review' && c.status === 'supported');
  if (confirmed.length) checked.push(`reviewer confirmed ${confirmed.length === 1 ? `"${confirmed[0]!.text}"` : `${confirmed.length} criteria`} in the code`);
  else if (ev.review && ev.review.outcome !== 'done') checked.push(`reviewer didn't run (${ev.review.detail ?? ev.review.outcome})`);

  const watch = [...(notes?.risks ?? []), ...(ev.verdict === 'verified' ? [] : ev.reasons)].slice(0, 5);
  const tryIt = notes?.steps.length || notes?.page ? { url: siteUrl && notes?.page ? `${siteUrl.replace(/\/+$/, '')}${notes.page}` : (notes?.page ?? siteUrl), steps: notes?.steps ?? [] } : null;
  const r = ev.review?.outcome === 'done' ? ev.review : undefined;
  const confidence = r?.confidence !== undefined ? { score: r.confidence, ...(r.confidenceBefore !== undefined ? { before: r.confidenceBefore } : {}), ...(r.confidenceWhy ? { why: r.confidenceWhy } : {}), sources: (r.sources ?? []).map((x) => `${x.ref}: ${x.note}`) } : null;
  const p = ev.planReview;
  const plan = p
    ? { id: p.plan, tasks: p.tasks.length, outcome: p.outcome, ...(p.confidence !== undefined ? { score: p.confidence } : {}), ...(p.confidenceBefore !== undefined ? { before: p.confidenceBefore } : {}), ...(p.confidenceWhy ? { why: p.confidenceWhy } : {}), ...(p.notes?.summary ? { summary: p.notes.summary } : {}), ...(p.detail ? { detail: p.detail } : {}) }
    : null;
  return { changed, changedBy, size, checked, tryIt, watch, later: followUps(ev.criteria), confidence, plan };
}

/** The card as plain lines (CLI, notifications). */
export function cardLines(card: ReviewCard): string[] {
  const out = [`Changed   ${card.changedBy === 'agent' ? 'agent says (unchecked): ' : ''}${card.changed} (${card.size})`];
  card.checked.forEach((c, i) => out.push(`${i ? '          ' : 'Checked   '}${c}`));
  if (card.tryIt) {
    out.push(`Try it    ${card.tryIt.url ?? '(open the page it changed)'}`);
    card.tryIt.steps.forEach((s, i) => out.push(`          ${i + 1}. ${s}`));
  }
  if (card.confidence) {
    const c = card.confidence;
    out.push(`Confident ${c.score}/100${c.before !== undefined ? ` (was ${c.before} before the fixes)` : ''}${c.why ? `: ${c.why}` : ''}`);
    c.sources.slice(0, 4).forEach((x, i) => out.push(`${i ? '          ' : 'Context   '}${x}`));
  }
  if (card.plan) {
    const p = card.plan;
    out.push(
      p.outcome === 'done'
        ? `Whole P${p.id} (${p.tasks} tasks): ${p.score !== undefined ? `${p.score}/100${p.before !== undefined ? ` (was ${p.before} before the fixes)` : ''}${p.why ? `: ${p.why}` : ''}` : 'reviewed, no score'}`
        : `Whole P${p.id} (${p.tasks} tasks): not reviewed (${p.detail ?? p.outcome})`,
    );
  }
  card.watch.forEach((w, i) => out.push(`${i ? '          ' : 'Watch     '}${w}`));
  card.later.forEach((w, i) => out.push(`${i ? '          ' : 'Later     '}${w}`));
  return out;
}
