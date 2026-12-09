// The playbook (docs/playbook.md): a draft from the repository history that
// never overwrites yours; agents, the reviewer, orca chat and the spec
// check read it; lessons from rejections and edits wait for your OK.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { acceptLesson, draftPlaybook, proposedLessons } from '../../src/actions/playbook.ts';
import { markDone } from '../../src/actions/review.ts';
import { createTask, rejectTask } from '../../src/actions/tasks.ts';
import { parsePlaybook, playbookPath, readPlaybook } from '../../src/config/playbook.ts';
import { coordinatorPrompt } from '../../src/coordinator/prompt.ts';
import { initialPrompt } from '../../src/runners/prompt.ts';
import { loadProjectConfig } from '../../src/config/project-config.ts';
import { getProjectByName } from '../../src/db/projects.ts';
import { makeEnv, runUntil, sh, type TestEnv } from '../helpers.ts';

const REVIEW_MET = JSON.stringify({ criteria: [{ n: 1, verdict: 'met', where: 'src/a.txt' }], concerns: [] });

function task(e: TestEnv, extra: Partial<Parameters<typeof createTask>[1]> = {}) {
  const description = `Do it.\n\`\`\`fake-agent\n${JSON.stringify([{ write: { 'src/a.txt': 'good\n' } }, { write: { 'src/a.txt': 'good!\n' } }])}\n\`\`\`\n\`\`\`fake-review\n${REVIEW_MET}\n\`\`\`\n`;
  return createTask(e.ctx, { project: 'demo', title: 'make a good', description, agent: 'fake', checks: [{ text: 'a is good', check: 'review' }], ...extra });
}

describe('playbook', () => {
  it('drafts from history, never overwrites yours, and ignores comments', () => {
    const e = makeEnv();
    for (let i = 0; i < 12; i++) {
      writeFileSync(join(e.repo, `f${i}.txt`), String(i));
      sh(e.repo, 'git', ['add', '.']);
      sh(e.repo, 'git', ['commit', '-qm', `ACME-${100 + i}: change ${i}`]);
    }
    const first = draftPlaybook(e.ctx, 'demo');
    expect(first.draft).toBe(false);
    const book = readPlaybook(e.ctx.paths, 'demo')!;
    expect(book['How I work here'].join('\n')).toContain('ticket first, e.g. "ACME-111: change 11"');
    expect(book['Never delegate']).toEqual([]); // examples are comments
    writeFileSync(first.path, '# mine\n## Agents must\n- Use the Money helper\n');
    const second = draftPlaybook(e.ctx, 'demo');
    expect(second.draft).toBe(true);
    expect(readFileSync(first.path, 'utf8')).toContain('Use the Money helper');
    expect(existsSync(second.path)).toBe(true);
  });

  it('agents, the reviewer and orca chat get it', () => {
    const e = makeEnv();
    writeFileSync(playbookPath(e.ctx.paths, 'demo'), '## How I work here\n- hotfix/ off master\n## Agents must\n- Use the Money helper\n## Lessons\n- 2026-11-20 T3: extend PostalCodeRule\n');
    const book = readPlaybook(e.ctx.paths, 'demo')!;
    const t = task(e);
    const prompt = initialPrompt(t, [], [], ['- Use the Money helper']);
    expect(prompt).toContain("The human's own rules for this project");
    expect(prompt.indexOf('Use the Money helper')).toBeLessThan(prompt.indexOf('=== TASK'));
    const cfg = loadProjectConfig(getProjectByName(e.ctx.db, 'demo')!.configPath);
    const chat = coordinatorPrompt([cfg], new Map([['demo', book]]));
    expect(chat).toContain('How I work here: hotfix/ off master');
    expect(chat).toContain('Lessons: 2026-11-20 T3: extend PostalCodeRule');
  });

  it('"Never delegate": a path is refused, words warn', () => {
    const e = makeEnv();
    writeFileSync(playbookPath(e.ctx.paths, 'demo'), '## Never delegate\n- anything in `src/**`\n- PEI rate changes\n');
    expect(() => task(e, { scope: ['src/**'] })).toThrow(/never delegate: anything in `src\/\*\*`/);
    const t = task(e, { title: 'Update PEI rate changes for 2027', scope: ['tests/**'] });
    expect(t.specWarnings.join('\n')).toContain('never delegate: PEI rate changes');
  });

  it('lessons are proposed from rejections and edits, and reach the playbook only when accepted', async () => {
    const e = makeEnv();
    const a = task(e);
    await runUntil(e, a.id, ['REVIEW_READY']);
    rejectTask(e.ctx, a.id, 'Extend the existing rule instead of writing a new one.\nAlso tests.');
    const b = task(e);
    const bDone = await runUntil(e, b.id, ['REVIEW_READY']);
    writeFileSync(join(bDone.workspacePath!, 'src/a.txt'), 'good, by me\n');
    markDone(e.ctx, b.id);

    const lessons = proposedLessons(e.ctx);
    expect(lessons.map((l) => [l.source, l.text])).toEqual([
      ['rejected', `T${a.id} "make a good": Extend the existing rule instead of writing a new one.`],
      ['edited', `T${b.id} "make a good": you changed src/a.txt before accepting; what should agents do differently?`],
    ]);
    expect(readPlaybook(e.ctx.paths, 'demo')).toBeNull(); // nothing written yet
    acceptLesson(e.ctx, lessons[0]!.id, 'Extend existing validation rules; never write parallel ones');
    const book = parsePlaybook(readFileSync(playbookPath(e.ctx.paths, 'demo'), 'utf8'));
    expect(book.Lessons).toEqual([expect.stringMatching(/^\d{4}-\d\d-\d\d Extend existing validation rules; never write parallel ones$/)]);
    expect(proposedLessons(e.ctx).length).toBe(1);
  });
});
