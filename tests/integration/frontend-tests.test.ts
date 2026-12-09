// Frontend changes (docs/verification.md): commands run by the paths a task
// changed, and a UI change nothing built or ran is a note, never plain "verified".

import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { laravelCommands, splitLaravelTests } from '../../src/actions/laravel-commands.ts';
import { loadProject } from '../../src/actions/projects.ts';
import { createTask } from '../../src/actions/tasks.ts';
import { taskLogDir } from '../../src/config/paths.ts';
import { verificationFingerprint } from '../../src/config/project-config.ts';
import { getProject } from '../../src/db/projects.ts';
import { readEvidence } from '../../src/verification/evidence.ts';
import { selectCommands } from '../../src/verification/verify.ts';
import { uiNotRun } from '../../src/verification/ui-coverage.ts';
import { confirmTests } from '../../src/actions/projects.ts';
import { checkPlan } from '../../src/actions/plans.ts';
import { testDatabaseStatus } from '../../src/verification/test-db-setup.ts';
import { editProject, makeEnv, runUntil, type TestEnv } from '../helpers.ts';

const task = (env: TestEnv, files: Record<string, string>, title = 'change it') =>
  createTask(env.ctx, { project: 'demo', title, agent: 'fake', description: `Do it.\n\`\`\`fake-agent\n${JSON.stringify([{ write: files }])}\n\`\`\`` });
const evidence = (env: TestEnv, id: number) => readEvidence(taskLogDir(env.ctx.paths, id))!;

describe('commands by changed paths', () => {
  it('a frontend-only change skips the backend suite and runs the build; the evidence says what was not run', async () => {
    const env = makeEnv();
    editProject(env, (cfg) => {
      cfg.verification.commands = [{ run: 'sh check.sh', when: ['src/**'] }, { run: 'true vite build', when: ['**/*.vue'] }];
    });
    confirmTests(env.ctx, 'demo');
    const t = await runUntil(env, task(env, { 'resources/js/App.vue': '<template/>\n' }).id, ['REVIEW_READY']);
    const ev = evidence(env, t.id);
    expect(ev.tests.commands.map((c) => c.command)).toEqual(['true vite build']);
    expect(ev.tests.skipped).toEqual([{ command: 'sh check.sh', reason: 'the change touches none of src/**' }]);
    expect(ev.checks.map((c) => c.id)).not.toContain('ui_not_run'); // the build ran it
  });

  it('a UI change with only a backend suite: "nothing ran the UI change" (a note, not plain verified)', async () => {
    const env = makeEnv();
    const t = await runUntil(env, task(env, { 'src/a.txt': 'good\n', 'resources/js/App.vue': '<template/>\n' }).id, ['REVIEW_READY']);
    const ev = evidence(env, t.id);
    expect(ev.checks).toContainEqual(expect.objectContaining({ id: 'ui_not_run', severity: 'warn', files: ['resources/js/App.vue'] }));
    expect(ev.verdict).not.toBe('verified');
  });

  it('selectCommands: no when = always; when = only for matching files; unknown changes = all', () => {
    const cmds = ['a', { run: 'php artisan test', when: ['**/*.php'] }, { cmd: 'npm', args: ['run', 'build'], when: ['resources/js/**'] }];
    expect(selectCommands(cmds, ['app/User.php']).run).toEqual(['a', cmds[1]]);
    expect(selectCommands(cmds, ['resources/js/x.vue']).skipped.map((s) => s.command)).toEqual(['php artisan test']);
    expect(selectCommands(cmds, null).run).toHaveLength(3);
  });

  it('uiNotRun: a passed frontend command or smoke check counts; a PHP suite does not', () => {
    const passed = (command: string) => ({ outcome: 'passed' as const, commands: [{ command, status: 'passed', exitCode: 0, log: '' }] });
    expect(uiNotRun(['app/X.php'], passed('php artisan test'))).toBeNull();
    expect(uiNotRun(['resources/css/app.css'], passed('php artisan test'))?.id).toBe('ui_not_run');
    expect(uiNotRun(['resources/css/app.css'], passed('npm run build'))).toBeNull();
    expect(uiNotRun(['x.vue'], passed('php artisan test'), [{ name: 'page', outcome: 'passed', files: [] }])).toBeNull();
  });
});

