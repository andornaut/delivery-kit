# Work items

Work that gets its own branch, goes to another agent or must survive a restart is one file,
`docs/work/<id>.md`, whether or not it is approved. A small fix needs none. The file records scope
and milestones; live progress (assignment, blocks and acceptance) stays in the Coordination Kit store. Browse the files
in this directory by request ID or return to the [documentation index](../README.md).

Read the [summaries](../summaries/README.md) first: they state what holds now, by topic. A work file that
closed later wins over them, and one that is not closed is planned work. Whoever changes a rule updates
its summary in the same change.

| Front matter | Content                                                                  |
| ------------ | ------------------------------------------------------------------------ |
| `id`         | `dk-` and a zero-padded sequence (`dk-0001`), allocated in filing order. |
| `title`      | A short imperative title.                                                |
| `status`     | `proposed`, `approved`, `declined`, `done`, `cancelled` or `superseded`. |
| `approved`   | A short approval reference, such as `user, 2026-11-18`.                  |
| `related`    | A list of related work IDs.                                              |
| `supersedes` | The ID of the item this one replaces; omitted otherwise.                 |

The sections are Scope, Criteria, Decisions and Outcome. Decisions and Outcome state what was
decided or delivered, and why, in a line or two each.

- Only `main` edits approved scope. Approval commits the work-file stub on `main`, and that
  commit allocates the ID.
- Workers edit only their own work file and the design prose that ships with their feature.
  The integration commit sets `status: done`. A release tag identifies a release revision.
  Record publication, consumer adoption and deployment with their own evidence.
- A changed or reverted decision is a new work item with `supersedes`. A finished item's outcome
  is never rewritten.
- Work files are public: no session IDs, hostnames, local home-directory paths or quoted
  conversation, only short approval references.
- A non-empty diff confined to `docs/` runs CI classification, lint and the separate attribution
  workflow, with build, test, contract and package skipped
  ([checks](../summaries/package-source-structure-and-checks.md)).
- Work files are not part of the npm package.
- The [summaries](../summaries/README.md) replace the oldest closed work files, which Git history
  keeps. Read them first. Where a summary and a remaining work file differ, the work file wins.
