import { describe, expect, it } from 'vitest';
import { inIntakeHours } from '../../src/scheduler/intake-step.ts';

const hours = { days: ['mon', 'tue', 'wed', 'thu', 'fri'], from: '08:00', to: '18:45' };
const at = (iso: string) => new Date(iso); // local time (no Z)

describe('intake hours', () => {
  it('any time when unset', () => expect(inIntakeHours(null, at('2026-11-28T03:00'))).toBe(true));
  it('weekdays inside the window', () => {
    expect(inIntakeHours(hours, at('2026-11-30T08:00'))).toBe(true); // Monday
    expect(inIntakeHours(hours, at('2026-11-30T18:45'))).toBe(true);
    expect(inIntakeHours(hours, at('2026-11-30T07:59'))).toBe(false);
    expect(inIntakeHours(hours, at('2026-11-30T18:46'))).toBe(false);
  });
  it('not on weekends', () => expect(inIntakeHours(hours, at('2026-11-28T12:00'))).toBe(false)); // Saturday
});
