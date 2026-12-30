// Commands that are human decisions (approve, verify, commit, push, ...)
// refuse to run inside orca-launched agents (ORCA=1) and the coordinator
// chat (ORCA_COORDINATOR=1). Defense in depth: the agents' permission rules
// already deny or ask for these, and an agent could strip the variables,
// but an agent that tries `orca commit` by accident gets a clear refusal.

/** Full command paths (as typed after `orca`) that only the human may run. */
export const HUMAN_ONLY = new Set([
  'approve-cmd',
  'deny-cmd',
  'verify',
  'recheck',
  'pr', // marks a pull request seen (hides it from the inbox)
  'skip-verify',
  'done',
  'commit',
  'push',
  'merge', // personal projects: merges into the base branch and pushes it
  'finish', // personal projects: commit + into the base branch, after your review
  'clean',
  'move-to-main', // switches the human's own checkout
  'preview', // re-links the human's local site (Herd)
  'task delete',
  'retry',
  'reject',
  'project add',
  'project create',
  'project scan',
  'project alias',
  'project remove',
  'project confirm-tests',
  'project split-tests',
  'playbook draft',
  'intake run',
  'intake approve',
  'intake start',
  'intake dismiss',
  'playbook accept',
  'playbook dismiss',
  'agents pause',
  'agents resume',
  'panel', // approves commands and decides about tests
  'panel toggle',
]);

export function requireHuman(command: string, env: NodeJS.ProcessEnv = process.env): void {
  if (env.ORCA === '1' || env.ORCA_COORDINATOR === '1') {
    // `!` commands in orca chat run in the coordinator's shell too.
    const hint = (command === 'project add' || command === 'project create' || command === 'project remove') && env.ORCA_COORDINATOR === '1' ? ' (in orca chat, ask the chat to add, set up or remove the project instead)' : '';
    throw new Error(`\`orca ${command}\` is a human decision; run it yourself in your own terminal, not from an agent${hint}`);
  }
}
