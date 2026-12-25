// The reviewer gathers the context itself (brain, read lookups only) and
// says how confident it is that the change resolves the issue as asked
// (verification/review.ts). Confidence can only hold a task back.

import { describe, expect, it } from 'vitest';
import { defaultSettings } from '../../src/config/settings.ts';
import { ProjectConfigSchema } from '../../src/config/project-config.ts';
import type { Task } from '../../src/domain/types.ts';
import { reviewRules } from '../../src/policy/command-policy.ts';
import { ClaudeRunner } from '../../src/runners/claude.ts';
import { OpenCodeRunner } from '../../src/runners/opencode.ts';
import { cardLines, buildCard } from '../../src/verification/card.ts';
import type { Evidence } from '../../src/verification/evidence.ts';
import { reReviewNote, reviewFixFeedback } from '../../src/verification/review-fixes.ts';
import { applyReview, parseReview, type Review, reviewPrompt } from '../../src/verification/review.ts';

const task = { id: 7, title: 'ACME-12 Send sign-in mail in the background', description: 'Make sign-in fast.', acceptanceCriteria: '', criteriaJson: null } as unknown as Task;
const tests = { outcome: 'passed' as const, commands: [] };
const done = (over: Partial<Review>): Review => ({ agent: 'opencode', outcome: 'done', criteria: [], concerns: [], ...over });

describe('reviewer context and confidence', () => {
  it('with brain: told to gather the ticket, comments, related work and earlier PRs itself, and judge the issue as asked', () => {
    const p = reviewPrompt(task, [], [], tests, undefined, 'diff', 'abc123', [], '', { ticket: 'ACME-12', branch: 'fix/ACME-12-mail', project: 'acme-site' });
    expect(p).toContain('FIRST, GATHER THE CONTEXT YOURSELF');
    expect(p).toContain('get "ACME-12" with comments');
    expect(p).toContain('on the branch "fix/ACME-12-mail"');
    expect(p).toContain('search (project "acme-site")');
    expect(p).toContain('THE ISSUE AS ASKED, not only against the criteria');
    expect(p).toContain('"confidence" (0-100)');
    const plain = reviewPrompt(task, [], [], tests, undefined, 'diff', 'abc123');
    expect(plain).not.toContain('GATHER THE CONTEXT');
    expect(plain).toContain('"confidence" (0-100)'); // scored either way
  });

  it('reads the score (clamped), its reason and the sources', () => {
    const r = parseReview('```json\n{"criteria": [], "concerns": [], "confidence": 140, "confidence_why": "all paths covered", "sources": [{"ref": "ACME-12", "note": "client wants it under 1s", "url": "https://t/ACME-12"}, {"bad": 1}]}\n```');
    expect(r).toMatchObject({ confidence: 100, confidenceWhy: 'all paths covered', sources: [{ ref: 'ACME-12', note: 'client wants it under 1s', url: 'https://t/ACME-12' }] });
    expect(parseReview('```json\n{"criteria": []}\n```')?.confidence).toBeUndefined();
  });

  it('only holds a task back: below 50 blocks, below 75 is a note, above changes nothing', () => {
    const f = (confidence: number) => applyReview([], [], done({ confidence, confidenceWhy: 'x' }), '/tmp').findings.map((x) => [x.severity, x.title]);
    expect(f(30)).toEqual([['block', 'reviewer (opencode) is 30/100 confident it resolves the issue: x']]);
    expect(f(60)[0]?.[0]).toBe('warn');
    expect(f(90)).toEqual([]);
    expect(applyReview([], [], done({ confidence: 60 }), '/tmp', { block: 70, note: 90 }).findings[0]?.severity).toBe('block');
  });

  it('low confidence alone starts a fix round, with the reason; the re-review scores afresh', () => {
    expect(reviewFixFeedback(done({ confidence: 80 }), [])).toBeNull();
    const fb = reviewFixFeedback(done({ confidence: 35, confidenceWhy: 'the retry path never closes the queue' }), []);
    expect(fb).toContain('Doubt about the whole change:');
    expect(fb).toContain('only 35/100 confident the change resolves the issue as asked: the retry path never closes the queue');
    expect(reReviewNote('fixed: closed it')).toContain('Score "confidence" afresh');
  });

  it('the card shows the score, the one before the fixes, why, and what it found', () => {
    const ev = { verdict: 'verified', reasons: [], criteria: [], diff: { files: [], insertions: 1, deletions: 0 }, tests, review: done({ confidence: 82, confidenceBefore: 45, confidenceWhy: 'queue drains on shutdown now', sources: [{ ref: 'ACME-12', note: 'must stay under 1s' }] }) } as unknown as Evidence;
    const lines = cardLines(buildCard(ev, null));
    expect(lines).toContain('Confident 82/100 (was 45 before the fixes): queue drains on shutdown now');
    expect(lines).toContain('Context   ACME-12: must stay under 1s');
  });

  it("brain reaches the reviewer as read lookups only, on either harness", () => {
    const project = ProjectConfigSchema.parse({ name: 'demo', repository: '/r' });
    const base = { task, project, settings: defaultSettings(), workspace: '/w', rules: reviewRules(), env: {}, attempt: 1 };
    const brain = { command: 'uv', args: ['run', 'brain-mcp'], off: ['add_project', 'set_sync', 'remove_project', 'discover'] };
    const claude = new ClaudeRunner().buildReview({ ...base, brain }, 'p').args;
    expect(JSON.parse(claude[claude.indexOf('--mcp-config') + 1]!)).toEqual({ mcpServers: { brain: { type: 'stdio', command: 'uv', args: ['run', 'brain-mcp'] } } });
    expect(claude).toEqual(expect.arrayContaining(['mcp__brain__search', 'mcp__brain__get', 'mcp__brain__related']));
    expect(claude.some((a) => /add_project|remove_project|set_sync/.test(a))).toBe(false);
    expect(claude).toContain('dontAsk'); // anything not allowed is refused
    const oc = JSON.parse(new OpenCodeRunner().buildReview({ ...base, brain }, 'p').env.OPENCODE_CONFIG_CONTENT!) as { mcp: unknown; tools: Record<string, boolean> };
    expect(oc.mcp).toEqual({ brain: { type: 'local', command: ['uv', 'run', 'brain-mcp'], enabled: true } });
    expect(oc.tools).toEqual({ brain_add_project: false, brain_set_sync: false, brain_remove_project: false, brain_discover: false });
    expect(new ClaudeRunner().buildReview(base, 'p').args).not.toContain('--mcp-config');
  });
});

