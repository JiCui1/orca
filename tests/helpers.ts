// Shared test setup: temp ORCA_HOME, a disposable git repo with a bare
// "origin", a context using the fake agent, and a scheduler driver.

import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addProject, confirmTests } from '../src/actions/projects.ts';
import { createTask } from '../src/actions/tasks.ts';
import { orcaPaths } from '../src/config/paths.ts';
import { loadProjectConfig, type ProjectConfig, writeProjectConfig } from '../src/config/project-config.ts';
import { defaultSettings, type Settings } from '../src/config/settings.ts';
import { openDb } from '../src/db/database.ts';
import { getProjectByName, setVerifyConfirmation } from '../src/db/projects.ts';
import { getTask } from '../src/db/tasks.ts';
import type { TaskStatus } from '../src/domain/task-states.ts';
import type { Task } from '../src/domain/types.ts';
import { silentNotifier } from '../src/notify/notify.ts';
import type { FakeTurn } from '../src/runners/fake.ts';
import { createContext, type OrcaContext } from '../src/scheduler/context.ts';
import { Scheduler } from '../src/scheduler/scheduler.ts';

process.env.ORCA_NO_NOTIFY = '1';

export function tempDir(prefix = 'orca-test-'): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

export function sh(cwd: string, cmd: string, args: string[]): string {
  return execFileSync(cmd, args, { cwd, encoding: 'utf8' }).trim();
}

/**
 * Creates repo/ (main checkout, branch main) and origin.git (bare remote).
 * Verification script check.sh passes when src/a.txt contains "good".
 */
export function makeRepo(root: string): { repo: string; origin: string } {
  const repo = join(root, 'repo');
  const origin = join(root, 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  const g = (...args: string[]) => sh(repo, 'git', args);
  g('config', 'user.email', 'test@example.com');
  g('config', 'user.name', 'Test');
  writeFileSync(join(repo, 'README.md'), '# test repo\n');
  writeFileSync(join(repo, 'check.sh'), 'grep -q good src/a.txt || { echo "a.txt is not good"; exit 1; }\n');
  g('add', '.');
  g('commit', '-qm', 'init');
  g('remote', 'add', 'origin', '../origin.git'); // relative on purpose: must work from worktrees
  g('push', '-q', 'origin', 'main');
  return { repo, origin };
}

export interface TestEnv {
  root: string;
  repo: string;
  origin: string;
  ctx: OrcaContext;
  scheduler: Scheduler;
}

export function makeEnv(opts: { settings?: (s: Settings) => void; confirm?: boolean; mainCheckout?: boolean } = {}): TestEnv {
  const root = tempDir();
  const { repo, origin } = makeRepo(root);
  const paths = orcaPaths(join(root, 'orca-home'));
  const settings = defaultSettings();
  settings.workspace_root = join(root, 'workspaces');
  settings.agents.enabled = ['fake', 'opencode'];
  settings.scheduler.tick_seconds = 0.05;
  settings.scheduler.outside_check_minutes = 0; // tests call reconcileAll themselves (outside.test.ts)
  settings.panel.diff_app = null; // tests never open apps
  settings.preview.herd = join(root, 'no-herd'); // tests never touch your real Herd (preview.test.ts fakes one)
  opts.settings?.(settings);
  const ctx = createContext({ paths, settings, db: openDb(paths.db), notify: silentNotifier, resources: idleMachine });
  addProject(ctx, repo, { name: 'demo', verify: ['sh check.sh'], agent: 'fake', mode: 'auto' });
  // Tests use worktrees unless they opt in to the main checkout.
  const row = getProjectByName(ctx.db, 'demo')!;
  const cfg = loadProjectConfig(row.configPath);
  cfg.workspace.use_main_checkout = opts.mainCheckout ?? false;
  cfg.workspace.node_version = 'project'; // tests don't depend on vite+ (node-version.test.ts covers it)
  writeProjectConfig(row.configPath, cfg);
  if (opts.confirm !== false) confirmTests(ctx, 'demo');
  else setVerifyConfirmation(ctx.db, row.id, null); // auto mode confirms on add; these tests want it unconfirmed
  return { root, repo, origin, ctx, scheduler: new Scheduler(ctx) };
}

/** A machine with plenty of room, so admission control never holds tests back. */
export const idleMachine = () => ({ loadPerCpu: 0, availableMemoryMb: 1_000_000 });

/** Edits the demo project's YAML config in place. */
export function editProject(env: TestEnv, edit: (cfg: ProjectConfig) => void): void {
  const row = getProjectByName(env.ctx.db, 'demo')!;
  const cfg = loadProjectConfig(row.configPath);
  edit(cfg);
  writeProjectConfig(row.configPath, cfg);
}

/** Creates a fake-agent task that plays the given turns. */
export function fakeTask(env: TestEnv, turns: FakeTurn[], title = 'test task', priority = 0, dependsOn?: number[]): Task {
  const description = `Do the thing.\n\`\`\`fake-agent\n${JSON.stringify(turns)}\n\`\`\``;
  return createTask(env.ctx, { project: 'demo', title, description, priority, agent: 'fake', dependsOn });
}

/** Ticks the scheduler until the task reaches one of the statuses. */
export async function runUntil(env: TestEnv, taskId: number, statuses: TaskStatus[], timeoutMs = 15_000): Promise<Task> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    await env.scheduler.tick();
    const t = getTask(env.ctx.db, taskId);
    if (statuses.includes(t.status) && !env.scheduler.isBusy()) return t;
    if (Date.now() > deadline) throw new Error(`T${taskId} stuck in ${t.status} (${t.blockedReason ?? ''} ${t.blockedDetail ?? ''})`);
    await new Promise((r) => setTimeout(r, 30));
  }
}
