// Read models for earlier Claude Code sessions (run outside orca) in
// registered projects: `orca sessions` and the coordinator's
// orca_find_sessions / orca_session tools. See sessions/claude.ts.

import { loadProject } from '../actions/projects.ts';
import type { ProjectConfig } from '../config/project-config.ts';
import { listProjects } from '../db/projects.ts';
import type { OrcaContext } from '../scheduler/context.ts';
import { findClaudeSessions, readClaudeSession, type SessionDetail, type SessionInfo } from '../sessions/claude.ts';
import { sessionWork, type SessionWork } from '../sessions/work.ts';

export type SessionRow = SessionInfo & { project: string };
export type SessionView = SessionDetail & { project: string; work: SessionWork; resume: string };

function projectConfigs(ctx: OrcaContext, project?: string): ProjectConfig[] {
  if (project) return [loadProject(ctx, project).cfg];
  return listProjects(ctx.db).map((p) => loadProject(ctx, p.name).cfg);
}

/** Session ids of orca's own agent runs (those are orca tasks, not earlier sessions). */
function orcaSessionIds(ctx: OrcaContext): Set<string> {
  const rows = ctx.db.prepare('SELECT session_id AS id FROM runs WHERE session_id IS NOT NULL UNION SELECT session_id FROM tasks WHERE session_id IS NOT NULL').all();
  return new Set(rows.map((r) => String((r as { id: unknown }).id)));
}

function projectOf(cfgs: ProjectConfig[], cwd: string): string {
  return cfgs.find((c) => cwd === c.repository || cwd.startsWith(`${c.repository}/`))?.name ?? '?';
}

export function findSessions(ctx: OrcaContext, q: { project?: string; text?: string; days?: number; limit?: number }): SessionRow[] {
  const cfgs = projectConfigs(ctx, q.project);
  return findClaudeSessions({
    repos: cfgs.map((c) => c.repository),
    words: (q.text ?? '').split(/\s+/).filter(Boolean),
    days: q.days,
    limit: q.limit,
    exclude: orcaSessionIds(ctx),
  }).map((s) => ({ ...s, project: projectOf(cfgs, s.cwd) }));
}

export function sessionView(ctx: OrcaContext, id: string): SessionView {
  const cfgs = projectConfigs(ctx);
  const s = readClaudeSession(id.trim(), cfgs.map((c) => c.repository));
  const cfg = cfgs.find((c) => s.cwd === c.repository || s.cwd.startsWith(`${c.repository}/`))!;
  return { ...s, project: cfg.name, work: sessionWork(cfg, s), resume: `cd ${s.cwd} && claude -r ${s.id}` };
}
