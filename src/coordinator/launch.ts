// Builds the command line for `orca chat`: an interactive Claude Code or
// OpenCode session acting as the coordinator. It gets orca's MCP server,
// read access to the registered repositories, and the coordinator prompt.
// Nothing in the user's global config is changed: everything is passed
// per launch (flags for Claude, OPENCODE_CONFIG_CONTENT for OpenCode).

import { readPlaybook } from '../config/playbook.ts';
import { mkdirSync } from 'node:fs';
import { expandHome } from '../config/paths.ts';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ProjectConfig } from '../config/project-config.ts';
import type { Settings } from '../config/settings.ts';
import type { OrcaPaths } from '../config/paths.ts';
import { DEFAULT_ALLOW, DEFAULT_DENY } from '../policy/command-policy.ts';
import { sanitizedEnv } from '../runners/env.ts';
import type { SpawnSpec } from '../supervisor/process.ts';
import { coordinatorPrompt } from './prompt.ts';
import { worksOnBase } from '../actions/task-branches.ts';
import { finishesItself } from '../actions/auto-finish.ts';

const ORCA_BIN = fileURLToPath(new URL('../../bin/orca.js', import.meta.url));

/** MCP tools that only read; the coordinator may call them without asking. */
export const READ_TOOLS = [
  'orca_status',
  'orca_task',
  'orca_task_log',
  'orca_approvals',
  'orca_conflicts',
  'orca_projects',
  'orca_plans',
  'orca_plan',
  'orca_inbox',
  'orca_find_tasks',
  'orca_find_sessions',
  'orca_session',
  'orca_trust',
  'orca_check_plan',
  'orca_playbook',
  'orca_triage',
  'orca_draft',
  'orca_intake',
];

/**
 * MCP tools that queue, cancel, retry or finish work. The coordinator calls
 * them only after the human agreed or asked in the chat (prompt rules).
 * Retry runs the agent again under the same permissions; finish is
 * personal projects only (exactly orca finish; work projects refuse), so
 * nothing of a work project leaves the machine. Pre-allowed so Claude
 * Code's own permission check (e.g. auto mode, which can't see the chat
 * agreement) doesn't block them or ask a second time.
 */
export const WRITE_TOOLS = ['orca_create_plan', 'orca_create_task', 'orca_cancel_task', 'orca_retry_task', 'orca_finish_task'];

/** brain's MCP tools (all read-only lookups of the human's work history), when settings coordinator.brain_mcp is set. */
export const BRAIN_READ_TOOLS = ['search', 'get', 'related', 'recent', 'projects'];

/** Shell patterns the coordinator must never run (human-only orca commands, git writes). */
const COORDINATOR_DENY = [...DEFAULT_DENY, 'orca *', '*bin/orca.js*', 'git add*', 'rm *', 'mv *'];

export interface CoordinatorOptions {
  agent: 'claude' | 'opencode';
  /** Continue the previous coordinator conversation. */
  resume?: boolean;
}

export function coordinatorDir(paths: OrcaPaths): string {
  return join(paths.home, 'coordinator');
}

function coordinatorEnv(paths: OrcaPaths): NodeJS.ProcessEnv {
  // ORCA_HOME is kept so `orca mcp` opens the same database; ORCA (worker
  // marker) is never set, ORCA_COORDINATOR makes human-only CLI commands refuse.
  return { ...sanitizedEnv(), ORCA_HOME: paths.home, ORCA_COORDINATOR: '1' };
}

/**
 * Folders the chat may read: each configured project root (projects.roots)
 * that holds projects, plus projects outside every root. One folder per root
 * instead of one per repository, so Claude Code asks to trust each root at
 * most once (and never, once you trusted the root itself).
 */
export function chatDirs(projects: readonly ProjectConfig[], roots: readonly string[]): string[] {
  const clean = roots.map((r) => r.replace(/\/+$/, ''));
  const dirs = new Set<string>();
  for (const p of projects) dirs.add(clean.find((r) => p.repository === r || p.repository.startsWith(`${r}/`)) ?? p.repository);
  return [...dirs];
}

export function buildCoordinator(paths: OrcaPaths, settings: Settings, projects: ProjectConfig[], opts: CoordinatorOptions): SpawnSpec {
  const cwd = coordinatorDir(paths);
  mkdirSync(cwd, { recursive: true });
  const brain = settings.coordinator.brain_mcp;
  const prompt = coordinatorPrompt(projects, new Map(projects.flatMap((p) => { const pb = readPlaybook(paths, p.name); return pb ? [[p.name, pb] as const] : []; })), { brain: Boolean(brain), direct: new Set(projects.filter((p) => worksOnBase(settings, p)).map((p) => p.name)), autoFinish: new Set(projects.filter((p) => finishesItself(settings, p)).map((p) => p.name)) });
  const mcp = { command: process.execPath, args: [ORCA_BIN, 'mcp'] };
  const brainArgs = brain ? brain.args.map(expandHome) : [];
  const env = coordinatorEnv(paths);

  if (opts.agent === 'claude') {
    const c = settings.agents.claude;
    const args = [
      '--mcp-config', JSON.stringify({ mcpServers: { orca: { type: 'stdio', ...mcp, env: { ORCA_HOME: paths.home } }, ...(brain ? { brain: { type: 'stdio', command: brain.command, args: brainArgs } } : {}) } }),
      '--strict-mcp-config',
      '--setting-sources', '',
      '--append-system-prompt', prompt,
      ...chatDirs(projects, settings.projects.roots).flatMap((d) => ['--add-dir', d]),
      '--allowedTools', 'Read', 'Glob', 'Grep', 'TodoWrite', ...[...READ_TOOLS, ...WRITE_TOOLS].map((t) => `mcp__orca__${t}`), ...(brain ? BRAIN_READ_TOOLS.map((t) => `mcp__brain__${t}`) : []), ...DEFAULT_ALLOW.map((p) => `Bash(${p})`),
      '--disallowedTools', 'Edit', 'Write', 'NotebookEdit', ...COORDINATOR_DENY.map((p) => `Bash(${p})`),
      ...(c.model ? ['--model', c.model] : []),
      ...(opts.resume ? ['--continue'] : []),
    ];
    return { cmd: c.binary, args, cwd, env };
  }

  const bash: Record<string, string> = { '*': 'ask' };
  for (const p of DEFAULT_ALLOW) bash[p] = 'allow';
  for (const p of COORDINATOR_DENY) bash[p] = 'deny';
  const config = {
    default_agent: 'orca-coordinator',
    agent: {
      'orca-coordinator': {
        mode: 'primary',
        description: 'orca coordinator: plans and tracks tasks, never edits code',
        model: settings.agents.opencode.model,
        prompt,
        permission: { edit: 'deny', read: 'allow', glob: 'allow', grep: 'allow', list: 'allow', external_directory: 'allow', webfetch: 'ask', bash },
      },
    },
    mcp: {
      orca: { type: 'local', command: [mcp.command, ...mcp.args], environment: { ORCA_HOME: paths.home }, enabled: true },
      ...(brain ? { brain: { type: 'local', command: [brain.command, ...brainArgs], enabled: true } } : {}),
    },
  };
  // --standalone: the shared background service ignores per-launch config.
  return {
    cmd: settings.agents.opencode.binary,
    args: ['--standalone', ...(opts.resume ? ['--continue'] : [])],
    cwd,
    env: { ...env, OPENCODE_CONFIG_CONTENT: JSON.stringify(config) },
  };
}