describe('whole-plan review prompt and feedback', () => {
  it('lists every task with where its code is, asks about the whole, gathers context only when given', async () => {
    const { planReviewPrompt, planFixFeedback } = await import('../../src/verification/plan-review.ts');
    const t = (id: number, status: string, extra: object = {}) => ({ id, title: `part ${id}`, status, acceptanceCriteria: '1. works', criteriaJson: null, commitSha: null, pushBranch: null, branchName: null, ...extra }) as unknown as Task;
    const tasks = [t(1, 'CONTINUED'), t(2, 'PUSHED', { commitSha: 'abcdef1234567890' }), t(3, 'REVIEW_READY')];
    const base = { plan: { id: 4, title: 'Checkout', goal: 'one-page checkout', createdAt: '' }, tasks, finalId: 3, inCheckout: new Set([1, 3]), diff: 'd', startCommit: 'abc', reply: null };
    const p = planReviewPrompt({ ...base, context: null });
    expect(p).toContain('split into 3 tasks');
    expect(p).toContain('T1 part 1 (continued; in this checkout (an earlier step))');
    expect(p).toContain('T2 part 2 (pushed; commit abcdef123456 (git show abcdef123456))');
    expect(p).toContain('T3 part 3 (review_ready; in this checkout (the last task))');
    expect(p).toContain('Goal: one-page checkout');
    expect(p).not.toContain('GATHER THE CONTEXT');
    expect(planReviewPrompt({ ...base, context: { ticket: 'ACME-9', project: 'acme-site' } })).toContain('get "ACME-9" with comments');
    expect(planReviewPrompt({ ...base, context: null, reply: 'fixed: wired' })).toContain('This is a second review of the whole');

    expect(planFixFeedback(done({ confidence: 90, concerns: [{ severity: 'low', what: 'naming' }] }), 3)).toBeNull();
    const fb = planFixFeedback(done({ confidence: 40, confidenceWhy: 'step 2 output is never read', concerns: [{ severity: 'high', what: 'checkout never calls pay()', where: 'src/c.ts:9' }] }), 3);
    expect(fb).toContain('last task of a plan of 3 tasks');
    expect(fb).toContain('- checkout never calls pay() (src/c.ts:9)');
    expect(fb).toContain('only 40/100 confident the tasks together resolve the goal: step 2 output is never read');
    expect(fb).toContain('"other task: T<id>"');
  });
});
