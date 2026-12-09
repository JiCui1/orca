// `orca agents`: which agents are running, paused (usage limit) or capped.

import type { Command } from 'commander';
import { listAgents, pauseAgentByHand, resumeAgent } from '../../actions/agents.ts';
import type { AgentType } from '../../domain/types.ts';
import { createContext } from '../../scheduler/context.ts';
import { ago, c, printJson, table } from '../output.ts';

const AGENTS = ['opencode', 'claude', 'fake'];

function parseAgent(name: string): AgentType {
  if (!AGENTS.includes(name)) throw new Error(`unknown agent "${name}" (opencode | claude)`);
  return name as AgentType;
}

export function registerAgentCommands(program: Command): void {
  const agents = program
    .command('agents')
    .description('agent status: running, paused on a usage limit, limits')
    .option('--json', 'machine-readable output')
    .action((o: { json?: boolean }) => {
      const rows = listAgents(createContext());
      if (o.json) return printJson(rows);
      console.log(
        table(
          ['AGENT', 'STATE', 'RUNNING', 'RATE-LIMITED TASKS'],
          rows.map((r) => [
            r.agent,
            !r.enabled ? c.dim('disabled') : r.paused ? c.yellow(`paused ${ago(r.paused.pausedAt)} ago: ${r.paused.reason}${r.paused.resumeAt ? `; resumes by itself at ${new Date(r.paused.resumeAt).toLocaleString()}` : ''}`) : c.green('active'),
            `${r.running}${r.limit ? `/${r.limit}` : ''}`,
            r.rateLimited.map((id) => `T${id}`).join(', '),
          ]),
        ),
      );
    });

  agents
    .command('pause <agent>')
    .description('stop starting tasks with this agent (running ones continue)')
    .option('-r, --reason <text>', 'shown in status')
    .action((agent: string, o: { reason?: string }) => {
      const changed = pauseAgentByHand(createContext(), parseAgent(agent), o.reason);
      console.log(changed ? `${agent} paused` : `${agent} was already paused`);
    });

  agents
    .command('resume <agent>')
    .description('start this agent\'s tasks again')
    .option('--retry', 'also retry its tasks blocked on the usage limit (resumes their sessions)')
    .action((agent: string, o: { retry?: boolean }) => {
      const res = resumeAgent(createContext(), parseAgent(agent), o);
      console.log(`${agent} resumed${res.retried.length ? `; retrying ${res.retried.map((id) => `T${id}`).join(', ')}` : ''}`);
      for (const f of res.failed) console.log(c.yellow(`not retried: ${f}`));
    });
}
