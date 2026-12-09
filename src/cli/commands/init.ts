// `orca init`: creates ~/.orca with a commented settings file.

import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import type { Command } from 'commander';
import { orcaPaths } from '../../config/paths.ts';
import { SETTINGS_TEMPLATE } from '../../config/settings.ts';
import { openDb } from '../../db/database.ts';

export function registerInitCommand(program: Command): void {
  program
    .command('init')
    .description('create ~/.orca (settings, database) if missing')
    .action(() => {
      const paths = orcaPaths();
      mkdirSync(paths.projectsDir, { recursive: true });
      mkdirSync(paths.logsDir, { recursive: true });
      if (!existsSync(paths.settings)) {
        writeFileSync(paths.settings, SETTINGS_TEMPLATE);
        console.log(`created ${paths.settings}`);
      } else {
        console.log(`exists  ${paths.settings}`);
      }
      openDb(paths.db).close();
      console.log(`ready   ${paths.db}`);
    });
}
