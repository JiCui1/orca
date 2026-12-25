// What a project's test commands actually run, and whether orca may confirm
// them itself (verification/test-command-check.ts): fixed rules, followed
// through Makefile targets and package scripts.

import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkTestSetup, resolvedText } from '../../src/verification/test-command-check.ts';

function repo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'orca-testcmd-'));
  for (const [f, body] of Object.entries(files)) {
    mkdirSync(join(dir, f, '..'), { recursive: true });
    writeFileSync(join(dir, f), body);
  }
  return dir;
}

const MAKEFILE = `BACKEND := backend
FRONTEND = frontend

.PHONY: test test-go test-web
test: test-go test-web ## Run all tests

test-go:
\tcd $(BACKEND) && go test -race ./...

test-web:
\t@cd $(FRONTEND) && pnpm test
`;

describe('test command check', () => {
  it('follows make targets, variables, prerequisites and package scripts down to the tools', () => {
    const dir = repo({ Makefile: MAKEFILE, 'frontend/package.json': JSON.stringify({ scripts: { test: 'vitest run' } }) });
    const r = checkTestSetup(dir, ['make test']);
    expect(r.ok).toBe(true);
    expect(resolvedText(r.resolved)).toEqual(['make test:', '  (in backend) go test -race ./...', '  (in frontend) vitest run']);
  });

  it('follows pnpm -r through the workspace packages (--if-present), uv run and composer scripts', () => {
    const dir = repo({
      'package.json': JSON.stringify({ scripts: { test: 'pnpm -r --workspace-concurrency=1 --if-present test' } }),
      'pnpm-workspace.yaml': 'packages:\n  - shared\n  - apps/*\n',
      'shared/package.json': JSON.stringify({ scripts: { test: 'vitest run' } }),
      'apps/web/package.json': JSON.stringify({ scripts: { test: 'vitest run --passWithNoTests' } }),
      'apps/docs/package.json': JSON.stringify({ scripts: { build: 'vite build' } }),
      'composer.json': JSON.stringify({ scripts: { test: ['@php artisan test', '@lint'], lint: 'vendor/bin/pint --test' } }),
    });
    expect(resolvedText(checkTestSetup(dir, ['pnpm test']).resolved)).toEqual(['pnpm test:', '  (in apps/web) vitest run --passWithNoTests', '  (in shared) vitest run']);
    expect(checkTestSetup(dir, ['uv run pytest -q']).ok).toBe(true);
    const php = checkTestSetup(dir, ['composer test']);
    expect(php.ok).toBe(true);
    expect(resolvedText(php.resolved)).toEqual(['composer test:', '  php artisan test', '  vendor/bin/pint --test']);
  });

  it("refuses what isn't a known test tool, what reaches out or deletes, and what it can't follow", () => {
    const dir = repo({
      Makefile: 'test:\n\tgo test ./...\n\tcurl -s https://example.test/ping\nclean-test:\n\trm -rf build && go test ./...\nfn:\n\t$(shell ./gen.sh) go test\nup:\n\tcd ../other && go test ./...\npiped:\n\tgo test ./... | tee out.txt\n',
      'package.json': JSON.stringify({ scripts: { test: 'node scripts/run-tests.js', ship: 'npm run deploy', deploy: 'wrangler deploy' } }),
    });
    const why = (c: string) => {
      const r = checkTestSetup(dir, [c]);
      return r.ok ? 'ok' : r.why;
    };
    expect(why('make test')).toMatch(/reaches outside or changes things: curl/);
    expect(why('make clean-test')).toMatch(/deletes/);
    expect(why('make fn')).toMatch(/command substitution|make function/);
    expect(why('make up')).toMatch(/leaves the repository/);
    expect(why('make piped')).toMatch(/a pipe/);
    expect(why('make nope')).toMatch(/no make target "nope"/);
    expect(why('npm test')).toMatch(/not a test tool orca knows: node scripts\/run-tests.js/);
    expect(why('npm run ship')).toMatch(/deny list|publishes|reaches outside/);
    expect(why('go test ./... > /tmp/out')).toMatch(/a redirect/);
    expect(why('go test ./... 2>&1')).toBe('ok');
    expect(checkTestSetup(dir, []).ok).toBe(false);
  });
});
