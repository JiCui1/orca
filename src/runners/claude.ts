// Claude Code adapter (`claude -p --output-format stream-json`).
//
// Verified against Claude Code 2.1.317 (see docs/harness-notes.md):
// - `--permission-prompts none`: anything that would prompt is refused and
//   listed in the final `result` event's `permission_denials`.
// - `--permission-mode auto` (settings agents.claude.permission_mode, the
//   default): Claude Code's own auto mode decides like it does for you in the
//   CLI; what it refuses is listed in `permission_denials` and becomes an
//   approval in orca. orca's deny rules (commit, push, reset, ...) still apply
//   as --disallowedTools. `rules`: acceptEdits + orca's allow list only.
//   Verified headless: a python heredoc runs, `git push` stays denied.
// - `--setting-sources ""` + `--strict-mcp-config`: the user's own allow
//   rules, hooks and MCP servers do not apply to orca runs.
// - `--session-id <uuid>` presets the session id; `-r <id>` resumes it.

import { BRAIN_READ_TOOLS } from '../workspace/brain-tools.ts';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { Settings } from '../config/settings.ts';
import type { BashRules } from '../policy/command-policy.ts';
import type { SpawnSpec } from '../supervisor/process.ts';
import {
  type AgentRunner,
  emptyOutcome,
  extractBranch,
  looksRateLimited,
  parseJsonLines,
  type RunnerContext,
  type RunOutcome,
} from './agent-runner.ts';

interface ContentBlock {
  type?: string;
  name?: string;
  text?: string;
  input?: Record<string, unknown>;
}

interface Denial {
  tool_name?: string;
  tool_input?: Record<string, unknown>;
}

/** orca bash patterns -> Claude permission rules. */
export function claudeToolRules(rules: BashRules): { allowed: string[]; disallowed: string[] } {
  return {
    allowed: ['Read', 'Glob', 'Grep', 'TodoWrite', ...rules.allow.map((p) => `Bash(${p})`)],
    disallowed: rules.deny.map((p) => `Bash(${p})`),
  };
}

export class ClaudeRunner implements AgentRunner {
  readonly type = 'claude' as const;

  unavailableReason(settings: Settings): string | null {
    const r = spawnSync(settings.agents.claude.binary, ['--version'], { encoding: 'utf8' });
    return r.status === 0 ? null : `claude binary "${settings.agents.claude.binary}" not runnable`;
  }

  buildStart(ctx: RunnerContext, prompt: string): SpawnSpec {
    return this.spec(ctx, ['--session-id', randomUUID()], prompt);
  }

  buildResume(ctx: RunnerContext, sessionId: string, message: string): SpawnSpec {
    return this.spec(ctx, ['-r', sessionId], message);
  }

  buildReview(ctx: RunnerContext, prompt: string): SpawnSpec {
    const model = ctx.project.claude_model ?? ctx.settings.agents.claude.model;
    const effort = ctx.project.claude_effort ?? ctx.settings.agents.claude.effort;
    const args = [
      '-p',
      '--output-format', 'stream-json',
      '--verbose',
      '--session-id', randomUUID(),
      '--setting-sources', '',
      '--strict-mcp-config',
      ...(ctx.brain ? ['--mcp-config', JSON.stringify({ mcpServers: { brain: { type: 'stdio', command: ctx.brain.command, args: ctx.brain.args } } })] : []),
      '--permission-mode', 'dontAsk', // only the tools allowed below run; edits and everything else are refused
      '--permission-prompts', 'none',
      ...(model ? ['--model', model] : []),
      '--effort', effort,
      '--allowedTools', 'Read', 'Glob', 'Grep', ...(ctx.brain ? BRAIN_READ_TOOLS.map((t) => `mcp__brain__${t}`) : []), ...ctx.rules.allow.map((p) => `Bash(${p})`),
      '--disallowedTools', 'Edit', 'Write', 'NotebookEdit', 'WebFetch', 'WebSearch', ...ctx.rules.deny.map((p) => `Bash(${p})`),
      '--',
      prompt,
    ];
    return { cmd: ctx.settings.agents.claude.binary, args, cwd: ctx.workspace, env: ctx.env };
  }

