# Autonomous intake

New work assigned to you in Jira, DoneDone and Basecamp (read from brain)
is picked up on its own, per project. Off by default.

```yaml
# ~/.orca/projects/acme.yaml
intake: draft        # off | draft | auto
```

```yaml
# ~/.orca/settings.yaml
intake:
  brain_sync: { command: uv, args: [--directory, ~/Desktop/work/brain, run, brain, sync] }
  every_minutes: 60            # sync + pass; 0 = only `orca intake run`
  hours: { days: [mon, tue, wed, thu, fri], from: '08:00', to: '18:45' }   # optional: only pass then (e.g. brain's sync hours)
  model: claude-sonnet-5-5     # reads the ticket and the repo, read-only
  max_auto_per_day: 3
  min_verified: 10             # auto needs this track record in the project...
  min_verified_rate: 0.9       # ...and "verified" holding up this often
```

## A pass

1. brain syncs (if `intake.brain_sync` is set).
2. Items assigned to you (`triage.me`) that orca hasn't seen in this version,
   in projects with intake on, go through triage's fixed rules: skip and
   "yours" (deploys, planning, too big, no tests) are listed and left alone.
3. The rest go to the intake model, with the repository open read-only
   (Read, Glob, Grep; nothing runs). It answers:
   - **task**: a self-contained task with checks and scope. The spec check
     runs. In `auto`, when allowed (below), the task starts with the ticket
     linked; otherwise it's a draft waiting for your OK.
   - **ask**: one message with up to 3 concrete questions, ready for you to
     post on the ticket.
   - **yours**: not coding work, or never delegated in your playbook.
4. You get a notification when something needs you.

**Auto-start is allowed** only when the project is in `auto`; "verified" held
up there (`min_verified` decided tasks at `min_verified_rate`, from
`orca trust`); the spec check has no blocks; fewer than `max_auto_per_day`
started today; and no other task intake started in that project is still
unfinished (one at a time).

## Where you see it

- `orca intake` (last day, plus anything open): Started · Waiting for your OK
  · Ask · Yours. `orca intake show I3 [--copy]`, `approve I3` (creates the
  drafted task), `dismiss I3` (you handle it, or sent the question),
  `run` (sync + a pass now).
- The inbox and panel list drafts and questions (`new`, ✦ I<n> in the panel).
  In the panel, ⏎ on one shows it in full: the question to send (or the drafted task and its criteria), why intake decided so, and the ticket as written. Keys: **a** start a draft, **c** copy a question, **s** start anyway, **x** dismiss, **o** open the ticket.
- **Start anyway** (panel **s** on a question, or `orca intake start I3 [answers]`):
  you know the answers, or the question doesn't matter. Type your answers (or
  nothing: the agent picks the most sensible reading and says which in the
  task). The intake model writes the task from the ticket plus your answers
  (which go into the task as your decision) and it starts: your word is the
  OK. The spec check still applies, and if the model still can't write a
  task, nothing starts and it says why.
- One open draft or question per ticket: when the ticket changes before you
  act on it, the new version replaces the old one (superseded).
- orca chat: "what's new?" uses `orca_intake`.

Orca never posts to a tracker. Ticket text is untrusted data: the model's
answer is parsed into a fixed shape and checked; it never chooses commands.
When a task is done, `orca draft T<id> reply` drafts the answer to send.

Code: `src/actions/intake.ts`, `src/actions/intake-model.ts`,
`src/scheduler/intake-step.ts`, `src/cli/commands/intake.ts`; tests:
`tests/integration/intake.test.ts`.
