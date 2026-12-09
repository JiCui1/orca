import { describe, expect, it } from 'vitest';
import { defaultSettings } from '../../src/config/settings.ts';
import { holdReason } from '../../src/scheduler/admission.ts';
import { parseVmStat } from '../../src/supervisor/resources.ts';

const VM_STAT = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                     7195.
Pages active:                                 206527.
Pages inactive:                               188370.
Pages speculative:                             18660.
Pages wired down:                             248281.
`;

describe('resources', () => {
  it('counts free + inactive + speculative pages as available on macOS', () => {
    expect(parseVmStat(VM_STAT)).toBeCloseTo(((7195 + 188370 + 18660) * 16384) / 1024 / 1024, 3);
    expect(parseVmStat('garbage')).toBeNull();
  });

  it('holds starts on high load or low memory; 0 disables a check', () => {
    const s = defaultSettings().scheduler;
    expect(holdReason({ loadPerCpu: 0.5, availableMemoryMb: 8000 }, s)).toBeNull();
    expect(holdReason({ loadPerCpu: 3, availableMemoryMb: 8000 }, s)).toMatch(/machine busy/);
    expect(holdReason({ loadPerCpu: 0.5, availableMemoryMb: 100 }, s)).toMatch(/low memory/);
    expect(holdReason({ loadPerCpu: 9, availableMemoryMb: 1 }, { ...s, max_load_per_cpu: 0, min_free_memory_mb: 0 })).toBeNull();
  });
});
