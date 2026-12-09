// Samples machine load for the scheduler's admission check (don't start
// new agents while the machine is overloaded).

import { execFileSync } from 'node:child_process';
import { availableParallelism, freemem, loadavg, platform } from 'node:os';

export interface ResourceSample {
  /** 1-minute load average divided by CPU cores. */
  loadPerCpu: number;
  /** Memory available to new processes, in MB. */
  availableMemoryMb: number;
}

/**
 * Parses macOS `vm_stat`. Available = free + inactive + speculative pages:
 * macOS keeps "free" near zero by caching, so os.freemem() alone would
 * always look like the machine is out of memory.
 */
export function parseVmStat(text: string): number | null {
  const pageSize = Number(/page size of (\d+) bytes/.exec(text)?.[1]);
  if (!pageSize) return null;
  const pages = (label: string) => Number(new RegExp(`^Pages ${label}:\\s+(\\d+)`, 'm').exec(text)?.[1] ?? 0);
  return ((pages('free') + pages('inactive') + pages('speculative')) * pageSize) / 1024 / 1024;
}

function availableMemoryMb(): number {
  if (platform() === 'darwin') {
    try {
      const mb = parseVmStat(execFileSync('vm_stat', { encoding: 'utf8', timeout: 2000 }));
      if (mb !== null) return mb;
    } catch {
      // fall through to the generic number
    }
  }
  return freemem() / 1024 / 1024; // Linux: libuv reports MemAvailable
}

export function sampleResources(): ResourceSample {
  return { loadPerCpu: (loadavg()[0] ?? 0) / availableParallelism(), availableMemoryMb: availableMemoryMb() };
}
