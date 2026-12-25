// Deterministic fake agent for tests and demos. No model calls.
//
// The scenario is read from the task description, inside a fenced block:
//
//   ```fake-agent
//   [ {"write": {"src/a.txt": "hello"}, "branch": "feature/a"},
//     {"write": {"src/a.txt": "fixed"}} ]
//   ```
//
// Turn N of the array is played on the task's Nth run. See FakeTurn for
// the supported fields; the script itself is ./fake-agent-script.ts.

import { fileURLToPath } from 'node:url';
import type { SpawnSpec } from '../supervisor/process.ts';
import {
  type AgentRunner,
  emptyOutcome,
  extractBranch,
  parseJsonLines,
  type RunnerContext,
  type RunOutcome,
} from './agent-runner.ts';

export interface FakeTurn {
  /** Files to write, relative to the workspace. */
  write?: Record<string, string>;
  /** Files to delete, relative to the workspace. */
  delete?: string[];
  /** Shell commands to report as refused (needs approval). */
  deny?: string[];
  /** Non-shell tool uses to report as refused, e.g. a Write outside the worktree. */
  refuseTool?: { tool: string; input: string }[];
  error?: string;
  rateLimit?: boolean;
  /** With rateLimit: when the limit resets (ISO). */
  resetsAt?: string;
  exitCode?: number;
  sleepMs?: number;
  /** Final message; ORCA_BRANCH is appended when `branch` is set. */
  text?: string;
  branch?: string;
  /** Run `git commit` (to test the agent_committed guard). */
  commit?: boolean;
}

const SCRIPT = fileURLToPath(new URL('./fake-agent-script.ts', import.meta.url));

export function parseScenario(description: string): FakeTurn[] {
  const m = /```fake-agent\s*\n([\s\S]*?)```/.exec(description);
  if (!m?.[1]) return [{ write: { 'FAKE_AGENT.txt': 'changed by fake agent\n' }, text: 'done' }];
  return JSON.parse(m[1]) as FakeTurn[];
}

export class FakeRunner implements AgentRunner {
  readonly type = 'fake' as const;

  unavailableReason(): string | null {
    return null;
  }

  buildStart(ctx: RunnerContext): SpawnSpec {
    return this.spec(ctx, `fake-${ctx.task.id}`);
  }

  buildResume(ctx: RunnerContext, sessionId: string): SpawnSpec {
    return this.spec(ctx, sessionId);
  }

  /**
   * The reviewer's answer: the JSON in a ```fake-review block of the task
   * description (default: assesses nothing). "GARBAGE" answers without
   * JSON; "WRITE" edits a file (a reviewer breaking its read-only rules); a
   * JSON array gives one answer per review round. A whole-plan review reads
   * a ```fake-plan-review block the same way.
   */
  buildReview(ctx: RunnerContext, prompt = ''): SpawnSpec {
    const whole = prompt.includes('Your job is the WHOLE');
    const block = whole ? 'fake-plan-review' : 'fake-review';
    let raw = new RegExp('```' + block + '\\s*\\n([\\s\\S]*?)```').exec(ctx.task.description)?.[1]?.trim() ?? '{"criteria": [], "concerns": []}';
    // A JSON array: one answer per review round (the last one repeats).
    if (raw.startsWith('[')) {
      const rounds = JSON.parse(raw) as unknown[];
      raw = JSON.stringify(rounds[Math.min(whole ? ctx.task.planReviewFixes : ctx.task.reviewFixes, rounds.length - 1)]);
    }
    const json = (s: string) => `Reviewed.\n\`\`\`json\n${s}\n\`\`\``;
    const turn: FakeTurn =
      raw === 'GARBAGE' ? { text: 'Looks fine to me!' } : raw === 'WRITE' ? { text: json('{"criteria": [], "concerns": []}'), write: { 'REVIEWER_WAS_HERE.txt': 'x' } } : { text: json(raw) };
    return { cmd: process.execPath, args: [SCRIPT, `${whole ? 'plan-review' : 'review'}-${ctx.task.id}`, JSON.stringify(turn)], cwd: ctx.workspace, env: ctx.env };
  }

  private spec(ctx: RunnerContext, sessionId: string): SpawnSpec {
    const turns = parseScenario(ctx.task.description);
    const turn = turns[Math.min(ctx.attempt, turns.length) - 1] ?? {};
    return {
      cmd: process.execPath,
      args: [SCRIPT, sessionId, JSON.stringify(turn)],
      cwd: ctx.workspace,
      env: ctx.env,
    };
  }

  parseOutput(stdout: string, stderr: string): RunOutcome {
    const out = emptyOutcome();
    for (const ev of parseJsonLines(stdout)) {
      if (ev.type === 'session') out.sessionId = String(ev.id);
      if (ev.type === 'denied') out.denied.push({ tool: typeof ev.tool === 'string' ? ev.tool : 'bash', command: String(ev.command) });
      if (ev.type === 'text') out.finalText = String(ev.text);
      if (ev.type === 'error') {
        out.error = String(ev.message);
        out.rateLimited = ev.rateLimit === true;
        if (typeof ev.resetsAt === 'string') out.limitResetsAt = ev.resetsAt;
      }
    }
    if (!out.sessionId && stderr.trim()) out.error = stderr.trim();
    out.suggestedBranch = extractBranch(out.finalText);
    return out;
  }

  describeActivity(stdoutTail: string): string | null {
    const last = parseJsonLines(stdoutTail).at(-1);
    return last?.type === 'activity' ? String(last.text) : null;
  }
}
