// Branches the human chooses for a task: a different base (hotfix from
// master, sprint work from release/x) and the name to push the work under.

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createPlan } from '../../src/actions/plans.ts';
import { commitTask, planPush, pushTask, suggestBranch } from '../../src/actions/review.ts';
import { createTask } from '../../src/actions/tasks.ts';
import { initialPrompt } from '../../src/runners/prompt.ts';
import { findConflicts } from '../../src/scheduler/conflicts.ts';
import { branchPrefixes, conventionBranch } from '../../src/workspace/branches.ts';
import { branchExists, git } from '../../src/workspace/git.ts';
import { currentBranch } from '../../src/workspace/main-checkout.ts';
import { makeEnv, runUntil, type TestEnv } from '../helpers.ts';

const script = (files: Record<string, string>) => `\`\`\`fake-agent\n${JSON.stringify([{ write: files }])}\n\`\`\``;

/** A "master" branch (production) that main has moved past, pushed to origin. */
function withProduction(env: TestEnv) {
  git(env.repo, ['branch', 'master']);
  git(env.repo, ['push', '-q', 'origin', 'master']);
  writeFileSync(join(env.repo, 'develop-only.txt'), 'not released yet\n');
  git(env.repo, ['add', '.']);
  git(env.repo, ['commit', '-qm', 'unreleased work']);
  git(env.repo, ['branch', '-q', 'feature/old']);
  git(env.repo, ['branch', '-q', 'hotfix/older']);
  git(env.repo, ['branch', '-q', 'hotfix/oldest']);
}

describe('task branches', () => {
  it('a hotfix starts from master and is pushed under the name the human chose', async () => {
    const env = makeEnv();
    withProduction(env);
    const t = createTask(env.ctx, { project: 'demo', title: 'fix mail', agent: 'fake', base: 'origin/master', branch: 'hotfix/qc-mail', description: script({ 'src/a.txt': 'good\n' }) });
    expect([t.baseBranch, t.pushBranch]).toEqual(['master', 'hotfix/qc-mail']);

    const done = await runUntil(env, t.id, ['REVIEW_READY']);
    expect(done.baseCommit).toBe(git(env.repo, ['rev-parse', 'master']));
    expect(() => readFileSync(join(done.workspacePath!, 'develop-only.txt'))).toThrow(); // develop's work is not in the hotfix

    commitTask(env.ctx, t.id, 'Fix QC mail');
    const plan = planPush(env.ctx, t.id);
    expect(plan.branch).toBe('hotfix/qc-mail');
    pushTask(env.ctx, t.id, plan);
    expect(git(env.origin, ['rev-parse', 'hotfix/qc-mail^'])).toBe(git(env.repo, ['rev-parse', 'master']));
  });

  it('works on the named branch itself, not orca/T<id>, and keeps it after push', async () => {
    const env = makeEnv({ mainCheckout: true });
    const t = createTask(env.ctx, { project: 'demo', title: 'fix mail', agent: 'fake', branch: 'hotfix/qc-mail', description: `\`\`\`fake-agent\n${JSON.stringify([{ write: { 'src/a.txt': 'good\n' }, branch: 'fix/agent-idea' }])}\n\`\`\`` });
    // The agent is told the branch is chosen, and its own idea is ignored.
    expect(initialPrompt(t)).toContain("This task's branch is hotfix/qc-mail (chosen by the human");
    const done = await runUntil(env, t.id, ['REVIEW_READY']);
    expect(done.workspacePath).toBe(env.repo); // the main checkout was free
    expect(done.branchName).toBe('hotfix/qc-mail');
    expect(done.suggestedBranch).toBeNull();
    expect(suggestBranch(env.ctx, t.id)).toBe('hotfix/qc-mail');
    expect(currentBranch(env.repo)).toBe('hotfix/qc-mail');
    expect(git(env.repo, ['branch', '--list', 'orca/*'])).toBe('');

    commitTask(env.ctx, t.id, 'Fix QC mail');
    pushTask(env.ctx, t.id, planPush(env.ctx, t.id));
    expect(currentBranch(env.repo)).toBe('main'); // checkout given back
    expect(branchExists(env.repo, 'hotfix/qc-mail')).toBe(true); // your branch stays

    // In a worktree too (the checkout is busy with your own changes).
    writeFileSync(join(env.repo, 'notes.txt'), 'mine\n');
    const w = createTask(env.ctx, { project: 'demo', title: 'other fix', agent: 'fake', branch: 'bugfix/other', description: script({ 'src/a.txt': 'good\n' }) });
    const wd = await runUntil(env, w.id, ['REVIEW_READY']);
    expect(wd.workspacePath).not.toBe(env.repo);
    expect(currentBranch(wd.workspacePath!)).toBe('bugfix/other');
  });

  it('refuses to start on a named branch someone created after the task', async () => {
    const env = makeEnv();
    const t = createTask(env.ctx, { project: 'demo', title: 'x', agent: 'fake', branch: 'hotfix/late', description: script({ 'src/a.txt': 'good\n' }) });
    git(env.repo, ['branch', 'hotfix/late']);
    const failed = await runUntil(env, t.id, ['FAILED', 'BLOCKED']);
    expect(`${failed.blockedDetail ?? ''}`).toContain('created meanwhile');
  });

  it('refuses unknown bases, base branches as names, existing names, and mixed bases with dependencies', () => {
    const env = makeEnv();
    withProduction(env);
    const add = (o: object) => createTask(env.ctx, { project: 'demo', title: 'x', agent: 'fake', ...o });
    expect(() => add({ base: 'release/nope' })).toThrow('not found');
    expect(() => add({ branch: 'main' })).toThrow('base branch');
    expect(() => add({ base: 'master', branch: 'master' })).toThrow('base branch');
    expect(() => add({ branch: 'hotfix/older' })).toThrow('already exists');
    expect(() => add({ branch: 'orca/T9' })).toThrow('invalid');
    expect(() => add({ base: 'master', startFrom: 'main' })).toThrow("project's base branch");
    expect(add({ base: 'main' }).baseBranch).toBeNull(); // the project's own base: no override

    const fix = add({ base: 'master' });
    expect(() => add({ dependsOn: [fix.id] })).toThrow('share a base branch');
    expect(() =>
      createPlan(env.ctx, {
        title: 'mixed',
        tasks: [
          { key: 'a', project: 'demo', title: 'a', description: '', base: 'master' },
          { key: 'b', project: 'demo', title: 'b', description: '', dependsOn: ['a'] },
        ],
      }),
    ).toThrow('share a base branch');
  });

  it('suggests names with the prefixes the repo already uses', () => {
    const env = makeEnv();
    withProduction(env);
    expect(branchPrefixes(env.repo).map((b) => b.prefix)).toEqual(['hotfix/', 'feature/']);
    const t = createTask(env.ctx, { project: 'demo', title: 'Fix the QC mail', agent: 'fake' });
    expect(suggestBranch(env.ctx, t.id)).toBe('hotfix/fix-the-qc-mail');
  });

  it('only pairs tasks with the same base when looking for conflicts', async () => {
    const env = makeEnv();
    withProduction(env);
    const files = script({ 'src/a.txt': 'good\n' });
    const a = createTask(env.ctx, { project: 'demo', title: 'on main', agent: 'fake', description: files });
    const b = createTask(env.ctx, { project: 'demo', title: 'on master', agent: 'fake', base: 'master', description: files });
    await runUntil(env, a.id, ['REVIEW_READY']);
    await runUntil(env, b.id, ['REVIEW_READY']);
    expect(findConflicts(env.ctx).filter((o) => o.a.startsWith('T') && o.b.startsWith('T'))).toEqual([]);
  });
});

