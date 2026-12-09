// The background scheduler picks up changes by itself (docs/architecture.md,
// "self-restart"): orca's code (src/, bin/, package.json) or your settings
// file changing means the running process is stale. It then restarts at a
// quiet moment (no setup or verification in flight); running agents keep
// going and are re-adopted, as with orca scheduler stop/start.

import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

function newest(dir: string): number {
  let max = 0;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) max = Math.max(max, newest(p));
    else if (e.name.endsWith('.ts') || e.name.endsWith('.js') || e.name.endsWith('.sql')) max = Math.max(max, statSync(p).mtimeMs);
  }
  return max;
}

/** A value that changes when orca's code or the settings file changes. */
export function codeVersion(settingsFile: string): string {
  const parts = [newest(join(ROOT, 'src')), newest(join(ROOT, 'bin')), statSync(join(ROOT, 'package.json')).mtimeMs, existsSync(settingsFile) ? statSync(settingsFile).mtimeMs : 0];
  return parts.map((n) => Math.floor(n)).join('-');
}
