// MCP tools that register projects, when the human asks in orca chat:
// add an existing repository, or set up a new one in a folder the human
// listed in settings (projects.roots), or remove one from orca. Tests start in auto mode (on a test database orca makes sure of) and
// test commands come from the repository's stack, never from the agent.
// Nothing here commits work, pushes or confirms tests.

import { basename } from 'node:path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { createProject } from '../actions/project-create.ts';
import { removeProject } from '../actions/project-remove.ts';
import { addProjectFromChat } from '../actions/project-scan.ts';
import type { ProjectConfig } from '../config/project-config.ts';
import type { OrcaContext } from '../scheduler/context.ts';
import { safe } from './results.ts';

const NAME = z.string().regex(/^[a-z0-9][a-z0-9._-]*$/i);

/** Options both tools take: none of them chooses commands. */
const OPTIONS = {
  name: NAME.optional(),
  aliases: z.array(NAME).max(5).optional().describe('other names the human uses for it, e.g. nw'),
  description: z.string().max(200).optional().describe('one line about the project, if the human gave one'),
  agent: z.enum(['opencode', 'claude']).optional().describe("the project's default agent; only if the human says"),
};

type Options = { name?: string; aliases?: string[]; description?: string; agent?: 'opencode' | 'claude' };

function summary(cfg: ProjectConfig, configPath: string, verify: string[]) {
  return {
    added: cfg.name,
    repository: cfg.repository,
    base: cfg.base_branch,
    aliases: cfg.aliases,
    agent: cfg.default_agent,
    tests: { mode: cfg.verification.mode, commands: verify },
    config: configPath,
  };
}

const RESTART = 'Claude Code coordinator: restart orca chat (orca chat -c) to read this repository; tasks can be created right away.';

export function registerProjectTools(server: McpServer, ctx: OrcaContext): void {
  server.registerTool(
    'orca_add_project',
    {
      description:
        "Register an existing git repository as an orca project, when the human asks (e.g. \"add ~/Desktop/work/brain\"). path: the repository's top folder (~ is fine). name defaults to the folder name. Tests run on their own (auto mode), always on a test database orca makes sure of first; test commands are suggested from the repository's stack (the model can't choose them). Tell the human the config path and that they can review it. The base branch is detected (develop, else the remote's default); report it.",
      inputSchema: { path: z.string().min(1), ...OPTIONS },
    },
    safe((a: { path: string } & Options) => {
      const { cfg, configPath, verify } = addProjectFromChat(ctx, a.path, a);
      return { ...summary(cfg, configPath, verify), notes: ['Tests are manual: per task the human runs orca verify T<id> or orca skip-verify T<id>.', RESTART] };
    }),
  );

  const roots = ctx.settings.projects.roots;
  server.registerTool(
    'orca_create_project',
    {
      description:
        `Set up a NEW project, when the human asks (e.g. "set up a new project called notes in work, remote git@github.com:me/notes.git"). Makes the folder <in>/<folder>, then: if the remote already has branches, clones it; otherwise git init (branch main), adds the remote as origin and makes one empty "Initial commit" so tasks have a base. Nothing is pushed: pass on the push command from next. Then registers it like orca_add_project (auto tests). in: one of ${roots.length ? roots.map((r) => `"${basename(r)}"`).join(', ') : '(none configured: tell the human to add projects.roots to ~/.orca/settings.yaml)'}. remote: optional, https://, ssh:// or git@host:owner/repo.git, exactly as the human gave it. Confirm folder, location and remote with the human before calling. It cannot create the repository on the git host; the human does that.`,
      inputSchema: {
        in: z.string().min(1).describe('where: one of the configured folders, by name'),
        folder: NAME.describe('the new folder name; also the project name unless name is given'),
        remote: z.string().optional(),
        ...OPTIONS,
      },
    },
    safe((a: { in: string; folder: string; remote?: string } & Options) => {
      const r = createProject(ctx, a);
      return { ...summary(r.cfg, r.configPath, r.verify), path: r.path, how: r.how, next: [...r.next, RESTART] };
    }),
  );

  server.registerTool(
    'orca_remove_project',
    {
      description:
        'Remove a project from orca, only when the human asks to remove that project by name (e.g. "remove mobile-agent from orca"); if the name is unclear, ask first. The repository folder is never touched. Refused while the project has unfinished tasks (queued, running, in review, waiting): list them and ask the human whether to cancel or finish them. A project that never had a task is deleted; one with task history is archived (hidden, its finished tasks kept) and comes back if added again.',
      inputSchema: { name: NAME },
    },
    safe((a: { name: string }) => ({ ...removeProject(ctx, a.name), notes: ['Claude Code coordinator: restart orca chat (orca chat -c) so its project list drops it.'] })),
  );
}