describe('Laravel commands', () => {
  function laravelRepo(build: string | null) {
    const repo = mkdtempSync(join(tmpdir(), 'orca-lara-'));
    writeFileSync(join(repo, 'artisan'), '');
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ scripts: build ? { build } : {} }));
    return repo;
  }

  it('new projects: the PHP suite for backend paths, the Vite build for frontend paths', () => {
    const cmds = laravelCommands(laravelRepo('vite build'));
    expect(cmds.map((c) => (typeof c === 'string' ? c : 'run' in c ? c.run : c.cmd))).toEqual(['php artisan test', 'npm run build']);
    expect(laravelCommands(laravelRepo(null))).toHaveLength(1);
  });

  it('split-tests: rewrites an existing project, keeps its confirmation', () => {
    const env = makeEnv();
    writeFileSync(join(env.repo, 'artisan'), '');
    writeFileSync(join(env.repo, 'package.json'), JSON.stringify({ scripts: { build: 'vite build' } }));
    editProject(env, (cfg) => {
      cfg.verification.commands = ['php artisan test'];
    });
    confirmTests(env.ctx, 'demo');
    expect(splitLaravelTests(env.ctx, 'demo', { dryRun: true }).changed).toBe(true);
    const r = splitLaravelTests(env.ctx, 'demo');
    expect(r.after[0]).toContain('php artisan test  (when: **/*.php');
    expect(r.after[1]).toContain('npm run build  (when: resources/js/**');
    const { row, cfg } = loadProject(env.ctx, 'demo');
    expect(getProject(env.ctx.db, row.id).verifyConfirmedFingerprint).toBe(verificationFingerprint(cfg));
    expect(splitLaravelTests(env.ctx, 'demo').changed).toBe(false); // once
  });

  it('spec check: a frontend task with nothing to build or run it gets a warning', () => {
    const env = makeEnv();
    const t = createTask(env.ctx, { project: 'demo', title: 'Restyle the quote card', agent: 'fake', scope: ['resources/js/**'], checks: [{ text: 'card looks right', check: 'review' }] });
    expect(t.specWarnings.join('\n')).toContain('frontend work, but nothing will build or run it');
    const u = createTask(env.ctx, { project: 'demo', title: 'Fix src/a.txt', agent: 'fake', checks: [{ text: 'good', check: 'review' }] });
    expect(u.specWarnings.join('\n')).not.toContain('frontend work');
  });

  it('checkPlan says which branch each task works on: named, continued (same PR), or a new PR', () => {
    const env = makeEnv();
    const plan = checkPlan(env.ctx, {
      tasks: [
        { key: 'rates', project: 'demo', title: 'Add rates table', description: 'x', ticket: 'ACME-1300' },
        { key: 'service', project: 'demo', title: 'Rate service', description: 'x', dependsOn: ['rates'] },
        { key: 'form', project: 'demo', title: 'Add rate form', description: 'x', dependsOn: ['service'], newPr: true },
        { key: 'hot', project: 'demo', title: 'x', description: 'x', branch: 'hotfix/mine' },
      ],
    });
    expect(plan.map((p) => [p.key, p.branch, p.branchHow])).toEqual([
      ['rates', 'feature/add-rates-table', "named in the repo's convention"],
      ['service', 'feature/add-rates-table', "continues rates's branch (same PR)"],
      ['form', 'feature/add-rate-form', "new PR: named in the repo's convention"],
      ['hot', 'hotfix/mine', 'named by you'],
    ]);
  });

  it("orca_projects' test database: what tests use, and what orca will switch an unsafe one to", () => {
    const env = makeEnv();
    writeFileSync(join(env.repo, 'artisan'), '');
    writeFileSync(join(env.repo, '.env'), 'DB_CONNECTION=mysql\nDB_DATABASE=shop\n');
    const { cfg } = loadProject(env.ctx, 'demo');
    expect(testDatabaseStatus(cfg)).toEqual({ database: 'shop', from: '.env', safe: false, orcaWillUse: 'shop_test' });
    writeFileSync(join(env.repo, 'phpunit.xml'), '<phpunit><php><env name="DB_DATABASE" value="shop_testing"/></php></phpunit>\n');
    expect(testDatabaseStatus(cfg)).toMatchObject({ database: 'shop_testing', safe: true, orcaWillUse: null });
  });
});
