// Shared dependencies passed to the scheduler and to human actions.
// Build one with `createContext()`; tests build one pointing at temp dirs.

import { loadProjectConfig, type ProjectConfig } from '../config/project-config.ts';
import { type OrcaPaths, orcaPaths } from '../config/paths.ts';
import { loadSettings, type Settings } from '../config/settings.ts';
import { type Db, openDb } from '../db/database.ts';
import { getProject, listCommandRules } from '../db/projects.ts';
import type { AgentType, ProjectRow, Task } from '../domain/types.ts';
import { macNotifier, type Notifier } from '../notify/notify.ts';
import { type BashRules, bashRules } from '../policy/command-policy.ts';
import type { AgentRunner } from '../runners/agent-runner.ts';
import { getRunner } from '../runners/registry.ts';
import { type ResourceSample, sampleResources } from '../supervisor/resources.ts';
import type { CommandReviewer } from './approval-review-step.ts';
import type { Capture } from '../verification/screenshot.ts';

export interface OrcaContext {
  db: Db;
  paths: OrcaPaths;
  settings: Settings;
  notify: Notifier;
  runnerFor: (type: AgentType) => AgentRunner;
  /** Machine load sample for admission control (tests inject a fake). */
  resources: () => ResourceSample;
  /** Screenshot checks' browser (default headless Chrome; tests inject a fake). */
  capture?: Capture;
  /** The command reviewer model (default: approvals.reviewer through OpenCode; tests inject a fake). */
  commandReviewer?: CommandReviewer;
  /** Lists brain's MCP tools (default: asks the server; tests inject a fake). */
  brainTools?: (server: { command: string; args: string[] }) => Promise<string[] | null>;
}

export function createContext(overrides: Partial<OrcaContext> = {}): OrcaContext {
  const paths = overrides.paths ?? orcaPaths();
  const settings = overrides.settings ?? loadSettings(paths);
  return {
    paths,
    settings,
    db: overrides.db ?? openDb(paths.db),
    notify: overrides.notify ?? macNotifier(settings),
    runnerFor: overrides.runnerFor ?? getRunner,
    resources: overrides.resources ?? sampleResources,
    ...(overrides.capture ? { capture: overrides.capture } : {}),
    ...(overrides.commandReviewer ? { commandReviewer: overrides.commandReviewer } : {}),
    ...(overrides.brainTools ? { brainTools: overrides.brainTools } : {}),
  };
}

export interface LoadedProject {
  row: ProjectRow;
  cfg: ProjectConfig;
}

/**
 * The task's project, with base_branch replaced by the task's own base
 * branch if it has one (a hotfix starts from master, not develop). Read-only:
 * never write this cfg back to the project YAML.
 */
export function projectForTask(ctx: OrcaContext, task: Task): LoadedProject {
  const row = getProject(ctx.db, task.projectId);
  const cfg = loadProjectConfig(row.configPath);
  return { row, cfg: task.baseBranch ? { ...cfg, base_branch: task.baseBranch } : cfg };
}

export function rulesFor(ctx: OrcaContext, p: LoadedProject, extraAllow: readonly string[] = []): BashRules {
  return bashRules({
    projectAllow: [...p.cfg.policy.allow, ...extraAllow],
    projectDeny: p.cfg.policy.deny,
    approvedRules: listCommandRules(ctx.db, p.row.id),
  });
}
