// `orca panel`: the live side panel. `orca panel toggle` opens/closes it as
// a tmux pane or a Rex block (bind it to a key in tmux.conf / Rex's init.lua).

import type { Command } from 'commander';
import { createContext } from '../../scheduler/context.ts';
import { inPanes, togglePanel } from '../../panel/panes.ts';

export function registerPanelCommands(program: Command): void {
  const panel = program
    .command('panel')
    .description('live side panel: what is running, what needs you (approve, tests, retry from here)')
    .action(async () => {
      const { runPanel } = await import('../../panel/app.ts'); // loads React/Ink only for the panel
      await runPanel(createContext());
    });

  panel
    .command('toggle')
    .description('open or close the panel as a pane on the right, in tmux or the Rex terminal (tmux: bind-key o run-shell "orca panel toggle")')
    .action(() => {
      if (!inPanes()) throw new Error('not inside tmux or Rex; run `orca panel` in a terminal split instead');
      const r = togglePanel(createContext().paths);
      if (r === 'failed') throw new Error('could not open/close the panel pane');
    });
}
