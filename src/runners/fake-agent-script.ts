// The fake agent process. Invoked by FakeRunner as:
//   node fake-agent-script.ts <sessionId> <turn-json>
// It plays one FakeTurn in the current directory and prints JSONL events.

import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { FakeTurn } from './fake.ts';

const [sessionId = 'fake', turnJson = '{}'] = process.argv.slice(2);
const turn = JSON.parse(turnJson) as FakeTurn;
const emit = (ev: Record<string, unknown>) => process.stdout.write(`${JSON.stringify(ev)}\n`);

emit({ type: 'session', id: sessionId });
emit({ type: 'activity', text: 'reading the task' });

if (turn.sleepMs) await new Promise((r) => setTimeout(r, turn.sleepMs));

// Like OpenCode, resolve relative paths against $PWD (not the process cwd),
// so tests catch any regression in how orca sets the agent's PWD.
const base = process.env.PWD ?? process.cwd();
for (const [rel, content] of Object.entries(turn.write ?? {})) {
  emit({ type: 'activity', text: `editing ${rel}` });
  const target = resolve(base, rel);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
}
for (const rel of turn.delete ?? []) rmSync(resolve(base, rel), { force: true });
for (const command of turn.deny ?? []) emit({ type: 'denied', command });
for (const r of turn.refuseTool ?? []) emit({ type: 'denied', tool: r.tool, command: r.input });
if (turn.commit) {
  execFileSync('git', ['add', '-A']);
  execFileSync('git', ['-c', 'user.name=fake', '-c', 'user.email=fake@example.com', 'commit', '-qm', 'fake']);
}
if (turn.error) emit({ type: 'error', message: turn.error, rateLimit: turn.rateLimit === true, resetsAt: turn.resetsAt ?? null });

const text = [turn.text ?? 'Fake agent finished.', turn.branch ? `ORCA_BRANCH: ${turn.branch}` : '']
  .filter(Boolean)
  .join('\n');
emit({ type: 'text', text });
process.exit(turn.exitCode ?? 0);