  private spec(ctx: RunnerContext, session: string[], message: string): SpawnSpec {
    const { allowed, disallowed } = claudeToolRules(ctx.rules);
    const model = ctx.project.claude_model ?? ctx.settings.agents.claude.model;
    const effort = ctx.project.claude_effort ?? ctx.settings.agents.claude.effort;
    const args = [
      '-p',
      '--output-format', 'stream-json',
      '--verbose',
      ...session,
      '--setting-sources', '',
      '--strict-mcp-config',
      '--permission-mode', ctx.settings.agents.claude.permission_mode === 'auto' ? 'auto' : 'acceptEdits',
      '--permission-prompts', 'none',
      ...(model ? ['--model', model] : []),
      '--effort', effort,
      '--allowedTools', ...allowed,
      ...(disallowed.length ? ['--disallowedTools', ...disallowed] : []),
      '--',
      message,
    ];
    return { cmd: ctx.settings.agents.claude.binary, args, cwd: ctx.workspace, env: ctx.env };
  }

  parseOutput(stdout: string, stderr: string): RunOutcome {
    const out = emptyOutcome();
    for (const ev of parseJsonLines(stdout)) {
      if (typeof ev.session_id === 'string') out.sessionId = ev.session_id;
      if (ev.type === 'assistant') {
        const text = blocks(ev).filter((b) => b.type === 'text' && b.text?.trim()).map((b) => b.text);
        if (text.length) out.finalText = text.join('\n');
      }
      // Claude Code says when a refused usage limit resets (rate_limit_event, status rejected).
      const info = ev.type === 'rate_limit_event' ? (ev.rate_limit_info as { status?: string; resetsAt?: number } | undefined) : undefined;
      if (info?.status === 'rejected' && typeof info.resetsAt === 'number') out.limitResetsAt = new Date(info.resetsAt * 1000).toISOString();
      if (ev.type !== 'result') continue;
      if (typeof ev.result === 'string' && ev.result.trim()) out.finalText = ev.result;
      for (const d of (ev.permission_denials ?? []) as Denial[]) {
        const input = d.tool_input ?? {};
        const command = typeof input.command === 'string' ? input.command : JSON.stringify(input);
        out.denied.push({ tool: d.tool_name ?? 'unknown', command });
      }
      if (ev.is_error === true) {
        const msg = typeof ev.result === 'string' && ev.result ? ev.result : `claude reported ${String(ev.subtype)}`;
        out.error = msg;
        if (looksRateLimited(msg) || ev.api_error_status === 429) out.rateLimited = true;
      }
    }
    if (!out.error && !out.sessionId && stderr.trim()) {
      out.error = stderr.trim().split('\n').slice(-5).join('\n');
      out.rateLimited = looksRateLimited(out.error);
    }
    out.suggestedBranch = extractBranch(out.finalText);
    return out;
  }

  describeActivity(stdoutTail: string): string | null {
    const events = parseJsonLines(stdoutTail);
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i] as Record<string, unknown>;
      if (ev.type === 'system' && ev.subtype === 'permission_denied') return 'a command was refused (needs approval)';
      if (ev.type !== 'assistant') continue;
      const tool = blocks(ev).findLast((b) => b.type === 'tool_use');
      if (tool) {
        const input = tool.input ?? {};
        const target = input.command ?? input.file_path ?? input.pattern ?? input.path ?? '';
        return `${tool.name ?? 'tool'}: ${String(target)}`.slice(0, 120);
      }
      return 'writing a reply';
    }
    return events.length ? 'thinking' : null;
  }
}

function blocks(ev: Record<string, unknown>): ContentBlock[] {
  const content = (ev.message as { content?: unknown } | undefined)?.content;
  return Array.isArray(content) ? (content as ContentBlock[]) : [];
}
