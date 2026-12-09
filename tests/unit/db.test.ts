import { describe, expect, it } from 'vitest';
import { openDb } from '../../src/db/database.ts';
import { insertProject } from '../../src/db/projects.ts';
import { insertRun } from '../../src/db/runs.ts';
import { getTask, insertTask, transitionTask } from '../../src/db/tasks.ts';
import { listEvents } from '../../src/db/events.ts';

function setup() {
  const db = openDb(':memory:');
  const p = insertProject(db, 'p', '/x.yaml');
  const t = insertTask(db, { projectId: p.id, title: 't', agentType: 'fake' });
  return { db, t };
}

describe('task persistence', () => {
  it('claims a task only once (compare-and-set)', () => {
    const { db, t } = setup();
    expect(transitionTask(db, t.id, 'RUNNING', { from: ['READY'] })).toBe(true);
    expect(transitionTask(db, t.id, 'RUNNING', { from: ['READY'] })).toBe(false);
    expect(getTask(db, t.id).status).toBe('RUNNING');
  });

  it('refuses illegal transitions', () => {
    const { db, t } = setup();
    expect(() => transitionTask(db, t.id, 'REVIEW_READY')).toThrow(/illegal/);
  });

  it('allows only one live run per task', () => {
    const { db, t } = setup();
    const run = { taskId: t.id, kind: 'start' as const, agentType: 'fake' as const, sessionId: null, logPath: 'a', stderrPath: 'b' };
    insertRun(db, run);
    expect(() => insertRun(db, run)).toThrow(/UNIQUE/);
  });

  it('records every transition as an event', () => {
    const { db, t } = setup();
    transitionTask(db, t.id, 'RUNNING');
    transitionTask(db, t.id, 'BLOCKED', { patch: { blockedReason: 'timeout' } });
    const types = listEvents(db, t.id).map((e) => `${e.type}:${String(e.payload.to ?? '')}`);
    expect(types).toEqual(['task.created:', 'task.status:RUNNING', 'task.status:BLOCKED']);
    expect(getTask(db, t.id).blockedReason).toBe('timeout');
  });
});