describe('branch names in the repository convention', () => {
  it('uses the prefix for fixes or features, the ticket key as the team writes it, and the title; never orca/T<id>', () => {
    const env = makeEnv();
    for (const b of ['features/ACME-1202-add-entry-points', 'bugfixes/qa-118-accessiblity-update', 'bugfixes/qa-115-fix-navigation', 'release/sprint-130', 'staging']) git(env.repo, ['branch', b]);
    expect(conventionBranch(env.repo, 'origin', { title: 'Navigation breaks on the address page', ticket: '12345#120' })).toBe('bugfixes/qa-120-navigation-breaks-on-the-address-page');
    expect(conventionBranch(env.repo, 'origin', { title: 'ACME-1300: Add a quote summary', ticket: 'ACME-1300' })).toBe('features/ACME-1300-add-a-quote-summary');
    expect(conventionBranch(env.repo, 'origin', { title: 'acme-1301 add address step' })).toBe('features/ACME-1301-add-address-step');
    expect(conventionBranch(env.repo, 'origin', { title: 'Add entry points', ticket: 'ACME-1202' }, new Set())).toBe('features/ACME-1202-add-entry-points-2'); // exists already
    const t = createTask(env.ctx, { project: 'demo', title: 'Fix the footer link', agent: 'fake' });
    const u = createTask(env.ctx, { project: 'demo', title: 'Fix the footer link', agent: 'fake' });
    expect([t.pushBranch, t.branchAuto, u.pushBranch]).toEqual(['bugfixes/fix-the-footer-link', 1, 'bugfixes/fix-the-footer-link-2']); // not taken twice
    expect(initialPrompt(t)).toContain("named in this repository's branch convention");
  });

  it('a repository without prefixed branches gets feature/<title>', () => {
    const env = makeEnv();
    expect(conventionBranch(env.repo, 'origin', { title: 'Make it good' })).toBe('feature/make-it-good');
  });
});
