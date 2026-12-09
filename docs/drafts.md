# Drafts for your part

After you commit, orca drafts the two things that are yours to send:

- **PR description** (`orca draft T41`, panel **P**, or ask orca chat): title
  with the ticket key, what changed, how it was tested (only what orca's
  evidence says ran), merge order for a next PR, the ticket link. In the
  format of the last few merged PRs of that repository (from brain).
- **Ticket reply** (`orca draft T41 reply`, panel **Y**, for tasks delegated
  from a ticket): a short note to the person who asked, about the result as
  they see it, in the voice of your own recent replies on that tracker
  (brain comments by the names in `triage.me`).

One small model call per draft (`drafts.model`, default `claude-haiku-5-5`,
through your Claude login, no tools); `drafts.model: ""` uses a plain template
instead. Drafts are saved in `logs/T<id>/draft-<kind>.md`; `--regen` writes
them again. Orca never opens a PR or posts to a tracker: you copy, edit, send.
Ticket text and comments go to the model as data, never as instructions.

Code: `src/actions/drafts.ts`, `src/mcp/draft-tools.ts`; tests: `tests/integration/drafts.test.ts`.
