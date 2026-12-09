// Agent pauses: while an agent is paused the scheduler starts none of its
// tasks. Orca pauses an agent itself when it hits a usage limit, so the
// other queued tasks don't run into the same limit, and resumes it at
// resume_at (when the limit resets; settings agents.auto_resume). A pause
// without resume_at (yours, or auto_resume off) only you end.

import type { AgentType } from '../domain/types.ts';
import { type Db, now } from './database.ts';

export interface AgentPause {
  agent: AgentType;
  reason: string;
  pausedAt: string;
  /** When orca resumes it by itself; null: only you do. */
  resumeAt: string | null;
}

/** Returns false if the agent was already paused. */
export function pauseAgent(db: Db, agent: AgentType, reason: string, resumeAt: string | null = null): boolean {
  const res = db.prepare('INSERT OR IGNORE INTO agent_pauses (agent, reason, paused_at, resume_at) VALUES (?, ?, ?, ?)').run(agent, reason, now(), resumeAt);
  // Already paused by a usage limit: the later reset wins (a pause of yours, without resume_at, stays yours).
  if (res.changes === 0 && resumeAt) db.prepare('UPDATE agent_pauses SET resume_at = ? WHERE agent = ? AND resume_at IS NOT NULL AND resume_at < ?').run(resumeAt, agent, resumeAt);
  return res.changes === 1;
}

/** Returns false if the agent was not paused. */
export function unpauseAgent(db: Db, agent: AgentType): boolean {
  return db.prepare('DELETE FROM agent_pauses WHERE agent = ?').run(agent).changes === 1;
}

export function listAgentPauses(db: Db): Map<AgentType, AgentPause> {
  const rows = db.prepare('SELECT agent, reason, paused_at, resume_at FROM agent_pauses').all() as { agent: AgentType; reason: string; paused_at: string; resume_at: string | null }[];
  return new Map(rows.map((r) => [r.agent, { agent: r.agent, reason: r.reason, pausedAt: r.paused_at, resumeAt: r.resume_at }]));
}
