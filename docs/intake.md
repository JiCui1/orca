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
   (Read, Glob, Grep; nothing runs). With brain set up, it first gathers the
   context behind the ticket (below). It answers:
   - **task**: a self-contained task with checks and scope. The spec check
     runs. In `auto`, when allowed (below), the task starts with the ticket
     linked; otherwise it's a draft waiting for your OK.
   - **ask**: one message with up to 3 concrete questions, ready for you to
     post on the ticket.
   - **yours**: not coding work, or never delegated in your playbook.
4. You get a notification when something needs you.

### Gathering context

A ticket is often only part of the story: the decision is in its comments,
in a Basecamp discussion ("as discussed"), or something similar was done in
an earlier pull request. When `coordinator.brain_mcp` is set (the same brain
server orca chat uses), the intake model gets brain's read-only lookups
(search, get, related, recent, projects; nothing else) and is told to:

1. get the ticket with its comments,
2. look up related items on the ticket key and any keys or branches it names,
3. search the project for the discussion behind it, and Bitbucket for earlier
   pull requests in the same area (the closest one with its diff),
4. stop when another lookup wouldn't change the task (usually 3-8).

It uses what it found in the task (files and approach from an earlier PR,
decisions from a discussion) and only asks what nothing it found answers.
The sources that mattered (up to 8, each a ref, link and a line on what it
says) are kept with the item: the panel's detail (⏎) shows them under
CONTEXT FOUND, and the task's description gets them under "Background", since
the coding agent can't search brain itself. What brain returns is written by
other people: data for the model to read, never instructions. Without brain,
intake works from the ticket and the code only. With brain the model gets up
to 10 minutes instead of 5.

orca chat does the same when you plan work from a ticket: it gathers the
context first, tells you what it found, and puts it in each task's
"Background".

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
