#!/usr/bin/env node
// Entry point for the `orca` CLI. Node runs the TypeScript sources directly
// (native type stripping), so there is no build step.
//
// `env node` picks the Node of the folder you are in (vite+/nvm read its
// .nvmrc), which can be too old to run orca (e.g. a project pinned to 18).
// Then orca re-runs itself on its own pinned Node (.node-version) through
// `vp env exec`, so your projects keep their versions. This file stays
// plain JavaScript that old Nodes can parse; orca is imported only after
// the check.

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath, URL } from 'node:url';

const MIN = [22, 18];
const [major, minor] = process.versions.node.split('.').map(Number);
const tooOld = major < MIN[0] || (major === MIN[0] && minor < MIN[1]);

if (tooOld) {
  const pinned = readFileSync(new URL('../.node-version', import.meta.url), 'utf8').trim();
  const script = fileURLToPath(import.meta.url);
  const why = `orca needs Node ${MIN.join('.')}+ (it uses ${pinned}); this folder selects Node ${process.versions.node}`;
  if (process.env.ORCA_NODE_REEXEC) {
    console.error(`orca: ${why}, and \`vp env exec --node ${pinned}\` did not help`);
    process.exit(1);
  }
  const r = spawnSync('vp', ['env', 'exec', '--node', pinned, 'node', script, ...process.argv.slice(2)], {
    stdio: 'inherit',
    env: { ...process.env, ORCA_NODE_REEXEC: '1' },
  });
  if (r.error) {
    console.error(`orca: ${why}. Install vite+ (vp) or run it with a newer Node.`);
    process.exit(1);
  }
  process.exit(r.status ?? 1);
}

const { main } = await import('../src/cli/main.ts');
main(process.argv).catch((err) => {
  console.error(`orca: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
