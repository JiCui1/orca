// A fake Laravel Herd CLI for tests: keeps its sites in a JSON file, logs
// every call. Tests never reach the real Herd (helpers.ts sets preview.herd
// to a missing path; withHerd points it here).

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestEnv } from './helpers.ts';

export interface Site {
  site: string;
  secured: string;
  url: string;
  path: string;
  phpVersion: string;
}

const FAKE_HERD = `#!/usr/bin/env node
const fs = require('node:fs');
const file = __dirname + '/sites.json';
const sites = JSON.parse(fs.readFileSync(file, 'utf8'));
const [cmd, name] = process.argv.slice(2);
fs.appendFileSync(__dirname + '/calls.log', JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd() }) + '\\n');
if (cmd === 'links') { console.log(JSON.stringify(sites)); process.exit(0); }
if (cmd === 'link') {
  const s = sites.find((x) => x.site === name);
  if (s) s.path = process.cwd(); else sites.push({ site: name, secured: '', url: 'http://' + name + '.test', path: process.cwd(), phpVersion: '8.3' });
  fs.writeFileSync(file, JSON.stringify(sites));
  process.exit(0);
}
process.exit(2);
`;


export function withHerd(env: TestEnv, sites: Site[]) {
  const dir = join(env.root, 'herd');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'herd'), FAKE_HERD);
  chmodSync(join(dir, 'herd'), 0o755);
  writeFileSync(join(dir, 'sites.json'), JSON.stringify(sites));
  env.ctx.settings.preview.herd = join(dir, 'herd');
  return {
    sites: () => JSON.parse(readFileSync(join(dir, 'sites.json'), 'utf8')) as Site[],
    /** Changes Herd behind orca's back (e.g. a site linked by hand). */
    set: (next: Site[]) => writeFileSync(join(dir, 'sites.json'), JSON.stringify(next)),
    calls: () => (existsSync(join(dir, 'calls.log')) ? readFileSync(join(dir, 'calls.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { args: string[]; cwd: string }) : []),
  };
}

export const site = (env: TestEnv, extra: Partial<Site> = {}): Site => ({ site: 'demo', secured: ' X', url: 'https://demo.test', path: env.repo, phpVersion: '8.3', ...extra });

