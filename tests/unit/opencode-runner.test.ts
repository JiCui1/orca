// Parses real `opencode run --format json` output captured from v2.2.1.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { defaultSettings } from '../../src/config/settings.ts';
import { ProjectConfigSchema } from '../../src/config/project-config.ts';
import type { Task } from '../../src/domain/types.ts';
import { bashRules, reviewRules } from '../../src/policy/command-policy.ts';
import { OpenCodeRunner } from '../../src/runners/opencode.ts';

const fixture = (name: string) => readFileSync(join(import.meta.dirname, '..', 'fixtures', name), 'utf8');
const runner = new OpenCodeRunner();

describe('OpenCodeRunner.parseOutput', () => {
  it('extracts refused commands and the session id', () => {
    const out = runner.parseOutput(fixture('opencode-denied.jsonl'), '');
    expect(out.denied).toEqual([{ tool: 'shell', command: 'touch made-by-opencode.txt' }]);
    expect(out.sessionId).toMatch(/^ses_/);
    expect(out.finalText).toBe('Command was not allowed.');
    expect(out.error).toBeNull();
  });

  it('reads a resumed session with edits and a final message', () => {
    const out = runner.parseOutput(fixture('opencode-resume.jsonl'), '');
    expect(out.denied).toEqual([]);
    expect(out.finalText).toContain('notes.txt');
  });

  it('detects provider errors and rate limits', () => {
    const line = JSON.stringify({ type: 'error', sessionID: 'ses_1', error: { message: 'Rate limit reached for requests', status: 429 } });
    const out = runner.parseOutput(line, '');
    expect(out.rateLimited).toBe(true);
    expect(out.error).toContain('Rate limit');
  });

  it('forgets a transient error OpenCode recovered from (it kept working afterwards)', () => {
    const lines = [
      { type: 'error', sessionID: 's', error: { type: 'provider.transport', message: 'WebSocket closed with code 1006' } },
      { type: 'step_start', sessionID: 's', part: {} },
      { type: 'tool_use', sessionID: 's', part: { tool: 'shell', state: { status: 'error', error: 'This non-interactive run cannot ask the user for permission, so the request was rejected.', input: { command: 'composer validate' } } } },
      { type: 'text', sessionID: 's', part: { text: 'Blocked by command approval.' } },
    ].map((l) => JSON.stringify(l)).join('\n');
    const out = runner.parseOutput(lines, '');
    expect(out.error).toBeNull();
    expect(out.denied).toEqual([{ tool: 'shell', command: 'composer validate' }]);
    // An error at the end is still an error.
    expect(runner.parseOutput(`${lines}\n${JSON.stringify({ type: 'error', sessionID: 's', error: { message: 'boom' } })}`, '').error).toBe('boom');
  });

  it('extracts the suggested branch', () => {
    const line = JSON.stringify({ type: 'text', sessionID: 's', part: { text: 'Did it.\nORCA_BRANCH: fix/login-validation' } });
    expect(runner.parseOutput(line, '').suggestedBranch).toBe('fix/login-validation');
  });

  it('describes current activity from the log tail', () => {
    expect(runner.describeActivity(fixture('opencode-resume.jsonl'))).toBe('writing a reply');
  });
});

describe('OpenCodeRunner command line', () => {
  it('passes the prompt as one argument and injects the policy via env', () => {
    const settings = defaultSettings();
    const project = ProjectConfigSchema.parse({ name: 'p', repository: '/r' });
    const task = { id: 4, title: 'Fix it; rm -rf /' } as Task;
    const ctx = { task, project, settings, workspace: '/w', rules: bashRules({ projectAllow: [], projectDeny: [], approvedRules: [] }), env: {}, attempt: 1 };
    const spec = runner.buildResume(ctx, 'ses_abc', 'hello "world" $(whoami)');
    expect(spec.cmd).toBe('opencode');
    expect(spec.cwd).toBe('/w');
    expect(spec.args.at(-1)).toBe('hello "world" $(whoami)');
    expect(spec.args).toContain('ses_abc');
    expect(spec.args[spec.args.indexOf('-m') + 1]).toBe('openai/gpt-5.6-terra#medium'); // default reasoning variant
    const high = runner.buildResume({ ...ctx, project: ProjectConfigSchema.parse({ name: 'p', repository: '/r', variant: 'high' }) }, 's', 'x').args;
    expect(high[high.indexOf('-m') + 1]).toBe('openai/gpt-5.6-terra#high');
    const own = runner.buildResume({ ...ctx, project: ProjectConfigSchema.parse({ name: 'p', repository: '/r', model: 'openai/gpt-5.6-sol#low' }) }, 's', 'x').args;
    expect(own[own.indexOf('-m') + 1]).toBe('openai/gpt-5.6-sol#low'); // a model with its own variant keeps it
    const cfg = JSON.parse(spec.env.OPENCODE_CONFIG_CONTENT ?? '{}') as { permission: { bash: Record<string, string> } };
    expect(cfg.permission.bash['*']).toBe('ask');
  });

  it('the reviewer uses its own model and effort when set, else the task model', () => {
    const settings = defaultSettings();
    const project = ProjectConfigSchema.parse({ name: 'p', repository: '/r', model: 'openai/gpt-5.6-terra', variant: 'high' });
    const ctx = { task: { id: 4, title: 't' } as Task, project, settings, workspace: '/w', rules: reviewRules(), env: {}, attempt: 1 };
    const m = (args: string[]) => args[args.indexOf('-m') + 1];
    expect(m(runner.buildReview(ctx, 'review').args)).toBe('openai/gpt-5.6-terra#high');
    settings.agents.opencode.review_model = 'openai/gpt-6-sol';
    settings.agents.opencode.review_variant = 'medium';
    expect(m(runner.buildReview(ctx, 'review').args)).toBe('openai/gpt-6-sol#medium');
    expect(m(runner.buildStart(ctx, 'work').args)).toBe('openai/gpt-5.6-terra#high'); // task runs unchanged
  });
});
