// Parses real `claude -p --output-format stream-json --verbose` output (2.1.317).

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ProjectConfigSchema } from '../../src/config/project-config.ts';
import { defaultSettings } from '../../src/config/settings.ts';
import type { Task } from '../../src/domain/types.ts';
import { bashRules } from '../../src/policy/command-policy.ts';
import { looksRateLimited } from '../../src/runners/agent-runner.ts';
import { ClaudeRunner, claudeToolRules } from '../../src/runners/claude.ts';

const fixture = (name: string) => readFileSync(join(import.meta.dirname, '..', 'fixtures', name), 'utf8');
const runner = new ClaudeRunner();
const rules = bashRules({ projectAllow: ['npm ci'], projectDeny: [], approvedRules: [] });

describe('ClaudeRunner.parseOutput', () => {
  it('extracts refused shell commands, session id and final text', () => {
    const out = runner.parseOutput(fixture('claude-denied.jsonl'), '');
    expect(out.sessionId).toBe('b9ef1c00-3670-4626-b71c-1134c5b02d38');
    expect(out.denied).toEqual([{ tool: 'Bash', command: 'touch made.txt' }]);
    expect(out.finalText).toContain('notes.txt');
    expect(out.error).toBeNull();
  });

  it('reports refused out-of-worktree writes as non-shell tools', () => {
    const out = runner.parseOutput(fixture('claude-resume.jsonl'), '');
    expect(out.sessionId).toBe('b9ef1c00-3670-4626-b71c-1134c5b02d38');
    expect(out.denied).toHaveLength(1);
    expect(out.denied[0]!.tool).toBe('Write');
  });

  it('detects usage limits in an error result', () => {
    const line = JSON.stringify({ type: 'result', subtype: 'success', is_error: true, session_id: 's', result: 'Claude AI usage limit reached|1793750400' });
    const out = runner.parseOutput(line, '');
    expect(out.rateLimited).toBe(true);
    expect(out.error).toContain('usage limit');
  });

  it('describes activity from the latest tool use', () => {
    expect(runner.describeActivity(fixture('claude-denied.jsonl'))).toBe('writing a reply');
    const tool = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Edit', input: { file_path: 'app/User.php' } }] } });
    expect(runner.describeActivity(tool)).toBe('Edit: app/User.php');
  });
});

describe('ClaudeRunner command line', () => {
  const ctx = {
    task: { id: 2, title: 't' } as Task,
    project: ProjectConfigSchema.parse({ name: 'p', repository: '/r' }),
    settings: defaultSettings(),
    workspace: '/w',
    rules,
    env: {},
    attempt: 1,
  };

  it('isolates user settings and refuses prompts headlessly', () => {
    const spec = runner.buildStart(ctx, 'do it');
    const a = spec.args;
    expect(a.slice(a.indexOf('--setting-sources'), a.indexOf('--setting-sources') + 2)).toEqual(['--setting-sources', '']);
    expect(a).toContain('--strict-mcp-config');
    expect(a.slice(a.indexOf('--permission-prompts'), a.indexOf('--permission-prompts') + 2)).toEqual(['--permission-prompts', 'none']);
    // Claude Code's auto mode by default (as in the CLI); orca's deny rules still go in --disallowedTools.
    expect(a.slice(a.indexOf('--permission-mode'), a.indexOf('--permission-mode') + 2)).toEqual(['--permission-mode', 'auto']);
    const rulesOnly = defaultSettings();
    rulesOnly.agents.claude.permission_mode = 'rules';
    const r2 = new ClaudeRunner().buildStart({ ...ctx, settings: rulesOnly }, 'go').args;
    expect(r2[r2.indexOf('--permission-mode') + 1]).toBe('acceptEdits');
    expect(a).not.toContain('--dangerously-skip-permissions');
    expect(a[a.indexOf('--session-id') + 1]).toMatch(/^[0-9a-f-]{36}$/);
    expect(a[a.indexOf('--model') + 1]).toBe('claude-opus-5-5'); // the default
    expect(a[a.indexOf('--effort') + 1]).toBe('medium');
    expect(a.at(-2)).toBe('--');
    expect(a.at(-1)).toBe('do it');
  });

  it('resumes by session id', () => {
    const a = runner.buildResume(ctx, 'abc', 'more').args;
    expect(a[a.indexOf('-r') + 1]).toBe('abc');
    expect(a).not.toContain('--session-id');
  });

  it('maps orca rules to Claude tool rules', () => {
    const r = claudeToolRules(rules);
    expect(r.allowed).toContain('Bash(npm ci)');
    expect(r.allowed).toContain('Bash(git status)');
    expect(r.allowed).not.toContain('Edit'); // edits come from acceptEdits, limited to the worktree
    expect(r.disallowed).toContain('Bash(git push*)');
  });
});

describe('rate limit detection', () => {
  it.each([
    'Claude AI usage limit reached|1793750400',
    '5-hour limit reached ∙ resets 3pm',
    "You've hit your usage limit. Upgrade to Pro",
    'usage_limit_reached',
    'Rate limit reached for requests',
    'insufficient_quota',
    'API Error: 529 overloaded',
  ])('recognizes %s', (msg) => expect(looksRateLimited(msg)).toBe(true));

  it('does not flag ordinary errors', () => {
    expect(looksRateLimited('TypeError: cannot read properties of undefined')).toBe(false);
  });
});

describe('claude review run', () => {
  it('is read-only: dontAsk mode, no edit tools, only read-only commands', async () => {
    const { ClaudeRunner } = await import('../../src/runners/claude.ts');
    const { reviewRules } = await import('../../src/policy/command-policy.ts');
    const { defaultSettings } = await import('../../src/config/settings.ts');
    const { ProjectConfigSchema } = await import('../../src/config/project-config.ts');
    const project = ProjectConfigSchema.parse({ name: 'p', repository: '/tmp/p' });
    const task = { id: 1, title: 't' } as never;
    const spec = new ClaudeRunner().buildReview({ task, project, settings: defaultSettings(), workspace: '/tmp/x', rules: reviewRules(), env: {}, attempt: 1 }, 'review it');
    const args = spec.args.join(' ');
    expect(args).toContain('--permission-mode dontAsk');
    expect(args).not.toContain('acceptEdits');
    expect(spec.args.slice(spec.args.indexOf('--disallowedTools'))).toEqual(expect.arrayContaining(['Edit', 'Write', 'NotebookEdit']));
    expect(args).toContain('Bash(git diff *)');
    expect(args).not.toContain('Bash(git fetch');
    expect(spec.args.at(-1)).toBe('review it');
  });
  it('reads when a refused usage limit resets', () => {
    const lines = [
      { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1795909800, rateLimitType: 'five_hour' } },
      { type: 'result', is_error: true, api_error_status: 429, result: "You've hit your 5-hour limit · resets 6:50pm (America/Toronto)", session_id: 's' },
    ].map((l) => JSON.stringify(l)).join('\n');
    const out = new ClaudeRunner().parseOutput(lines, '');
    expect(out.rateLimited).toBe(true);
    expect(out.limitResetsAt).toBe(new Date(1795909800 * 1000).toISOString());
  });
});
