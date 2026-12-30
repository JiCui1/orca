// `orca project ...`: register projects and confirm their test setup.

import type { Command } from 'commander';
import { splitLaravelTests } from '../../actions/laravel-commands.ts';
import { createProject } from '../../actions/project-create.ts';
import { removeProject } from '../../actions/project-remove.ts';
import { scanProjects } from '../../actions/project-scan.ts';
import { addProject, confirmTests, loadProject, setProjectAliases, testSetupReport } from '../../actions/projects.ts';
import { commandToString } from '../../config/project-config.ts';
import { listProjects } from '../../db/projects.ts';
import { createContext } from '../../scheduler/context.ts';
import type { TestDbReport } from '../../verification/test-db.ts';
import { c, confirm, printJson, table } from '../output.ts';

const collect = (value: string, prev: string[]) => [...prev, value];

export function registerProjectCommands(program: Command): void {
  const project = program.command('project').description('manage projects');

  project
    .command('add <path>')
    .description('register a git repository')
    .option('--name <name>', 'project name (default: folder name)')
    .option('--base <branch>', 'base branch (default: main/master/develop)')
    .option('--verify <command>', 'verification command (repeatable)', collect, [])
    .option('--agent <agent>', 'default agent: claude | opencode', 'claude')
    .option('--mode <mode>', 'verification mode: auto | manual (default: auto: tests run on their own, on a test database orca makes sure of)')
    .option('--alias <alias>', 'another name for the project, e.g. nw (repeatable)', collect, [])
    .action((path: string, o: { name?: string; base?: string; verify: string[]; agent: 'opencode' | 'claude'; mode?: 'auto' | 'manual'; alias: string[] }) => {
      const ctx = createContext();
      if (o.mode && !['auto', 'manual'].includes(o.mode)) throw new Error('--mode must be auto or manual');
      const { row, cfg, report } = addProject(ctx, path, { name: o.name, base: o.base, verify: o.verify, agent: o.agent, mode: o.mode, aliases: o.alias });
      console.log(`${c.green('added')} ${cfg.name} -> ${cfg.repository} (base ${cfg.base_branch})`);
      console.log(`config: ${row.configPath}`);
      printTestReport(report);
      if (cfg.verification.mode === 'manual') {
        console.log(c.yellow('\nverification.mode: manual: tests run only when you say so per task'));
        console.log(c.yellow('(orca verify T<id>, or orca skip-verify T<id>). Set mode: auto once tests are safe to run unattended, then confirm-tests.'));
        console.log(`\nNext: review the config at ${row.configPath}`);
      } else {
        console.log(`\nNext: review the config, then run ${c.bold(`orca project confirm-tests ${cfg.name}`)}`);
      }
    });

  project
    .command('create <folder>')
    .description('set up a new project: <root>/<folder>, clone the remote if it has branches, else git init + remote + empty initial commit (never pushes)')
    .requiredOption('--in <root>', 'one of projects.roots in ~/.orca/settings.yaml, by folder name (e.g. work)')
    .option('--remote <url>', 'git remote URL (https://, ssh:// or git@host:owner/repo.git)')
    .option('--name <name>', 'project name (default: folder name)')
    .option('--agent <agent>', 'default agent: opencode | claude')
    .option('--alias <alias>', 'another name for the project (repeatable)', collect, [])
    .action((folder: string, o: { in: string; remote?: string; name?: string; agent?: 'opencode' | 'claude'; alias: string[] }) => {
      const r = createProject(createContext(), { in: o.in, folder, remote: o.remote, name: o.name, agent: o.agent, aliases: o.alias });
      console.log(`${c.green(r.how)} ${r.path}`);
      console.log(`${c.green('added')} ${r.cfg.name} (base ${r.cfg.base_branch}, tests manual${r.verify.length ? `: ${r.verify.join(' && ')}` : ''})`);
      for (const n of r.next) console.log(`next: ${n}`);
    });

  project
    .command('scan <dirs...>')
    .description('register every git repository directly inside these folders (verify commands suggested per stack)')
    .option('--dry-run', 'only show what would be added')
    .action((dirs: string[], o: { dryRun?: boolean }) => {
      const res = scanProjects(createContext(), dirs, o);
      if (res.added.length) {
        console.log(table(['NAME', 'BASE', 'TESTS', 'VERIFY', 'REPOSITORY'], res.added.map((a) => [a.name, a.base, a.mode, a.verify.join(' && ') || c.dim('(none)'), a.repository])));
      }
      for (const s of res.skipped.filter((x) => x.reason !== 'not a git repository')) console.log(c.yellow(`skipped ${s.path}: ${s.reason}`));
      const notRepos = res.skipped.filter((x) => x.reason === 'not a git repository').length;
      console.log(`${o.dryRun ? 'would add' : 'added'} ${res.added.length}${notRepos ? `, ${notRepos} folders are not git repos` : ''}`);
      if (!o.dryRun && res.added.length) {
        console.log(c.dim('Nothing runs until you allow it: orca project confirm-tests <name> (auto) or orca verify T<id> (manual).'));
        console.log(c.dim('Add short names with: orca project alias <name> <alias>...'));
      }
    });

  project
    .command('split-tests [names...]')
    .description('Laravel projects: run the PHP suite only for backend changes and add the frontend build (npm run build) for frontend changes')
    .option('--all', 'every Laravel project')
    .option('--dry-run', 'show the change only')
    .action((names: string[], o: { all?: boolean; dryRun?: boolean }) => {
      const ctx = createContext();
      const list = o.all ? listProjects(ctx.db).map((p) => p.name) : names;
      if (!list.length) throw new Error('name projects, or --all');
      for (const n of list) {
        const r = splitLaravelTests(ctx, n, { dryRun: o.dryRun });
        if (!r.changed) continue;
        console.log(`${c.bold(n)}${o.dryRun ? c.dim(' (dry run)') : ''}\n  before: ${r.before.join('\n          ')}\n  after:  ${r.after.join('\n          ')}`);
      }
    });

  project
    .command('alias <name> [aliases...]')
    .description('set other names for a project (replaces existing ones; none = clear), e.g. orca project alias northwind nw')
    .option('-d, --description <text>', 'one line about the project, shown to the coordinator')
    .action((name: string, aliases: string[], o: { description?: string }) => {
      const cfg = setProjectAliases(createContext(), name, aliases, o.description);
      console.log(`${cfg.name}: ${cfg.aliases.length ? cfg.aliases.join(', ') : c.dim('(no aliases)')}${cfg.description ? c.dim(`  ${cfg.description}`) : ''}`);
    });

  project
    .command('list')
    .option('--json', 'machine-readable output')
    .action((o: { json?: boolean }) => {
      const ctx = createContext();
      const rows = listProjects(ctx.db).map((p) => {
        const { cfg } = loadProject(ctx, p.name);
        return { name: p.name, aliases: cfg.aliases, repository: cfg.repository, base: cfg.base_branch, agent: cfg.default_agent, verifyMode: cfg.verification.mode, testsConfirmed: Boolean(p.verifyConfirmedFingerprint) };
      });
      if (o.json) return printJson(rows);
      const tests = (r: (typeof rows)[number]) => (r.verifyMode === 'manual' ? c.yellow('manual') : r.testsConfirmed ? c.green('auto, confirmed') : c.yellow('auto, unconfirmed'));
      console.log(table(['NAME', 'ALIASES', 'BASE', 'AGENT', 'TESTS', 'REPOSITORY'], rows.map((r) => [r.name, r.aliases.join(','), r.base, r.agent, tests(r), r.repository])));
    });

  project
    .command('show <name>')
    .option('--json', 'machine-readable output')
    .action((name: string, o: { json?: boolean }) => {
      const ctx = createContext();
      const { row, cfg } = loadProject(ctx, name);
      if (o.json) return printJson({ ...cfg, configPath: row.configPath, testsConfirmedAt: row.verifyConfirmedAt });
      console.log(`${c.bold(cfg.name)}  ${cfg.repository}`);
      console.log(`config     ${row.configPath}`);
      if (cfg.aliases.length) console.log(`aliases    ${cfg.aliases.join(', ')}`);
      if (cfg.description) console.log(`about      ${cfg.description}`);
      console.log(`base       ${cfg.base_branch} (remote ${cfg.remote})`);
      console.log(`agent      ${cfg.default_agent}${cfg.model ? ` (${cfg.model})` : ''}`);
      console.log(`verify     ${cfg.verification.commands.map(commandToString).join(' && ') || c.yellow('(none)')}`);
      const confirmed = row.verifyConfirmedAt ? c.green(`confirmed ${row.verifyConfirmedAt}${row.verifyConfirmedBy === 'orca' ? ' by orca (its rules; re-checked in each worktree)' : ''}`) : c.yellow('not confirmed');
      console.log(`tests      ${cfg.verification.mode === 'manual' ? c.yellow('manual (orca verify T<id> per task)') : `auto, ${confirmed}`}${cfg.verification.exclusive ? '' : ', parallel'}`);
    });

  project
    .command('remove <name>')
    .description("stop orca knowing a project (its repository is never touched); refused while it has unfinished tasks. With task history it's archived and comes back if you add it again")
    .option('--yes', 'without the interactive prompt')
    .action(async (name: string, o: { yes?: boolean }) => {
      const ctx = createContext();
      const { row, cfg } = loadProject(ctx, name);
      if (!o.yes && !(await confirm(`Remove ${row.name} (${cfg.repository}) from orca? The repository itself isn't touched.`))) {
        console.log('not removed');
        return;
      }
      const r = removeProject(ctx, row.name);
      console.log(
        r.how === 'deleted'
          ? `${c.green('removed')} ${r.removed}: it had no tasks, so its config is deleted.`
          : `${c.green('removed')} ${r.removed}: archived with its ${r.tasks} finished task(s); config moved to ${r.config}. Adding it again brings that history back.`,
      );
      console.log(c.dim(`${r.repository} is untouched. A running orca chat forgets it after a restart (orca chat -c).`));
    });

  project
    .command('confirm-tests <name>')
    .description('review what the tests will touch, then allow orca to run them')
    .option('--yes', 'confirm without the interactive prompt')
    .action(async (name: string, o: { yes?: boolean }) => {
      const ctx = createContext();
      const { cfg, report } = testSetupReport(ctx, name);
      console.log(c.bold(`Verification for ${cfg.name}`));
      const cmds = cfg.verification.commands.map(commandToString);
      console.log(`commands   ${cmds.length ? cmds.join('\n           ') : c.yellow('(none: tasks become REVIEW_READY without checks)')}`);
      const env = Object.entries(cfg.verification.env).map(([k, v]) => `${k}=${v}`);
      if (env.length) console.log(`env        ${env.join(' ')}`);
      printTestReport(report);
      if (!o.yes && !(await confirm('\nAllow orca to run these commands in task worktrees?'))) {
        console.log('not confirmed');
        return;
      }
      const fp = confirmTests(ctx, name);
      console.log(`${c.green('confirmed')} (fingerprint ${fp}). Editing the verification config or watched files will require confirming again.`);
    });
}

export function printTestReport(r: TestDbReport): void {
  if (r.testDatabase || r.devDatabase) {
    console.log(`test DB    ${r.testDatabase ?? c.yellow('unknown')}${r.testConnection ? ` (${r.testConnection})` : ''}${r.source ? c.dim(` from ${r.source}`) : ''}`);
    console.log(`dev DB     ${r.devDatabase ?? '-'}`);
  }
  if (r.watchFiles.length) console.log(`watching   ${r.watchFiles.join(', ')}`);
  for (const w of r.warnings) console.log(c.red(`warning    ${w}`));
}
