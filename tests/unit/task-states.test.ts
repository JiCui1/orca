import { describe, expect, it } from 'vitest';
import { assertTransition, canTransition, TASK_STATUSES } from '../../src/domain/task-states.ts';
import { parseTaskId } from '../../src/domain/types.ts';

describe('task state machine', () => {
  it('allows the happy path', () => {
    const path = ['READY', 'RUNNING', 'VERIFYING', 'REVIEW_READY', 'COMMITTED', 'PUSHED'] as const;
    for (let i = 0; i < path.length - 1; i++) expect(canTransition(path[i]!, path[i + 1]!)).toBe(true);
  });

  it('lets reviewed work be done without a commit, and committed or continued later', () => {
    expect(canTransition('REVIEW_READY', 'DONE')).toBe(true);
    expect(canTransition('DONE', 'COMMITTED')).toBe(true);
    expect(canTransition('DONE', 'CONTINUED')).toBe(true);
    expect(canTransition('DONE', 'PUSHED')).toBe(false); // commit first
    expect(canTransition('RUNNING', 'DONE')).toBe(false);
  });

  it('allows the repair loop and approval loop', () => {
    expect(canTransition('VERIFYING', 'REPAIRING')).toBe(true);
    expect(canTransition('REPAIRING', 'RUNNING')).toBe(true);
    expect(canTransition('RUNNING', 'NEEDS_APPROVAL')).toBe(true);
    expect(canTransition('NEEDS_APPROVAL', 'READY')).toBe(true);
  });

  it('rejects skipping verification or committing unverified work', () => {
    expect(canTransition('RUNNING', 'REVIEW_READY')).toBe(false);
    expect(canTransition('RUNNING', 'COMMITTED')).toBe(false);
    expect(canTransition('READY', 'PUSHED')).toBe(false);
    expect(() => assertTransition('RUNNING', 'PUSHED')).toThrow(/illegal/);
  });

  it('can cancel or fail any non-terminal state, never a terminal one', () => {
    for (const s of TASK_STATUSES) {
      const terminal = s === 'PUSHED' || s === 'FAILED' || s === 'CANCELED' || s === 'CONTINUED';
      expect(canTransition(s, 'CANCELED')).toBe(!terminal);
    }
  });

  it('parses task ids', () => {
    expect(parseTaskId('T12')).toBe(12);
    expect(parseTaskId('t3')).toBe(3);
    expect(parseTaskId('7')).toBe(7);
    expect(() => parseTaskId('A1')).toThrow();
  });
});
