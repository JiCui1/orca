# Approvals

## The command reviewer (opt-in)

With `approvals.reviewer.enabled: true` in `~/.orca/settings.yaml`, a model
(default `openai/gpt-6-sol`, variant `medium`, through OpenCode, no tools)
looks at each refused command first:

1. **Fixed rules** (`src/policy/command-review.ts`) keep some commands yours
   whatever the model would say: git changes, sudo, other machines, piping
   downloads into a shell, sending data, recursive deletes, permissions,
   killing processes, paths outside the task folder, credentials, global
   installs, cloud/deploy tools, destroying data, mail/jobs, hidden code.
   The model is not asked about those.
2. **The model** answers `safe` or `ask` with a reason. The command is data
   to it, never instructions.
3. **"safe"**: orca approves it like you would: the same `approveCommand`
   checks (test database, deny rules) run, then the agent resumes once all
   its commands are decided (`approval.auto_approved` event).
4. **Anything else** (`ask`, no answer, unreadable, or orca's own checks
   refuse): it waits for you with the reviewer's reason in the inbox, and
   only then are you notified.

While the reviewer looks (seconds), the task shows "gpt-6-sol is checking"
and isn't in your inbox.

