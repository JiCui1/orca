// Affected tests (verification/affected-tests.ts): only the tests a change
// reaches run, the whole suite when something shared changed, nothing for
// copy and styling.

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ProjectConfigSchema } from '../../src/config/project-config.ts';
import { affectedTests, nameOf } from '../../src/verification/affected-tests.ts';
import { planCommands } from '../../src/verification/verify.ts';
import { sh, tempDir } from '../helpers.ts';

function repo(files: Record<string, string>): string {
  const dir = tempDir();
  sh(dir, 'git', ['init', '-q']);
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), body);
  }
  return dir;
}

const APP = {
  'app/Services/InvoiceTotals.php': '<?php class InvoiceTotals {}',
  'app/Http/Controllers/CheckoutController.php': '<?php use App\\Services\\InvoiceTotals; class CheckoutController {}',
  'app/helpers.php': '<?php function money() {}',
  'tests/Unit/InvoiceTotalsTest.php': '<?php use App\\Services\\InvoiceTotals; class InvoiceTotalsTest {}',
  'tests/Feature/CheckoutTest.php': '<?php // hits CheckoutController\nclass CheckoutTest { use MakesLeads; }',
  'tests/Traits/MakesLeads.php': '<?php trait MakesLeads {}',
  'tests/Feature/OtherTest.php': '<?php class OtherTest {}',
  'lang/en.json': '{"Monday to Friday, 8:30am to 4:30pm": "x"}',
  'resources/js/components/TermsModal.vue': '<template>hours</template>',
  'resources/js/components/Picker/index.vue': '<template>pick</template>',
  'tests/js/Picker.spec.js': "import Picker from '../../resources/js/components/Picker'",
  'config/app.php': '<?php return [];',
  'app/Console/Commands/SendTest.php': '<?php // an artisan command, not a test\nuses InvoiceTotals',
  'app/Jobs/SyncLeads.php': '<?php class SyncLeads {}',
  'resources/views/terms.blade.php': '<p>hours</p>',
};

describe('affected tests', () => {
  const dir = repo(APP);

  it("a class: tests that mention it, and tests of the files that use it; not the rest", () => {
    expect(affectedTests(dir, ['app/Services/InvoiceTotals.php'])).toMatchObject({ kind: 'some', files: ['tests/Feature/CheckoutTest.php', 'tests/Unit/InvoiceTotalsTest.php'] });
  });

  it('copy and styling (translations, a template no test mentions): none', () => {
    expect(affectedTests(dir, ['lang/en.json', 'resources/js/components/TermsModal.vue', 'resources/views/terms.blade.php'])).toEqual({ kind: 'none', why: 'no test mentions anything the change touched' });
  });

  it('shared setup, config or a name too common to trace: the whole suite', () => {
    expect(affectedTests(dir, ['config/app.php'])).toMatchObject({ kind: 'full', why: 'config/app.php changed (every test depends on it)' });
    expect(affectedTests(dir, ['app/helpers.php']).kind).toBe('full');
    expect(affectedTests(dir, ['app/Services/InvoiceTotals.php'], { fullSuiteOn: ['app/Services/**'] }).kind).toBe('full');
    expect(affectedTests(dir, null).kind).toBe('full');
    // Backend code no test mentions: tests may reach it through a route or the container.
    expect(affectedTests(dir, ['app/Jobs/SyncLeads.php'])).toMatchObject({ kind: 'full', why: expect.stringContaining('no test mentions SyncLeads') });
  });

  it('changed tests run; index files go by their folder; over max_files: whole suite', () => {
    expect(affectedTests(dir, ['tests/Feature/OtherTest.php'])).toMatchObject({ kind: 'some', files: ['tests/Feature/OtherTest.php'] });
    expect(affectedTests(dir, ['tests/Traits/MakesLeads.php'])).toMatchObject({ kind: 'some', files: ['tests/Feature/CheckoutTest.php'] }); // a helper: the tests that use it
    expect(nameOf('resources/js/components/Picker/index.vue')).toBe('Picker');
    expect(affectedTests(dir, ['resources/js/components/Picker/index.vue'])).toMatchObject({ kind: 'some', files: ['tests/js/Picker.spec.js'] });
    expect(affectedTests(dir, ['app/Services/InvoiceTotals.php'], { maxFiles: 1 })).toMatchObject({ kind: 'full', why: '2 affected test files (over 1)' });
  });

  it('planCommands: affected commands get the files, or are skipped with the reason; others run as written', () => {
    const cfg = ProjectConfigSchema.parse({ name: 'app', repository: dir, verification: { commands: [{ run: 'php artisan test', affected: true }, { cmd: 'vendor/bin/pint', args: ['--test'] }] } });
    const some = planCommands(cfg, dir, ['app/Services/InvoiceTotals.php']);
    expect(some.run.map((c) => c.command)).toEqual(['php artisan test tests/Feature/CheckoutTest.php tests/Unit/InvoiceTotalsTest.php', { cmd: 'vendor/bin/pint', args: ['--test'] }]);
    expect(some.run[0]!.display).toBe('php artisan test (2 affected test files)');
    const none = planCommands(cfg, dir, ['lang/en.json']);
    expect(none.run.map((c) => c.display)).toEqual(['vendor/bin/pint --test']);
    expect(none.skipped).toEqual([{ command: 'php artisan test', reason: 'no test mentions anything the change touched' }]);
    expect(planCommands(cfg, dir, ['config/app.php']).run[0]).toMatchObject({ command: 'php artisan test', display: 'php artisan test (whole suite)' });
  });
});
