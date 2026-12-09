// Human control over agents: see which are paused or busy, pause one by
// hand, resume one (optionally retrying its usage-limited tasks).

import { listAgentPauses, pauseAgent, unpauseAgent, type AgentPause } from '../db/agents.ts';
import { recordEvent } from '../db/events.ts';
import { listTasks } from '../db/tasks.ts';
import type { AgentType } from '../domain/types.ts';
import type { OrcaContext } from '../scheduler/context.ts';
import { retryTask } from './tasks.ts';

/** Agents whose usage-limit pause is over (resume_at passed): resumed, their limited tasks retried. Each scheduler tick. */
export function autoResumeAgents(ctx: OrcaContext, nowMs = Date.now()): void {
  for (const p of listAgentPauses(ctx.db).values()) {
    if (!p.resumeAt || Date.parse(p.resumeAt) > nowMs) continue;
    const r = resumeAgent(ctx, p.agent, { retry: true });
    recordEvent(ctx.db, 'agent.auto_resumed', { payload: { agent: p.agent, retried: r.retried, failed: r.failed } });
    ctx.notify(`orca: ${p.agent} resumed`, `its usage limit reset${r.retried.length ? `; retrying ${r.retried.map((id) => `T${id}`).join(', ')}` : ''}`);
  }
}

export interface AgentInfo {
  agent: AgentType;
  enabled: boolean;
  paused: AgentPause | null;
  running: number;
  /** settings agents.max_concurrent for this agent, if set. */
  limit: number | null;
  /** Tasks BLOCKED on this agent's usage limit. */
  rateLimited: number[];
}

export function listAgents(ctx: OrcaContext): AgentInfo[] {
  const pauses = listAgentPauses(ctx.db);
  const tasks = listTasks(ctx.db, { statuses: ['RUNNING', 'BLOCKED'] });
  const names = [...new Set<AgentType>(['opencode', 'claude', ...ctx.settings.agents.enabled, ...pauses.keys()])];
  return names.map((agent) => ({
    agent,
    enabled: ctx.settings.agents.enabled.includes(agent),
    paused: pauses.get(agent) ?? null,
    running: tasks.filter((t) => t.agentType === agent && t.status === 'RUNNING').length,
    limit: ctx.settings.agents.max_concurrent[agent] ?? null,
    rateLimited: tasks.filter((t) => t.agentType === agent && t.blockedReason === 'rate_limit').map((t) => t.id),
  }));
}

export function pauseAgentByHand(ctx: OrcaContext, agent: AgentType, reason = 'paused by you'): boolean {
  const changed = pauseAgent(ctx.db, agent, reason);
  if (changed) recordEvent(ctx.db, 'agent.paused', { payload: { agent, reason } });
  return changed;
}

/**
 * Lets the scheduler start this agent's tasks again. With `retry`, also puts
 * its usage-limited tasks back to work (resuming their sessions).
 */
export function resumeAgent(ctx: OrcaContext, agent: AgentType, opts: { retry?: boolean } = {}): { retried: number[]; failed: string[] } {
  if (unpauseAgent(ctx.db, agent)) recordEvent(ctx.db, 'agent.resumed', { payload: { agent } });
  const retried: number[] = [];
  const failed: string[] = [];
  if (opts.retry) {
    for (const t of listTasks(ctx.db, { statuses: ['BLOCKED'] })) {
      if (t.agentType !== agent || t.blockedReason !== 'rate_limit') continue;
      try {
        retryTask(ctx, t.id);
        retried.push(t.id);
      } catch (err) {
        failed.push(`T${t.id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
  return { retried, failed };
}
