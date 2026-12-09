// CLI entry: builds the `orca` command tree. Each file in ./commands
// registers one group of commands; the actual work lives in src/actions
// (human actions) and src/scheduler (the loop).

import { Command } from 'commander';
import { HUMAN_ONLY, requireHuman } from './human-only.ts';
import { registerAgentCommands } from './commands/agents.ts';
import { registerApprovalCommands } from './commands/approvals.ts';
import { registerGitCommands } from './commands/git.ts';
import { registerDiskCommands } from './commands/disk.ts';
import { registerEvidenceCommands } from './commands/evidence.ts';
import { registerTrustCommands } from './commands/trust.ts';
import { registerOutsideCommands } from './commands/outside.ts';
import { registerIntakeCommands } from './commands/intake.ts';
import { registerPlaybookCommands } from './commands/playbook.ts';
import { registerTriageCommands } from './commands/triage.ts';
import { registerInitCommand } from './commands/init.ts';
import { registerInspectCommands } from './commands/inspect.ts';
import { registerPanelCommands } from './commands/panel.ts';
import { registerPlanCommands } from './commands/plan.ts';
import { registerProjectCommands } from './commands/project.ts';
import { registerRunCommands } from './commands/run.ts';
import { registerSchedulerCommands } from './commands/scheduler.ts';
import { registerSessionCommands } from './commands/sessions.ts';
import { registerTaskCommands } from './commands/task.ts';
import { registerPreviewCommands } from './commands/preview.ts';
import { registerVerifyCommands } from './commands/verify.ts';

export function buildProgram(): Command {
  const program = new Command('orca')
    .description('Local-first orchestrator for AI coding agents, with you in the loop.')
    .version('0.1.0')
    .showHelpAfterError();
  // Human decisions refuse to run inside agents (see human-only.ts).
  program.hook('preAction', (_root, action) => {
    const path: string[] = [];
    for (let c: Command | null = action; c && c !== program; c = c.parent) path.unshift(c.name());
    const name = path.join(' ');
    if (HUMAN_ONLY.has(name)) requireHuman(name);
  });
  registerInitCommand(program);
  registerProjectCommands(program);
  registerTaskCommands(program);
  registerRunCommands(program);
  registerSchedulerCommands(program);
  registerInspectCommands(program);
  registerApprovalCommands(program);
  registerVerifyCommands(program);
  registerEvidenceCommands(program);
  registerTrustCommands(program);
  registerOutsideCommands(program);
  registerIntakeCommands(program);
  registerPlaybookCommands(program);
  registerTriageCommands(program);
  registerAgentCommands(program);
  registerPlanCommands(program);
  registerPanelCommands(program);
  registerSessionCommands(program);
  registerDiskCommands(program);
  registerGitCommands(program);
  registerPreviewCommands(program);
  program
    .command('mcp')
    .description('MCP server on stdio for Claude Code / OpenCode (read status, create/cancel tasks; never approve/commit/push)')
    .action(async () => {
      const { runMcpServer } = await import('../mcp/server.ts');
      await runMcpServer();
    });
  return program;
}

export async function main(argv: string[]): Promise<void> {
  await buildProgram().parseAsync(argv);
}
