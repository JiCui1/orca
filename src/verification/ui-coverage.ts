// Did anything run a UI change? (docs/verification.md, "frontend changes")
// A Laravel suite passing says nothing about a Vue component or a stylesheet;
// a reviewer only reads it. When a change touches frontend files and no
// frontend command (a build, a JS test run) or smoke check ran, the evidence
// says so: "verified, with notes", never plain "verified".

import { inScope } from './criteria.ts';
import type { ScreenshotRun, SmokeRun, TestRun } from './evidence.ts';
import type { IntegrityFinding } from './integrity.ts';

/** Files that only show they work when something builds or runs them. */
export const FRONTEND = ['resources/js/**', 'resources/css/**', 'resources/sass/**', 'resources/scss/**', '**/*.vue', '**/*.jsx', '**/*.tsx', '**/*.svelte', '**/*.css', '**/*.scss', '**/*.sass', '**/*.less'];

/** Commands that build or run frontend code. */
export const FRONTEND_TOOL = /(^|[\s/])(npm|pnpm|yarn|bun|npx|vite|vitest|jest|vue-tsc|tsc|eslint|playwright|cypress|nuxt|next)(\s|$)/;

export const frontendFiles = (files: readonly string[]): string[] => files.filter((f) => inScope(f, FRONTEND));

export function uiNotRun(files: readonly string[], tests: TestRun, smoke?: readonly SmokeRun[], screenshots?: readonly ScreenshotRun[]): IntegrityFinding | null {
  const ui = frontendFiles(files);
  if (!ui.length) return null;
  if (smoke?.some((s) => s.outcome === 'passed') || screenshots?.some((s) => s.outcome === 'passed')) return null;
  const ran = tests.outcome === 'passed' ? tests.commands.filter((c) => c.status === 'passed') : [];
  if (ran.some((c) => FRONTEND_TOOL.test(c.command))) return null;
  return {
    id: 'ui_not_run',
    severity: 'warn',
    title: 'nothing ran the UI change (no build, frontend test or smoke check ran); the reviewer only read it',
    files: ui.slice(0, 10),
  };
}
