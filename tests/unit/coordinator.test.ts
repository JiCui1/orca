import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Command } from 'commander';
import { describe, expect, it } from 'vitest';
import { buildProgram } from '../../src/cli/main.ts';
import { HUMAN_ONLY, requireHuman } from '../../src/cli/human-only.ts';
import { orcaPaths } from '../../src/config/paths.ts';
import { ProjectConfigSchema } from '../../src/config/project-config.ts';
import { defaultSettings } from '../../src/config/settings.ts';
import { buildCoordinator, READ_TOOLS, WRITE_TOOLS } from '../../src/coordinator/launch.ts';
import { tempDir } from '../helpers.ts';

const project = ProjectConfigSchema.parse({ name: 'app', repository: '/repos/app' });
const after = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

function listFrom(args: string[], flag: string): string[] {
  const start = args.indexOf(flag) + 1;
  const end = args.findIndex((a, i) => i >= start && a.startsWith('--'));
  return args.slice(start, end === -1 ? undefined : end);
}

describe('chat folders', () => {
  it('one folder per project root, projects outside roots on their own', async () => {
    const { chatDirs } = await import('../../src/coordinator/launch.ts');
    const at = (repository: string) => ({ ...project, repository });
    expect(chatDirs([at('/w/a'), at('/w/b'), at('/s/c'), at('/other/d')], ['/w/', '/s', '/unused'])).toEqual(['/w', '/s', '/other/d']);
  });
});

