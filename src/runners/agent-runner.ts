// The contract every coding-agent adapter implements.
//
// Runners are deliberately small and pure: they only know how to build the
// command line for their harness and how to read its output log. Starting,
// watching, timing out and killing processes is the supervisor's job
// (src/supervisor), and deciding what happens next is the scheduler's job.
// To add a harness: implement AgentRunner and register it in ./registry.ts.

import type { ProjectConfig } from '../config/project-config.ts';
import type { Settings } from '../config/settings.ts';
import type { AgentType, Task } from '../domain/types.ts';
import type { BashRules } from '../policy/command-policy.ts';
import type { SpawnSpec } from '../supervisor/process.ts';

export interface RunnerContext {
  task: Task;
  project: ProjectConfig;
  settings: Settings;
  workspace: string;
  rules: BashRules;
  /** Sanitized environment for the agent process (see ./env.ts). */
  env: NodeJS.ProcessEnv;
  /** 1-based attempt number of this run for the task. */
  attempt: number;
  /**
   * Reviews only: brain's MCP server with its read lookups (settings coordinator.brain_mcp).
   * `off`: the server's other tools, switched off by name where a harness can't allow-list.
   */
  brain?: { command: string; args: string[]; off: string[] };
}

export interface DeniedCommand {
  tool: string;
  command: string;
}

/** What orca learned from an agent's output after the process ended. */
export interface RunOutcome {
  sessionId: string | null;
  /** Commands the policy refused because they need human approval. */
  denied: DeniedCommand[];
  /** The agent's last message. */
  finalText: string | null;
  /** Error reported by the harness or provider, if any. */
  error: string | null;
  rateLimited: boolean;
  /** When the usage limit resets (ISO), if the harness said so. */
  limitResetsAt?: string | null;
  /** Branch name the agent proposed (ORCA_BRANCH: line), if any. */
  suggestedBranch: string | null;
}

export interface AgentRunner {
  readonly type: AgentType;
  /** Returns null if the harness can be used, otherwise why not. */
  unavailableReason(settings: Settings): string | null;
  buildStart(ctx: RunnerContext, prompt: string): SpawnSpec;
  buildResume(ctx: RunnerContext, sessionId: string, message: string): SpawnSpec;
  /**
   * A read-only review run (docs/verification.md, step 3): no edits, only
   * read-only commands (`rules`: see reviewRules), nothing that would ask.
   */
  buildReview(ctx: RunnerContext, prompt: string): SpawnSpec;
  /** Parses the full stdout log (and stderr) after the process exits. */
  parseOutput(stdout: string, stderr: string): RunOutcome;
  /** Short description of the latest activity from a partial stdout log. */
  describeActivity(stdoutTail: string): string | null;
}

/** Tool names that run shell commands. Only these can be approved and run by orca. */
export function isShellTool(tool: string): boolean {
  return ['bash', 'shell'].includes(tool.toLowerCase());
}

export function emptyOutcome(): RunOutcome {
  return { sessionId: null, denied: [], finalText: null, error: null, rateLimited: false, suggestedBranch: null };
}

// Matches provider limit messages, e.g. "Claude AI usage limit reached",
// "5-hour limit reached", "You've hit your usage limit", "usage_limit_reached",
// "Rate limit reached for requests", "insufficient_quota", HTTP 429, "overloaded".
const RATE_LIMIT_RE = /rate.?limit|usage.?limit|limit reached|hit your (usage )?limit|quota|too many requests|\b429\b|overloaded/i;

export function looksRateLimited(message: string): boolean {
  return RATE_LIMIT_RE.test(message);
}

/** Extracts `ORCA_BRANCH: name` from the agent's final message. */
export function extractBranch(text: string | null): string | null {
  if (!text) return null;
  const m = /ORCA_BRANCH:\s*`?([\w./-]+)`?/.exec(text);
  return m?.[1] ?? null;
}

/** Parses JSONL, skipping lines that are not JSON objects. */
export function parseJsonLines(text: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (!t.startsWith('{')) continue;
    try {
      out.push(JSON.parse(t) as Record<string, unknown>);
    } catch {
      // partial line while the process is still writing
    }
  }
  return out;
}
