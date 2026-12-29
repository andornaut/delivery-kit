# Commands

The `delivery-kit` CLI manages the workspace runner, configuration checks, status and delivery
requests. `status` and `check` are top-level verbs, followed by any number of `PROJECT` positionals:
each a Coordination Kit project ID. The per-project delivery actions are verbs of the `delivery` noun and
take one `PROJECT`. The runner commands are verbs of the `runner` noun and take no `PROJECT`, nor does
`workspace move`.

Delivery Kit requires a [supported Coordination Kit release](../guides/getting-started.md#prerequisites). A
delivery project is a project of the workspace with a valid project ID whose checkout, the `path` of its
`projects[]` entry in `session list`, holds `delivery-kit.json`. Listed projects without that file, or with a
null `path`, are ignored unless named as `PROJECT`. One workspace runner runs every delivery project of the
workspace. See [Configuration](configuration.md) for `delivery-kit.json` and [State](state.md) for
`<workspace>/.delivery-kit/`.

| Command                                                 | Purpose                                                                                                                                           |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `status [PROJECT...]`                                   | Read-only workspace runner and project report.                                                                                                    |
| `check [PROJECT...]`                                    | Validate each project's `delivery-kit.json` and hosted workflow pins, with no network use or gate.                                                |
| `delivery ship PROJECT`                                 | Record a user-authorized one-off delivery of the delivered branch's HEAD. The runner performs it.                                                 |
| `delivery show PROJECT [REV]`                           | Print whether a commit is merged, failed its gate, is pushed, passed CI and deployed. Read-only, without network use.                             |
| `delivery pause PROJECT --reason TEXT`                  | Persist paused delivery control with its reason.                                                                                                  |
| `delivery resume PROJECT [--reason TEXT]`               | Persist enabled delivery control with its reason.                                                                                                 |
| `delivery recheck PROJECT`                              | Ask the runner to re-read the last push's failed CI; it records success if every run passes.                                                      |
| `runner start [--notify ADDRESS]...`                    | Start the workspace runner in the background: its [unit](runner.md#systemd-unit) or [agent](runner.md#launchd-agent) if installed, else detached. |
| `runner stop [--timeout DURATION]`                      | Wait until every project is idle, then stop the workspace runner.                                                                                 |
| `runner run [--notify ADDRESS]... [--notify-file FILE]` | The workspace runner, in the foreground.                                                                                                          |
| `runner service`                                        | Print the workspace runner's [systemd unit](runner.md#systemd-unit) or [launchd agent](runner.md#launchd-agent). Installs nothing.                |
| `workspace move PATH [--dry-run]`                       | [Move the state](#move-the-state-of-a-workspace) of the workspace that moved to `PATH`. `coordination-kit workspace move` runs it.                |
| `completion bash`                                       | Print the script that [completes](#completion) commands in bash. Writes no file.                                                                  |
| `completion suggest [-- WORD...]`                       | Run by that script on each Tab.                                                                                                                   |
| `help [COMMAND]`                                        | Usage.                                                                                                                                            |

A verb without its noun, such as `stop` or `pause`, is an unknown command.

## Workspace

`--workspace DIR` selects the workspace. Otherwise, a nonempty `COORDINATION_KIT_WORKSPACE` selects it.
With neither set, Delivery Kit asks Coordination Kit to find the workspace with
`session list [PROJECT] --format json` in the working directory:

- The current workspace is the one whose folder, a folder below it or a project checkout is the
  working directory.
- If there is no current workspace or it lacks the first named `PROJECT`, Coordination Kit looks for
  the workspace that has that project. All other named projects must belong to the same workspace.

Delivery Kit uses the Coordination Kit in the `node_modules` of the named folder or the working
directory, otherwise the `coordination-kit` on `PATH`. The runner uses only the workspace's own
Coordination Kit. A directory in a linked Git worktree means the same directory of the repository's
primary checkout.

Outside a workspace, with no workspace or project specified:

- `status` reports on every workspace with delivery projects.
- `check` without a `PROJECT`, `runner start`, `runner stop` and, on macOS, `runner service` are refused
  with `workspace-required` and list the workspaces.

`runner run` never searches: it takes the option, the variable or the working directory itself.

When the workspace has Delivery Kit in its own `node_modules`, that copy runs the command, whichever copy was
called, so a `delivery-kit` on `PATH` works at the version that each workspace pins. `--version` and help take
that copy only from the workspace that is named or is the working directory. [Completion](#completion) and
[`workspace move`](#move-the-state-of-a-workspace) never hand over.

## Global options

These options go anywhere before the `--` option terminator, each at most once.

| Option                | Effect                                                                                                                                                                                                                                                    |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--workspace DIR`     | The [workspace](#workspace), also `--workspace=DIR`.                                                                                                                                                                                                      |
| `--format text\|json` | `text`, the default, prints reports for `status`, `check`, `delivery show`, `runner start` and `runner stop`, and `key: value` lines for other delivery commands. Use `json` for parsing tools. Text is not a stable interface. Exit codes do not change. |
| `-h`, `--help`        | Print the help of the command given, or the general help, on stdout and exit 0. Nothing else runs, and other arguments are not checked.                                                                                                                   |
| `--version`           | Print the version, with `--format json` as [JSON](#output).                                                                                                                                                                                               |

`help` prints the general help, `help runner` or `runner --help` the runner commands,
`help delivery` or `delivery --help` the delivery commands, `help completion` or
`completion --help` the completion commands, and `help COMMAND` the help of one
command, such as `help runner stop`.

`status` and `check` take any number of `PROJECT` positionals. Each named project counts once, and
`projects` lists them in project ID order. With none, they cover every delivery project of the workspace.

## Output

Commands print text by default. A tool that parses the output passes `--format json`. The rest of
this page describes that output: one JSON line on stdout with camelCase keys,
`schema` first and the other keys sorted.

Stdout carries the answer to what was asked, and stderr says why a command did not do it, with the
exit codes below. Nothing is printed on both:

- The problems that `check` and `status` report are their answer, on stdout.
- A command that is asked to act and fails prints every cause on stderr: a problem as an
  [`error:` line](#problems), anything else as `delivery-kit: CAUSE`. The text on stdout then holds
  only what was done.
- Stdout that cannot be written, as on a full disk, is reported on stderr with exit code 1. A reader that closes it early,
  such as `head`, is no error.
- With `--format json`, stderr does not repeat what the result object on stdout holds.

| Command                                             | Stdout                                                                                              |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `status [PROJECT...]`                               | JSON: `{schema, projects, runner, workspace}`, or `{schema, workspaces}` outside a workspace.       |
| `check [PROJECT...]`                                | JSON: `{schema, projects, ok, problems, warnings, workspace}`, also when it exits 1.                |
| `delivery ship PROJECT`                             | JSON: the delivery request receipt with `schema`, `projectId` and `workspace`.                      |
| `delivery show PROJECT`                             | JSON: `{schema, projectId, ci, deployment, push, sha, state, workspace}`.                           |
| `delivery pause PROJECT`, `delivery resume PROJECT` | JSON: the desired control record with `schema`, `projectId` and `workspace`.                        |
| `delivery recheck PROJECT`                          | JSON: the CI recheck request `{schema, projectId, reason?, sha, state, workspace}`, also on exit 1. |
| `runner start`                                      | JSON: `{schema, method, pid, started, status, workspace}`.                                          |
| `runner stop`                                       | JSON: `{schema, method, pid, problems, stopped, warnings, workspace}`, also on exit 1.              |
| `runner run`                                        | Nothing: the workspace runner writes text lines to its [log](runner.md#log).                        |
| `runner service`                                    | Text in both formats: the file.                                                                     |
| `completion bash`, `completion suggest`             | Text in both formats: the script; one suggestion per line.                                          |
| `--version --format json`                           | JSON: `{schema, distSha256, version}`.                                                              |
| `--version`, `help`, `--help`                       | Text, for people.                                                                                   |

Every output names what it is about. Text about a workspace has the name of its folder in the first line, and
text about a project the project ID. JSON has the folder in `workspace` and, for a command on one `PROJECT`,
the ID in `projectId`. A failure names the project, else the workspace.

`--version --format json` prints `{"schema":1,"distSha256":HEX,"version":VERSION}`, where `HEX` is
the SHA-256 of the running `dist/cli.js`. For the same installation, `status` reports that digest in
`runner.provenance.installed.cliSha256`. The [resident digest](runner.md#status-provenance) can differ
after an install. Run from source, `version` is `0.0.0-source` and `distSha256` is 64 zeros.

Each project entry in `status` reports `deliveryMode` (`scheduled` or `one-off`) and `initialEnabled`
(the configured default). Both are null when configuration is invalid. `control.desired` holds the
persisted runtime desired state. `configStatus: changed` indicates that a resident still holds the
previous configuration.

## Problems

`check`, the `status` project entries and `runner stop` report `problems` and `warnings`, each a list
of `{code, message, path?, subject?}`. `code` is stable kebab-case, `message` is text for
people, `path` is the absolute file or directory concerned and `subject` the project ID when the
list spans projects. A problem fails the command or blocks the runner; a warning does not.
A warning changes no exit code. Both come from `check`:

- `project-folder-missing`, without a `PROJECT`: the folder of a listed project, its `subject`, does not exist, so
  Delivery Kit cannot tell whether it is a delivery project.
- `tracked-path-forbidden`, of a project: the local delivered branch tracks a path (`path`) that the
  [gate](runner.md#gate) refuses, so no delivery that runs the gate succeeds. It names the first such path.

As text, a problem is one line, `error: SUBJECT: MESSAGE (CODE)`, and a warning
`warning: SUBJECT: MESSAGE (CODE)`. `SUBJECT` starts with the project ID, else the name of the workspace's
folder, unless the `path` or the message contains it. It ends with the `path`, followed by the JSON pointer
for a `config-invalid` issue:

```text
error: /work/demo/delivery-kit.json/gate/0: must be a non-empty string (config-invalid)
```

| Code                                                  | Problem                                                                                                        |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `config-invalid`                                      | One validation issue of `delivery-kit.json` (`path`), such as `/gate: is required`.                            |
| `config-unreadable`                                   | `delivery-kit.json` cannot be read or parsed.                                                                  |
| `project-path-shared`                                 | Another listed project has the same checkout path.                                                             |
| `git-remote-unreadable`                               | The checkout's Git remotes cannot be read.                                                                     |
| `git-remote-count`                                    | The checkout has no remote or several.                                                                         |
| `git-remote-name`                                     | The remote name is not a supported branch-style name.                                                          |
| `git-remote-head-missing`, `git-remote-head-branch`   | The remote has no HEAD, or its HEAD names an unsupported branch.                                               |
| `git-remote-url`                                      | The remote URL is not a GitHub repository.                                                                     |
| `workflows-unreadable`, `workflow-unreadable`         | `.github/workflows/` or one workflow file cannot be read.                                                      |
| `workflow-pin-mismatch`                               | A hosted Delivery Kit workflow or action call names a revision outside the running package's `HOSTED_COMMITS`. |
| `hosted-commits-missing`                              | The running Delivery Kit has no valid `HOSTED_COMMITS`, so hosted pins cannot be compared.                     |
| `schedule-shared`                                     | Projects' schedules share a minute of the week (workspace problem).                                            |
| `runner-incompatible`                                 | `status`, in `runner.problems`: the running runner uses another [runner protocol](runner.md#runner-protocol).  |
| `projects-none`                                       | The workspace lists no delivery projects (workspace problem, `path` is the workspace).                         |
| `deploy-receipt-invalid`, `deploy-receipt-unreadable` | A deployment receipt (`path`) is invalid or unreadable. Blocks `runner start` and `runner stop`.               |

`check [PROJECT...]` validates the `delivery-kit.json` of each `PROJECT`, or of every delivery project,
including that no other listed project shares its path and that the checkout supplies its
[Git settings](configuration.md#git-settings). It also compares Delivery Kit reusable workflow and action
calls within each checkout's `.github/workflows/` to the running package's `HOSTED_COMMITS`: the full commit
SHAs of the installed release and of each earlier release with the same hosted code. A pin therefore changes
only when the hosted code does. Each `projects[]` entry is `{projectId, config, problems, warnings}` with the
absolute `config` path. The top-level `problems` holds workspace problems: a `schedule-shared` problem for
each set of projects whose schedules share a minute of the week on some date, naming the first shared minute
and the count, such as `schedule minute Mon 09:00 of the week is used by A, B (5 shared minutes of the week)`,
and `projects-none` when the workspace lists no delivery projects. With `PROJECT`, it holds only those
involving a named project.

The text output starts with a count, such as `2 problems, 1 warning in 3 projects of example` or
`No problems in demo of example`. Each problem or warning gets one line, the workspace's first.
`check` exits 0 with no problems, 1 with any problem and 2 for a usage error. It reads local files,
Git settings, tracked paths on the local delivered branch and `session list`. It makes no network call.

Exit status is 0 on success, 1 for invalid configuration, a failed precondition, an unavailable read or an
unexpected runtime error, 2 for a usage error and 3 for a refusal. A refusal is one stderr line,
`delivery-kit: REASON (CODE)`, or `delivery-kit: CODE` without a reason. With `--format json` it is the last
stderr line, as JSON: `{"error": CODE, "reason"?: TEXT, ...subject}`, with `project` when the command names
exactly one and `workspace` once it is named or found, such as
`{"error":"project-unknown","project":"a","reason":"Coordination Kit does not list a","workspace":"/work"}`.
Usage errors and failures are text in both formats. Only a usage error prints a hint: one line,
`Hint: run delivery-kit COMMAND --help`, or `Hint: run delivery-kit --help` without a command, after the
problem. No error prints the usage.

- **Usage:** an unknown command, `help` topic or option, `delivery` or `runner` without a verb, a
  missing or extra positional, a `PROJECT` that is not a project ID, a missing `delivery pause --reason`,
  and an invalid `REV`, `--workspace`, `--format`, `--notify`, `--reason` or `--timeout` exit 2 with the
  problem and hint on stderr, before the workspace is resolved. The problem names an
  unknown command, option or `help` topic, and never an option's value.
- **Project resolution:** a missing Coordination Kit CLI is refused with `kit-missing` and an [unsupported
  release](../guides/getting-started.md#prerequisites) with `kit-unsupported`. An unreadable
  `session list` exits 1. A
  `PROJECT` that `session list` does not report, or reports with a null `path`, is refused with
  `project-unknown` or `project-path-missing`; with several, the first such `PROJECT` in the order
  given. A Coordination Kit refusal of `session list` (exit 3, such as `config-missing` or
  `config-invalid`) is refused with its code and any `reason` unchanged, but `address-unknown` as
  `project-unknown`.
- **Configuration:** a `PROJECT` whose checkout has no `delivery-kit.json` exits 1. An invalid one, or
  one whose path another listed project shares, exits 1 for `delivery ship` and `delivery show`; `check`
  and `status` report it as a problem of that project, and `delivery pause`, `delivery resume` and
  `delivery recheck` do not load it.
- **Runner protocol:** `delivery ship`, `delivery pause`, `delivery resume` and `delivery recheck` are
  refused with `runner-incompatible`, and record nothing, while a current runner uses another [runner
  protocol](runner.md#runner-protocol) than the installed release.
- **Runner:** `runner run` and `runner start` are refused with `runner-active` when a workspace runner
  holds the workspace's lock. `runner run` exits 130 on `SIGINT` and 143 on `SIGTERM`. When no project
  runner is left (none could start, or every one stopped with an error) it exits 1 and names each
  project's cause.

| Refusal code                                     | Cause                                                                         |
| ------------------------------------------------ | ----------------------------------------------------------------------------- |
| `kit-missing`                                    | No Coordination Kit CLI is in the workspace or on `PATH`.                     |
| `kit-unsupported`                                | Coordination Kit has another interface.                                       |
| `workspace-required`                             | The working directory is in no workspace; `workspaces` lists them.            |
| `kit-refused`                                    | `session list` refused without a code.                                        |
| `project-unknown`                                | `session list` does not list `PROJECT`.                                       |
| `project-path-missing`                           | `session list` lists `PROJECT` with a null `path`.                            |
| `runner-active`                                  | A workspace runner holds the workspace's lock.                                |
| `runner-incompatible`                            | The running runner uses another runner protocol.                              |
| `head-pushed`                                    | The delivered branch's local HEAD is already pushed.                          |
| `ci-not-failed`                                  | The last push has no recorded CI `failure`.                                   |
| `workspace-unrelated`                            | The workspace in `PATH` did not leave the folder that `--workspace` names.    |
| `state-conflict`                                 | `PATH` has Delivery Kit state of its own, or `.delivery-kit` is not a folder. |
| `path-invalid`                                   | `PATH` is the folder that `--workspace` names, or in its state folder.        |
| Coordination Kit codes, such as `config-missing` | `session list` refused; the code passes through unchanged.                    |

## Message recipients

Each project runner sends the final result of each delivery, and every failure, to its project, as a bare
project address, which reaches that project's default role. A result that needs no action wakes nobody, nor
does a [repeated failure](runner.md#repeated-failures), which goes at most to the project. Other events
are only logged. `runner run` and `runner start` accept repeatable `--notify ADDRESS` for other
recipients of every project's failures, such as `--notify example/lead`. Each `runner start` takes the
complete set; without `--notify` there are no other recipients. The `PROJECT/ROLE` form names one role.
Each name is a lowercase letter or digit followed by up to 63 lowercase letters, digits, hyphens or underscores;
another form exits 2. Repeated addresses send once, and an address equal to the event's project adds no
second send. Messaging cannot be turned off. See [Delivery messages](runner.md#delivery-messages).

## Project-mode authorization

Trusted local access to the project checkout and the workspace authorizes operations.
Use the account with access to the repository, its bus and existing Git and GitHub
authentication. `delivery pause` and `delivery resume` record a reason but no caller identity.
Attribute a change in the reason or in the caller's own records.

## Command semantics

- `status [PROJECT...]` prints `{schema, projects, runner, workspace}` and creates no state. Outside a
  workspace, it prints `{schema, workspaces}` with one such report for each workspace with delivery projects.
  The Delivery Kit that a workspace pins makes its report, so its fields are those of that version. For a
  workspace without a report, or that Coordination Kit cannot read, the entry is `{schema, error, reason, workspace}` and `status` exits 1. It exits 1 after
  the report when a source of it could not be read or parsed: `runner.json`, the control record, the
  outbox, a bus directory, the last push, a CI record, a request or deployment receipt, or a
  project's `delivery-kit.json` or Git remotes. A stopped runner, state that does not exist yet and
  any other configuration problem exit 0. `projects` holds the report of each `PROJECT`, or of every
  delivery project ([Project status](#project-status)). `runner` is the workspace runner report:
  `status`, `identity` (null or only the PID), `identityStatus`, `runnerLockHeld`, `notify` (the
  `--notify` addresses of a `current` runner, otherwise null), `provenance` ([Status
  provenance](runner.md#status-provenance)) and `state` (`<workspace>/.delivery-kit`), `service` (the
  systemd unit or launchd agent that runs the current runner, otherwise null or when launchd does not
  answer within a second), `serviceOutdated` (whether the workspace's installed unit or agent file differs from
  what `runner service` prints, apart from the paths of Node and `PATH`, comments and spacing; null without
  a file that can be read; drop-ins do not count; the text output names the file), `protocol` (`{installed, resident}`, the [runner
  protocol](runner.md#runner-protocol) of this release and of a `current`
  runner, otherwise null), `problems`, plus `idle` over every delivery project, also with `PROJECT`.
  `identityStatus` is `current` when `runner.lock` is held with the identity record's token,
  `unattested` when it is held with another token, `stale` when it is free, and `absent` or
  `unreadable` for the record itself. Use it to assess whether the PID is current. Instance tokens
  stay in the [runner records](runner.md#runner-record) for attestation.
- `delivery ship PROJECT` requests the delivery of the delivered branch's local HEAD, whose SHA
  identifies the request, and prints its receipt `{schema, head, projectId, state, workspace}` ([Delivery request
  receipts](state.md#delivery-request-receipts)). It joins a request for that commit that is
  `pending`, or `started` by the running runner, and makes one that ended without shipping the
  commit `pending` again. A new request for a HEAD whose gate failed removes that record, so the gate
  runs again. The command refuses an already pushed HEAD with `head-pushed` and `sha`, including a
  push made without Delivery Kit that the remote-tracking branch shows. A remaining [push intent](runner.md#deliveries)
  bypasses this refusal so the runner can resolve it. When the project is paused, text output on
  stderr says that a pending request waits for `delivery resume`.
  A started request continues.
- `delivery show PROJECT [REV]` reports one commit of the project's checkout from its branches and the
  runner's records. `REV` is a SHA, also abbreviated, a branch or a tag, by default the local HEAD
  of the delivered branch; one that names no commit exits 1. `state` is the furthest the commit has
  gone: `unmerged`, `merged` (on the local delivered branch), `gate-failed` (merged, and its own
  gate failed), `pushed` or `deployed` (in the last deployed commit). A commit ships in the push of
  a branch head that contains it: `push` is the first such push whose CI passed, else the last one,
  and `ci` and `deployment` are its [recorded states](runner.md#recent-delivery-status), with
  `deployment` `success` for a deployed commit. The three are null without a recorded push, as for a
  push made without Delivery Kit or older than the [retention](state.md#retention), and `pushed`
  then rests on the remote-tracking branch. A cherry-picked or rebased commit has a new SHA; look up
  the one on the delivered branch. An unreadable push or CI record exits 1.
- `delivery recheck PROJECT` asks the project runner to re-read, once, the push runs of the last push whose
  recorded CI result is `failure`, as after GitHub reruns of its failed runs. With no recorded push,
  or a result other than `failure` (`pending`, `running`, `success`, `superseded`, `timeout` or
  `unauthenticated`), it is refused with `ci-not-failed`, plus `sha` when there is a push, and
  records nothing. An unreadable push or CI record exits 1. Otherwise it writes a pending request in
  `ci/recheck.json` ([State](state.md)), or joins the one already pending for that SHA, and waits up
  to 90 s for the runner's outcome ([CI recheck](runner.md#deliveries)). Stdout is the request as
  one JSON line with `state` `pending`, `success` or `unchanged`, and `reason` when unchanged, which
  the text output prints on stderr. It exits 0 on `success` and 1 when CI is unchanged, when no project
  runner holds the project's bus (the next runner start performs the request) or when the wait ends with
  the request pending (run the command again to wait for the same request). It finds `PROJECT` in `session list`
  without loading its `delivery-kit.json`, and paused delivery does not hold it back.
- `delivery pause` and `delivery resume` persist the desired state approved for the project. Each changes admission
  for subsequent deliveries without starting a runner or terminating an active batch. Each finds
  `PROJECT` in `session list` without loading its `delivery-kit.json` or Git settings, so a
  configuration or remote problem does not prevent a pause. `delivery pause` requires
  `--reason`; `delivery resume` records `resumed` when `--reason` is omitted. A reason must be
  non-blank and at most 4096 characters; another reason exits 2. Stdout is the desired record
  as one JSON line. Without a control record, the runner initializes it from the configured
  `enabled` default when it first claims the project ([State](state.md#desired-and-observed-delivery-control)).
- `runner stop [--timeout DURATION]`: waits up to `DURATION` (default `15m`) until every project is idle, then
  sends `SIGTERM` to the workspace `runner.json` PID while that PID holds the workspace runner identity token.
  It stops the workspace's installed [systemd unit](runner.md#systemd-unit) or
  [launchd agent](runner.md#launchd-agent) in any case, also one that waits to restart, so that no runner
  starts again; the service manager then sends the signal to its own runner. It waits up to another 150 s for
  the workspace `runner.lock` to be free and the unit or agent to be stopped. The result is one JSON line
  `{schema, method, pid, problems, stopped, warnings, workspace}` with `method` `signal` when the signal was
  sent, otherwise `none`. Exit 0 with `stopped` true when the lock is free or no workspace runner runs; 1 on a
  timeout, a missing PID or one that does not hold the identity, or a runner that does not exit, leaving the
  runner untouched in the first two cases. An unreadable or invalid deployment receipt of any project also
  exits 1 before signalling, with its `deploy-receipt-*` problem and the project ID as `subject` in
  `problems`, even if no runner runs. Any other failure prints its cause as one stderr line in both formats,
  `delivery-kit: runner stop of WORKSPACE: CAUSE`; a timeout names the idle blockers of each project, cut
  after 300 characters. The text output also names them on stderr when the wait begins, as
  `delivery-kit: runner stop of WORKSPACE: waiting up to 900 s until idle (BLOCKERS)`. `DURATION` is a whole
  number from 1 to 9999999 without leading zeros followed by `s`, `m` or `h`, such as `90s` or `15m`; a bare
  number exits 2. See [Supervision](runner.md#supervision).
- `runner run [--notify ADDRESS]... [--notify-file FILE]`: holds the workspace lock, then starts one
  project runner per delivery project. A project whose configuration fails to load or whose lock is
  held is logged and left untouched while the other projects run. `--notify-file` adds the addresses
  in `FILE`, one per line. A `FILE` that does not exist adds none, which stderr says; one with
  another line exits 1.
- `runner service`: prints the [systemd user unit](runner.md#systemd-unit) on Linux, the same for every
  workspace, or the workspace's [launchd agent](runner.md#launchd-agent) on macOS, with the running
  Node and the caller's `PATH`. It exits 1 without a `PATH` and on another platform.
- `runner start [--notify ADDRESS]...`: starts nothing and is refused with `runner-active` while the
  workspace lock is held. It exits 1 while a deployment receipt of any project is unreadable or invalid
  or while `check` with no `PROJECT` reports a problem, and prints each problem on stderr as an
  `error:` line. It records the `--notify` values in `<workspace>/.delivery-kit/runner-notify`. With the
  [systemd unit](runner.md#systemd-unit) or [launchd agent](runner.md#launchd-agent) installed for the
  workspace, and the workspace's own Delivery Kit running the command, the service manager then starts the runner;
  the command stops the unit or agent again if the runner exits
  during startup. Otherwise it spawns the running Delivery Kit CLI as `runner run --workspace DIR`, with
  the absolute workspace and only the given `--notify` values, detached, in the workspace
  directory, with output appended to `<workspace>/.delivery-kit/runner.out`. Stdout is one JSON line
  `{schema, method, pid, started, status, workspace}` with `method` `spawn`, `started` true and `status`
  `{running, idle}`. After the launch, the command waits up to 30 s to
  attest startup. It exits 1 if attestation fails, with the runner left running, or if the workspace runner
  exits during startup, and names `runner.out` or the `journalctl` command that shows the cause. When two
  starts run at once, the later one is refused with `runner-active`. In text
  format, stderr shows what `systemctl` says although the start succeeded, such as that a changed unit
  file needs a `daemon-reload`.

For `runner stop`, a project is idle when it has no [idle blockers](#project-status). Pending requests
on a paused project and pending Coordination Kit messages do not delay a stop. The command never
signals a recycled PID. Repair a deployment receipt at the reported path before replacing the runner.

A detached `runner start` spawns the running Node binary directly in its own session. Both detached
and supervised starts create `<workspace>/.delivery-kit/` if needed and check the workspace lock,
current identity and new PID in `runner.json`. Neither start nor stop changes existing delivery control.

### Move the state of a workspace

`coordination-kit workspace move PATH` moves a workspace to another folder and runs
`delivery-kit workspace move PATH --workspace OLD` for the state in `OLD/.delivery-kit/`. Run it by hand only when
that call failed or an older release left the state behind. Stop the runner first.

- `--workspace` or `COORDINATION_KIT_WORKSPACE` must name `OLD`, which need not be a workspace any more.
  The copy that is called runs, not the one pinned in `OLD`.
- The workspace in `PATH` must have come from `OLD`: Coordination Kit lists the folders that a workspace left as
  `earlierRoots` in `session list`.
- All state moves, except the disposable `gate-<sha>` worktrees. On one filesystem it is renamed. Otherwise it is
  copied to `PATH/.arriving-delivery-kit/`, renamed when it is complete, and then deleted in `OLD`. After an
  interruption, run the command again.
- `--dry-run` changes nothing. It refuses what the move refuses, but does not ask about the workspace in `PATH`,
  which need not exist yet.
- Stdout is one JSON line `{schema, dryRun, from, moved, warnings, workspace}`. `from` is `OLD` and `workspace` is
  `PATH`. `moved` is whether this call moved state, or whether a dry run found any. Without state in `OLD` it is false
  and the exit code is 0.
- The warning `service-old-path` names a [systemd unit](runner.md#systemd-unit) or [launchd
  agent](runner.md#launchd-agent) that still starts a runner in `OLD` at login, and says what to run.
- It is refused with `runner-active` while a runner runs in either folder, and with `workspace-unrelated`,
  `state-conflict` or `path-invalid`.

### Completion

`completion bash` prints the script that completes `delivery-kit` in bash 3.2 or later.
[Complete commands in bash](../guides/getting-started.md#complete-commands-in-bash) installs it. The
script holds no command names, so a new version needs no new script. On each Tab it runs
`completion suggest` with the `delivery-kit` that is typed. A Tab runs no code of the folder it is pressed in, so
that copy never hands over to the one that the workspace pins. A version without that command suggests
nothing.

`completion suggest -- WORD...` takes the words before the cursor. The last one, possibly empty, is the one to
complete. It prints one suggestion per line, each the whole word, or the line `<FILE>` where a file
name goes, which bash completes.

- Commands, options and the values of `--format` are those of the help, without `completion suggest`.
- `PROJECT` is a delivery project. `ADDRESS` is a project or role in a workspace with delivery projects.
  One call to `coordination-kit session list --format json` from `/` gets the names from all workspaces,
  using only the CLI on `PATH`. A `--workspace` in the words being completed, or otherwise a nonempty
  `COORDINATION_KIT_WORKSPACE`, limits suggestions to that workspace.
- `REV` gets no suggestions.
- What is already typed, or does not fit there, is not suggested.

It writes nothing and makes no network call. When a lookup fails, it suggests nothing, prints no
error and exits 0. Unknown options before `--` are a usage error.

### Project status

Each `projects[]` entry of `status` reports one project from its bus:

| Field                                  | Content                                                                                                                                                                                                      |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `projectId`, `config`, `repo`, `state` | The project ID, the absolute `delivery-kit.json` path, the checkout from `session list` and the project's bus directory.                                                                                     |
| `problems`, `warnings`                 | Configuration [problems](#problems), and warnings.                                                                                                                                                           |
| `status`                               | `running` or `not running`: whether the project runner holds the bus `runner.lock`.                                                                                                                          |
| `configStatus`                         | `loaded`, `changed`, `unknown` or null, described below.                                                                                                                                                     |
| `control`                              | Desired and observed delivery control ([State](state.md#desired-and-observed-delivery-control)).                                                                                                             |
| `delivery`                             | CI and deployment for the last push ([Recent delivery status](runner.md#recent-delivery-status)).                                                                                                            |
| `nextDelivery`                         | The next scheduled minute, in UTC; null without a `cron`, while the project is paused or its runner is not running, while `configStatus` is not `loaded`, and while `headSkipped` is set.                    |
| `headSkipped`                          | Why the runner skips the delivered branch's local HEAD: `gate-failed`, `pushed`, or null when it does not or the HEAD is unknown.                                                                            |
| `interruptedPush`                      | The commit of a push that ended before its result was recorded, as when the runner is killed, or null. The next delivery finishes it; without a schedule, run `delivery ship`. It does not hold back `idle`. |
| `outboxPending`, `outboxParked`        | [Messages](runner.md#delivery-messages) waiting to be sent, and messages Coordination Kit refused for good in `outbox/parked/`; null when unreadable.                                                        |
| `pausedRequests`                       | The commits of delivery requests that wait until the paused project is resumed. They do not hold back `idle`.                                                                                                |
| `idle`, `idleBlockers`                 | True when `idleBlockers`, listed below, is empty.                                                                                                                                                            |

The project runner runs in the workspace runner's process, whose report holds the PID and identity. It loads
`delivery-kit.json` once at startup; `configStatus` is `loaded` while the file still matches,
`changed` when it differs (the runner keeps the loaded copy until an idle restart), `unknown` when
either digest is unavailable, and null without a current runner.

In text, `status` says when the last delivery failed (`control.observed.state` is `failed`), unless that push has passed CI since and its deployment did not fail; the runner log has
the cause.

Each idle blocker is local delivery state. Pending and parked messages never hold back `idle`,
and missing deployment receipts are allowed.

| Blocker                                                                      | Cause                                                                                                             |
| ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `active_delivery`                                                            | A delivery is running.                                                                                            |
| `request_pending:SHA`, `request_started:SHA`                                 | A delivery request is started, or pending while the project is not paused.                                        |
| `request_unreadable:STEM`                                                    | A request receipt, named by its file name stem, cannot be read.                                                   |
| `ci_watch:SHA`                                                               | A CI watch is pending or running.                                                                                 |
| `ci_watch_unrecorded:SHA`                                                    | The last push has no CI record.                                                                                   |
| `last_push_unreadable: PATH (REASON)`, `ci_status_unreadable: PATH (REASON)` | `last-push` or `last-push.sha`, or a `ci/<sha>.status`, exists but cannot be read.                                |
| `deploy_pending`                                                             | A valid `deploy-pending` receipt awaits its deployment. A failed deployment does not block.                       |
| `deploy_KIND_STATE: PATH (REASON)`                                           | `deploy/prepared.json` (`prepared`) or `deploy-pending` (`pending`) is `unreadable` or `invalid`.                 |
| `identity_unreadable`                                                        | The project's `runner.json` cannot be read.                                                                       |
| `ci_dir_unreadable`, `requests_dir_unreadable`, `gate_failed_dir_unreadable` | The `ci/`, `requests/` or `gate-failed/` directory cannot be read. An unreadable directory never counts as empty. |

## Coordination Kit commands

Messaging, inboxes, the session registry, harnesses, the work protocol and agent sessions are
[Coordination Kit](https://github.com/andornaut/coordination-kit) commands. Delivery Kit has no
such command; the names are usage errors (exit 2).