describe('coordinator launch', () => {
  const paths = orcaPaths(tempDir());

  it('claude: orca MCP only, no user settings, read-only on repos, human-only commands denied', () => {
    const spec = buildCoordinator(paths, defaultSettings(), [project], { agent: 'claude' });
    const mcp = JSON.parse(after(spec.args, '--mcp-config')!) as { mcpServers: { orca: { command: string; args: string[]; env: Record<string, string> } } };
    expect(existsSync(mcp.mcpServers.orca.args[0]!)).toBe(true);
    expect(mcp.mcpServers.orca.args[1]).toBe('mcp');
    expect(mcp.mcpServers.orca.env.ORCA_HOME).toBe(paths.home);
    expect(spec.args).toContain('--strict-mcp-config');
    expect(after(spec.args, '--setting-sources')).toBe('');
    expect(after(spec.args, '--add-dir')).toBe('/repos/app');
    expect(after(spec.args, '--append-system-prompt')).toContain('/repos/app');

    const allowed = listFrom(spec.args, '--allowedTools');
    const denied = listFrom(spec.args, '--disallowedTools');
    for (const t of READ_TOOLS) expect(allowed).toContain(`mcp__orca__${t}`);
    // Queuing work is agreed in the chat first; pre-allowed so auto mode's check can't silently block it.
    for (const t of WRITE_TOOLS) expect(allowed).toContain(`mcp__orca__${t}`);
    expect(WRITE_TOOLS.every((t) => /^orca_(create|cancel|retry|finish|mark_checked)/.test(t))).toBe(true); // never approve/verify/push by hand (finish: personal projects only; mark_checked: bookkeeping)
    expect(denied).toEqual(expect.arrayContaining(['Edit', 'Write', 'Bash(orca *)', 'Bash(git commit*)', 'Bash(git push*)']));

    expect(spec.cwd).toBe(join(paths.home, 'coordinator'));
    expect(spec.env.ORCA_COORDINATOR).toBe('1');
    expect(spec.env.ORCA).toBeUndefined();
  });

  it('chat finishes personal-project tasks when asked, without asking for a separate review OK', async () => {
    const { coordinatorPrompt } = await import('../../src/coordinator/prompt.ts');
    const p = coordinatorPrompt([project], new Map(), { direct: new Set(['app']) });
    expect(p).toContain('when the human asks you to finish it (or says it\'s good), you do it with orca_finish_task');
    expect(p).toContain('that request is their OK');
    expect(p).not.toContain('they run orca finish');
    expect(p).toContain('wording, copy, translation or styling changes only get no test that just asserts strings');
  });

  it('brain (settings coordinator.brain_mcp): its read tools only, and the prompt says how to use it', () => {
    const settings = defaultSettings();
    expect(listFrom(buildCoordinator(paths, settings, [project], { agent: 'claude' }).args, '--allowedTools').some((t) => t.startsWith('mcp__brain__'))).toBe(false);
    settings.coordinator.brain_mcp = { command: 'uv', args: ['--directory', '~/brain', 'run', 'brain-mcp'] };
    const spec = buildCoordinator(paths, settings, [project], { agent: 'claude' });
    const mcp = JSON.parse(after(spec.args, '--mcp-config')!) as { mcpServers: Record<string, { command: string; args: string[] }> };
    expect(mcp.mcpServers.brain).toMatchObject({ command: 'uv', args: ['--directory', join(process.env.HOME!, 'brain'), 'run', 'brain-mcp'] });
    expect(listFrom(spec.args, '--allowedTools').filter((t) => t.startsWith('mcp__brain__'))).toEqual(['mcp__brain__search', 'mcp__brain__get', 'mcp__brain__related', 'mcp__brain__recent', 'mcp__brain__projects']);
    expect(after(spec.args, '--append-system-prompt')).toContain('9. Brain');
    const oc = buildCoordinator(paths, settings, [project], { agent: 'opencode' });
    expect(JSON.parse(oc.env.OPENCODE_CONFIG_CONTENT!).mcp.brain.command[0]).toBe('uv');
  });

  it('helpers: slow work goes to read-only background agents, so the chat stays free (claude only)', () => {
    const settings = defaultSettings();
    settings.coordinator.brain_mcp = { command: 'uv', args: [] };
    const spec = buildCoordinator(paths, settings, [project], { agent: 'claude' });
    const agents = JSON.parse(after(spec.args, '--agents')!) as Record<string, { tools: string[]; disallowedTools: string[]; background: boolean; prompt: string }>;
    expect(Object.keys(agents)).toEqual(['orca-researcher', 'orca-planner']);
    for (const a of Object.values(agents)) {
      expect(a.background).toBe(true);
      expect(a.tools).toEqual(expect.arrayContaining(['Read', 'Grep', 'mcp__orca__orca_check_plan', 'mcp__brain__search']));
      expect(a.tools.some((t) => /Edit|Write|Bash|create|cancel|retry|finish/.test(t))).toBe(false);
      expect(a.disallowedTools).toEqual(expect.arrayContaining(['Edit', 'Write', 'Bash', 'Agent', 'mcp__orca__orca_create_plan', 'mcp__orca__orca_finish_task']));
    }
    expect(agents['orca-planner']!.prompt).toContain('never create anything');
    expect(agents['orca-planner']!.prompt).toContain('Good tasks:'); // the same rules the chat plans by
    expect(agents['orca-planner']!.prompt).toContain('- app: /repos/app'); // and the same project list
    const prompt = after(spec.args, '--append-system-prompt')!;
    expect(prompt).toContain('Stay responsive');
    expect(prompt).toContain('Never write a check that the tests, lint or vet pass');
    expect(prompt).toContain('asks you to retry, call the tool again right away');
    expect(prompt).toContain('restart with `orca chat -c`');
    expect(prompt).toContain('never create, cancel or finish anything on a helper');
    settings.coordinator.brain_mcp = null;
    const noBrain = JSON.parse(after(buildCoordinator(paths, settings, [project], { agent: 'claude' }).args, '--agents')!) as Record<string, { tools: string[] }>;
    expect(noBrain['orca-researcher']!.tools.some((t) => t.startsWith('mcp__brain__'))).toBe(false);
    const oc = buildCoordinator(paths, settings, [project], { agent: 'opencode' });
    expect(JSON.parse(oc.env.OPENCODE_CONFIG_CONTENT!).agent['orca-coordinator'].prompt).not.toContain('Stay responsive');
  });

  it('reopens an earlier chat: a picker or an id, always with orca attached', () => {
    const build = (agent: 'claude' | 'opencode', session?: string | true, resume?: boolean) => buildCoordinator(paths, defaultSettings(), [project], { agent, session, resume }).args;
    const pick = build('claude', true);
    expect(pick).toContain('--resume');
    expect(pick).toContain('--mcp-config');
    expect(after(build('claude', '5ac38415-6c97-431c-8326-eff93bc60ff1'), '--resume')).toBe('5ac38415-6c97-431c-8326-eff93bc60ff1');
    expect(build('claude', undefined, true)).toContain('--continue');
    expect(build('claude')).not.toContain('--resume');
    expect(after(build('opencode', 'ses_abc123'), '--session')).toBe('ses_abc123');
    expect(() => build('opencode', true)).toThrow(/pass the id/);
    expect(() => build('claude', '--dangerously-skip-permissions')).toThrow(/not a session id/);
  });

  it('opencode: standalone with an injected coordinator agent that cannot edit', () => {
    const spec = buildCoordinator(paths, defaultSettings(), [project], { agent: 'opencode', resume: true });
    expect(spec.args).toEqual(['--standalone', '--continue']);
    const cfg = JSON.parse(spec.env.OPENCODE_CONFIG_CONTENT!) as {
      default_agent: string;
      agent: Record<string, { permission: { edit: string; bash: Record<string, string> }; prompt: string }>;
      mcp: { orca: { command: string[] } };
    };
    const agent = cfg.agent[cfg.default_agent]!;
    expect(agent.permission.edit).toBe('deny');
    expect(agent.permission.bash['orca *']).toBe('deny');
    expect(agent.permission.bash['*']).toBe('ask');
    expect(agent.prompt).toContain('orca_create_plan');
    expect(cfg.mcp.orca.command.slice(-1)).toEqual(['mcp']);
  });
});

describe('human-only commands', () => {
  it('refuse inside agents and the coordinator', () => {
    expect(() => requireHuman('commit', { ORCA: '1' })).toThrow(/human decision/);
    expect(() => requireHuman('commit', { ORCA_COORDINATOR: '1' })).toThrow(/human decision/);
    expect(() => requireHuman('project add', { ORCA_COORDINATOR: '1' })).toThrow(/ask the chat to add, set up or remove the project/);
    expect(() => requireHuman('commit', {})).not.toThrow();
  });

  it('every listed command exists and is guarded through the CLI', async () => {
    const program = buildProgram();
    const find = (path: string) => path.split(' ').reduce<Command | undefined>((cmd, name) => cmd?.commands.find((c) => c.name() === name), program);
    for (const path of HUMAN_ONLY) expect(find(path), path).toBeDefined();

    process.env.ORCA_COORDINATOR = '1';
    try {
      program.exitOverride();
      await expect(program.parseAsync(['node', 'orca', 'commit', 'T1', '-m', 'x'])).rejects.toThrow(/human decision/);
      await expect(program.parseAsync(['node', 'orca', 'agents', 'resume', 'claude'])).rejects.toThrow(/human decision/);
    } finally {
      delete process.env.ORCA_COORDINATOR;
    }
  });
});
