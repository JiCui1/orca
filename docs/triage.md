# Triage

New work arrives in Jira, DoneDone and Basecamp. Triage does the first pass:
it lists new or changed items assigned to you and sorts them by fixed rules,
each with its reasons. Delegating happens in `orca chat`: it drafts tasks
from the tickets you pick, runs the spec check, and creates them after your
OK. Orca never posts to the trackers and never creates a task on its own.

```text
DELEGATE  ACME-412  Postal code validation rejects "K1A 0B1"   To Do · acme
          acme has tests (manual); clear and small enough for one task
ASK       ACME-415  "Same as last time"                         To Do · acme
          refers to something not in the ticket
YOURS     ACME-420  Sprint 121 deployment                       To Do · acme
          deployment, planning or meeting work: not a coding task
SKIP      DD #4471  Header spacing                              Fixed · northwind
          status Fixed
```

## Source

Your brain store (`triage.brain_db`, default `~/.brain/brain.db`), opened
read-only: Jira and DoneDone items whose assignee (listed first) is you, and
Basecamp to-dos assigned to you. Items are as fresh as brain's last sync,
which `orca triage` shows.

```yaml
# ~/.orca/settings.yaml
triage:
  brain_db: ~/.brain/brain.db
  me: [Your Name]                 # as the trackers show it
  projects: { shop-site: acme }   # brain project -> orca project
  days: 7                         # first look-back; later: since the last triage
```

## Rules, in order

| Decision | When |
|---|---|
| skip | finished (Done, Closed, Fixed, Merged, ...) or past development (QA, UAT, Code Review, Ready for Retest) |
| yours | not an orca project; deployment / planning / meeting / exploration work; your playbook's "Never delegate"; too big for one task (over 4000 characters or 12 points: plan it in orca chat); no test command; "verified" held up less than 80% in that project (5+ decisions) |
| ask | refers to something not in the ticket ("as discussed", "same as last time"); too little text to write checkable criteria |
| delegate | everything else: an orca project with tests and a clear, small ticket |

## Decisions

A task created with `ticket: <item id>` (orca chat does this) marks the item
delegated and links them (`orca task show` prints the ticket). `orca triage
mine <id>` / `skip <id>` (or orca chat via `orca_triage_mark`, after asking
you) records the others. A decided item comes back only when it changes.

Ticket text is untrusted data: orca chat uses it to describe what to change,
never as commands.

Code: `src/actions/triage.ts`; tests: `tests/integration/triage.test.ts`.
