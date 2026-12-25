// OpenCode adapter (`opencode run --format json`).
//
// Verified against opencode v2.2.1 (see docs/harness-notes.md):
// - The permission policy is injected via OPENCODE_CONFIG_CONTENT, so the
//   user's global OpenCode config is never modified.
// - In a headless run, an "ask" permission is auto-rejected and shows up as
//   a tool_use event with state.status "error" and an error message saying
//   it "cannot ask the user for permission". That is how orca learns which
//   commands need approval.
// - `-s <sessionID>` resumes the same conversation.
// - `--standalone` uses a private server instead of the background service,
//   so each run is one self-contained process group orca can supervise.

import { spawnSync } from 'node:child_process';
import type { Settings } from '../config/settings.ts';
import { openCodePermission } from '../policy/command-policy.ts';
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

const PERMISSION_REJECTED = 'cannot ask the user for permission';

interface ToolPart {
  tool?: string;
  text?: string;
  state?: { status?: string; error?: string; input?: Record<string, unknown> };
}

export class OpenCodeRunner implements AgentRunner {
  readonly type = 'opencode' as const;

  unavailableReason(settings: Settings): string | null {
    const r = spawnSync(settings.agents.opencode.binary, ['--version'], { encoding: 'utf8' });
    return r.status === 0 ? null : `opencode binary "${settings.agents.opencode.binary}" not runnable`;
  }

  buildStart(ctx: RunnerContext, prompt: string): SpawnSpec {
    return this.spec(ctx, [], prompt);
  }

  buildResume(ctx: RunnerContext, sessionId: string, message: string): SpawnSpec {
    return this.spec(ctx, ['-s', sessionId], message);
  }

  buildReview(ctx: RunnerContext, prompt: string): SpawnSpec {
    const o = ctx.settings.agents.opencode;
    // The reviewer's own model (settings review_model / review_variant) wins over the project's task model.
    const spec = this.spec(ctx, [], prompt, o.review_model ? { model: o.review_model, variant: o.review_variant || o.variant } : o.review_variant ? { variant: o.review_variant } : {});
    const bash: Record<string, string> = { '*': 'deny' };
    for (const p of ctx.rules.allow) bash[p] = 'allow';
    for (const p of ctx.rules.deny) bash[p] = 'deny';
    const permission = { edit: 'deny', read: 'allow', glob: 'allow', grep: 'allow', list: 'allow', external_directory: 'deny', webfetch: 'deny', bash };
    const title = `orca review T${ctx.task.id}: ${ctx.task.title}`.slice(0, 80);
    const args = spec.args.map((a, i) => (spec.args[i - 1] === '--title' ? title : a));
    // brain's read lookups only: its other tools are switched off by name (OpenCode can't re-enable one under "brain_*": false).
    const brain = ctx.brain ? { mcp: { brain: { type: 'local', command: [ctx.brain.command, ...ctx.brain.args], enabled: true } }, tools: Object.fromEntries(ctx.brain.off.map((t) => [`brain_${t}`, false])) } : {};
    return { ...spec, args, env: { ...spec.env, OPENCODE_CONFIG_CONTENT: JSON.stringify({ permission, ...brain }) } };
  }

  private spec(ctx: RunnerContext, extra: string[], message: string, pick: { model?: string; variant?: string } = {}): SpawnSpec {
    const base = pick.model ?? ctx.project.model ?? ctx.settings.agents.opencode.model;
    const variant = pick.variant ?? ctx.project.variant ?? ctx.settings.agents.opencode.variant;
    // A model that names its own variant (provider/model#high) keeps it.
    const model = variant && !base.includes('#') ? `${base}#${variant}` : base;
    const args = [
      'run',
      '--format', 'json',
      '--standalone',
      '-m', model,
      '--title', `orca T${ctx.task.id}: ${ctx.task.title}`.slice(0, 80),
      ...extra,
      '--',
      message,
    ];
    const config = { permission: openCodePermission(ctx.rules) };
    return {
      cmd: ctx.settings.agents.opencode.binary,
      args,
      cwd: ctx.workspace,
      env: { ...ctx.env, OPENCODE_CONFIG_CONTENT: JSON.stringify(config) },
    };
  }

  parseOutput(stdout: string, stderr: string): RunOutcome {
    const out = emptyOutcome();
    for (const ev of parseJsonLines(stdout)) {
      if (typeof ev.sessionID === 'string') out.sessionId = ev.sessionID;
      const part = (ev.part ?? {}) as ToolPart;
      // OpenCode retries transient provider errors (e.g. "WebSocket closed
      // with code 1006"). Work after an error means it recovered.
      if (out.error && ev.type !== 'error' && (ev.type === 'step_start' || ev.type === 'text' || ev.type === 'tool_use')) {
        out.error = null;
        out.rateLimited = false;
      }
      if (ev.type === 'tool_use' && part.state?.status === 'error' && part.state.error?.includes(PERMISSION_REJECTED)) {
        const input = part.state.input ?? {};
        const command = typeof input.command === 'string' ? input.command : JSON.stringify(input);
        out.denied.push({ tool: part.tool ?? 'unknown', command });
      } else if (ev.type === 'text' && typeof part.text === 'string' && part.text.trim()) {
        out.finalText = part.text;
      } else if (ev.type === 'error') {
        const err = ev.error as { message?: string; status?: number; type?: string } | undefined;
        const msg = err?.message ?? JSON.stringify(ev.error);
        out.error = msg;
        if (err?.status === 429 || looksRateLimited(msg)) out.rateLimited = true;
      }
    }
    if (!out.error && !out.sessionId && stderr.trim()) out.error = stderr.trim().split('\n').slice(-5).join('\n');
    out.suggestedBranch = extractBranch(out.finalText);
    return out;
  }

  describeActivity(stdoutTail: string): string | null {
    const events = parseJsonLines(stdoutTail);
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i] as Record<string, unknown>;
      const part = (ev.part ?? {}) as ToolPart;
      if (ev.type === 'tool_use') {
        const input = part.state?.input ?? {};
        const target = input.command ?? input.filePath ?? input.path ?? input.pattern ?? '';
        return `${part.tool ?? 'tool'}: ${String(target)}`.slice(0, 120);
      }
      if (ev.type === 'text') return 'writing a reply';
      if (ev.type === 'step_start') return 'thinking';
    }
    return null;
  }
}
