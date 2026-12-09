// `orca logs`, `orca events`, `orca diff`, `orca open`.

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import type { Command } from 'commander';
import { listEvents } from '../../db/events.ts';
import { listRuns } from '../../db/runs.ts';
import { getTask } from '../../db/tasks.ts';
import { listVerifications } from '../../db/verifications.ts';
import { parseTaskId } from '../../domain/types.ts';
import { parseJsonLines } from '../../runners/agent-runner.ts';
import { createContext } from '../../scheduler/context.ts';
import { readTail } from '../../scheduler/monitor.ts';
import { openWindow } from '../../panel/panes.ts';
import { workingTreeHash } from '../../workspace/git.ts';
import { c, printJson } from '../output.ts';

export function registerInspectCommands(program: Command): void {
  program
    .command('logs <id>')
    .description('agent output for a task (latest run by default)')
    .option('--run <n>', 'attempt number')
    .option('--verify', 'show verification output instead')
    .option('--raw', 'print raw JSONL instead of a readable view')
    .option('-f, --follow', 'keep printing new output')
    .action(async (id: string, o: { run?: string; verify?: boolean; raw?: boolean; follow?: boolean }) => {
      const ctx = createContext();
      const taskId = parseTaskId(id);
      if (o.verify) {
        const v = listVerifications(ctx.db, taskId).at(-1);
        if (!v) return console.log(c.dim('no verification yet'));
        console.log(c.dim(`# ${v.command} -> ${v.status} (${v.logPath})`));
        return void process.stdout.write(existsSync(v.logPath) ? readFileSync(v.logPath, 'utf8') : '');
      }
      const runs = listRuns(ctx.db, taskId);
      const run = o.run ? runs.find((r) => r.attempt === Number(o.run)) : runs.at(-1);
      if (!run) return console.log(c.dim('no runs yet'));
      console.log(c.dim(`# run ${run.attempt} (${run.agentType}, ${run.status}) ${run.logPath}`));
      let printed = 0;
      for (;;) {
        const text = existsSync(run.logPath) ? readFileSync(run.logPath, 'utf8') : '';
        const chunk = text.slice(printed);
        printed = text.length;
        if (chunk) process.stdout.write(o.raw ? chunk : readable(chunk));
        if (!o.follow) break;
        await new Promise((r) => setTimeout(r, 1000));
      }
      const stderr = existsSync(run.stderrPath) ? readTail(run.stderrPath, 4000).trim() : '';
      if (stderr && !o.follow) console.log(c.dim(`\n# stderr (tail)\n${stderr}`));
    });

  program
    .command('events <id>')
    .description('timeline of everything that happened to a task')
    .option('--json', 'machine-readable output')
    .action((id: string, o: { json?: boolean }) => {
      const events = listEvents(createContext().db, parseTaskId(id));
      if (o.json) return printJson(events);
      for (const e of events) {
        const p = Object.keys(e.payload).length ? ` ${JSON.stringify(e.payload)}` : '';
        console.log(`${c.dim(e.createdAt)}  ${e.type}${p}`);
      }
    });

  program
    .command('diff <id>')
    .description('changes in the task worktree vs. its base commit')
    .option('--stat', 'summary only')
    .action((id: string, o: { stat?: boolean }) => {
      const task = getTask(createContext().db, parseTaskId(id));
      if (!task.workspacePath || !task.baseCommit) throw new Error(`${id} has no workspace yet`);
      // Compare against a snapshot tree so untracked files show up, without touching the index.
      const tree = workingTreeHash(task.workspacePath);
      const args = ['diff', ...(o.stat ? ['--stat'] : []), task.baseCommit, tree];
      spawnSync('git', args, { cwd: task.workspacePath, stdio: 'inherit' });
    });

  program
    .command('open <id>')
    .description('open the task worktree in Neovim (new tmux window / Rex tab when inside one)')
    .option('--print', 'only print the path')
    .action((id: string, o: { print?: boolean }) => {
      const task = getTask(createContext().db, parseTaskId(id));
      const ws = task.workspacePath;
      if (!ws || !existsSync(ws)) throw new Error(`${id} has no workspace`);
      if (o.print) return console.log(ws);
      const editor = process.env.EDITOR || 'nvim';
      if (!openWindow(`T${task.id}`, ws, [editor, '.'])) spawn(editor, ['.'], { cwd: ws, stdio: 'inherit' });
    });
}

/** Turns agent JSONL into short readable lines; non-JSON lines pass through. */
function readable(chunk: string): string {
  const lines: string[] = [];
  for (const ev of parseJsonLines(chunk)) {
    const part = (ev.part ?? {}) as { tool?: string; text?: string; state?: { status?: string; input?: Record<string, unknown>; error?: string } };
    if (ev.type === 'text' && part.text) lines.push(part.text);
    else if (ev.type === 'text' && typeof ev.text === 'string') lines.push(ev.text);
    else if (ev.type === 'tool_use') {
      const input = part.state?.input ?? {};
      const target = String(input.command ?? input.filePath ?? input.path ?? '');
      const err = part.state?.status === 'error' ? c.red(` ✗ ${part.state.error ?? ''}`) : '';
      lines.push(c.cyan(`> ${part.tool ?? 'tool'} ${target}`) + err);
    } else if (ev.type === 'error') lines.push(c.red(`error: ${JSON.stringify(ev.error ?? ev.message)}`));
    else if (ev.type === 'activity' || ev.type === 'denied') lines.push(c.dim(`${String(ev.type)}: ${String(ev.text ?? ev.command)}`));
  }
  return lines.length ? `${lines.join('\n')}\n` : '';
}
