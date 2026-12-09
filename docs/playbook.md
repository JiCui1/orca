# The playbook

How you work on a project, in your words, so orca and its agents work the
way you do. One file per project, `~/.orca/projects/<name>.playbook.md`,
outside the repository (agents can't change it). Markdown, four sections;
lines inside `<!-- -->` are ignored.

| Section | Read by | Use |
|---|---|---|
| `## How I work here` | orca chat | branches, commit style, what you check before pushing |
| `## Agents must` | agents, the reviewer, orca chat | rules for the code ("use the Money helper") |
| `## Never delegate` | the spec check, orca chat | paths in backticks are **refused** when a task's scope or named files reach them; other entries **warn** when all their words appear in the task |
| `## Lessons` | agents, the reviewer, orca chat | learned from your rejections and edits |

Agents get "Agents must" and "Lessons" in their prompt, after orca's own
rules (which they never override). The reviewer reports each rule the change
breaks as a concern. orca chat sees the whole playbook when planning and
never plans a task in a "Never delegate" area.

## Draft

`orca playbook draft <project>` writes a first draft from the repository's
history, without a model: branch prefixes in use, commit message style
(ticket first / conventional / plain, from the last 200 commits), the test
command, where tests live and their framework. It never overwrites: if you
already have a playbook, the draft goes to `<name>.playbook.draft.md`.

## Lessons

When you reject a task (your feedback) or accept it after changing it
yourself (the files you changed), orca proposes a lesson. Nothing reaches
the playbook until you accept it:

```bash
orca playbook lessons                 # what's waiting
orca playbook accept L3 -t "Extend existing validation rules; never write parallel ones"
orca playbook dismiss L4
orca playbook show <project>          # the playbook + waiting lessons
```

orca chat can show the playbook and waiting lessons (`orca_playbook`,
read-only) and help you word one; accepting stays a human command.

Code: `src/config/playbook.ts`, `src/actions/playbook.ts`; tests:
`tests/integration/playbook.test.ts`.
