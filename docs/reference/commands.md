# Commands

Run `delivery-kit help` to list commands or `delivery-kit help runner stop` for one command.
Use the full command name. A verb on its own, such as `stop` or `pause`, is unknown.

## Find a task

| To                                                                                                                 | Run after `delivery-kit`                                |
| ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------- |
| [Read the runner and project reports](../guides/operations.md#read-the-state)                                      | `status [PROJECT...]`                                   |
| [Check configuration and hosted workflow pins](#problems) without running the gate or using the network            | `check [PROJECT...]`                                    |
| [Request a one-off delivery](../guides/operations.md#request-a-one-off-delivery) of the local branch tip           | `delivery ship PROJECT`                                 |
| [Check a commit](#delivery-show) from local records, including its gate, push, CI and deployment                   | `delivery show PROJECT [REV]`                           |
| [Pause new deliveries](../guides/operations.md#pause-and-resume) and record why                                    | `delivery pause PROJECT --reason TEXT`                  |
| Resume deliveries                                                                                                  | `delivery resume PROJECT [--reason TEXT]`               |
| [Update failed CI after successful reruns](#delivery-recheck)                                                      | `delivery recheck PROJECT`                              |
| [Start the runner](../guides/getting-started.md#start) in the background                                           | `runner start [--notify ADDRESS]...`                    |
| [Wait for all projects to become idle and stop the runner](#runner-stop)                                           | `runner stop [--timeout DURATION]`                      |
| Run the workspace runner in the foreground                                                                         | `runner run [--notify ADDRESS]... [--notify-file FILE]` |
| Print the [systemd unit](runner.md#systemd-unit) or [launchd agent](runner.md#launchd-agent) without installing it | `runner service`                                        |
| [Move the state](#move-the-state-of-a-workspace) (called by `coordination-kit workspace move`)                     | `workspace move PATH [--dry-run]`                       |
| Print the [Bash completion script](#completion) without writing a file                                             | `completion bash`                                       |
| Get suggestions (called by the script on Tab)                                                                      | `completion suggest [-- WORD...]`                       |
| Read usage instructions                                                                                            | `help [COMMAND]`                                        |

`PROJECT` is a [Coordination Kit](../guides/getting-started.md#prerequisites) project ID.
`delivery` commands take one project. `runner` commands and `workspace move` apply to the whole workspace.

One runner serves all delivery projects. A delivery project has a valid ID and a checkout
containing [`delivery-kit.json`](configuration.md). Coordination Kit's `session list` gives the
checkout as `path` in each `projects[]` entry. Delivery Kit ignores projects with a null `path`
or no configuration file unless you name them explicitly.
See [State](state.md) for `<workspace>/.delivery-kit/`.

## Workspace

`--workspace DIR` selects the workspace. Otherwise, a nonempty `COORDINATION_KIT_WORKSPACE` selects it.
With neither set, Delivery Kit asks Coordination Kit to find the workspace with
`session list [PROJECT] --format json` in the working directory:

- The current workspace is the one containing the working directory or listing it as a project checkout.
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

These options go anywhere before the `--` option terminator. Give `--workspace` and `--format` at most once.

| Option                | Effect                                                                                                                                                                                       |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--workspace DIR`     | The [workspace](#workspace), also `--workspace=DIR`.                                                                                                                                         |
| `--format text\|json` | `text`, the default, prints a report for `status` and `check`, and a line or two for other commands. Use `json` for parsing tools. Text is not a stable interface. Exit codes do not change. |
| `-h`, `--help`        | Print the help of the command given, or the general help, on stdout and exit 0. Nothing else runs, and arguments after the command are not checked. An unknown command exits 2.              |
| `--version`           | Print the version, with `--format json` as [JSON](#output).                                                                                                                                  |

For a group of commands (`delivery`, `runner`, `workspace` or `completion`), use `help GROUP` or
`GROUP --help`.

`status` and `check` accept any number of project IDs. With none, they cover all delivery projects
in the workspace. Each project appears once in `projects`, sorted by ID.

## Output

Commands print text by default. Use `--format json` for scripts. Unless noted below, the result
is one JSON line on stdout with camelCase keys, `schema` first and the other keys sorted. `schema` is 2
for `status`, `check`, `runner start` and `runner stop`, and 1 for the other commands.

Read stdout for results and stderr for diagnostics.

- `check` and `status` report problems on stdout.
- In text mode, a failed action prints only what it did on stdout. Each cause goes to stderr
  as an [`error:` line](#problems) or `delivery-kit: CAUSE`.
- With `--format json`, stderr omits details already in the result on stdout.
- If writing stdout fails, the command reports the error on stderr and exits 1.
  A reader such as `head` closing early is harmless.

| Command                                             | Stdout                                                                                              |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `status [PROJECT...]`                               | JSON: `{schema, projects, runner, workspace}`, or `{schema, workspaces}` outside a workspace.       |
| `check [PROJECT...]`                                | JSON: `{schema, problems, projects, warnings, workspace}`, also when it exits 1.                    |
| `delivery ship PROJECT`                             | JSON: the delivery request receipt with `schema`, `projectId` and `workspace`.                      |
| `delivery show PROJECT`                             | JSON: `{schema, projectId, ci, deployment, push, sha, state, workspace}`.                           |
| `delivery pause PROJECT`, `delivery resume PROJECT` | JSON: the desired control record with `schema`, `projectId` and `workspace`.                        |
| `delivery recheck PROJECT`                          | JSON: the CI recheck request `{schema, projectId, reason?, sha, state, workspace}`, also on exit 1. |
| `runner start`                                      | JSON: `{schema, pid, started, warnings, workspace}`.                                                |
| `runner stop`                                       | JSON: `{schema, pid, problems, stopped, workspace}`, also on exit 1.                                |
| `runner run`                                        | Nothing. The workspace runner writes text lines to its [log](runner.md#log).                        |
| `workspace move PATH [--dry-run]`                   | JSON: `{schema, dryRun, from, moved, warnings, workspace}`.                                         |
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

## Problems

`check` reports `problems` and `warnings`, `status` and `runner stop` report `problems`, and
`runner start` and `workspace move` report `warnings`, each a list of `{code, message, path?, subject?}`. `code`
is stable kebab-case, `message` is text for people, `path` is the absolute file or directory concerned and
`subject` the project ID when the list spans projects. A problem fails the command or blocks the runner. A
warning does neither and changes no exit code. `workspace move` has the warning
[`service-old-path`](#move-the-state-of-a-workspace), `runner start` has
[`notify-different`](#runner-run-service-and-start), and `check` has two:

- `project-folder-missing`, without a `PROJECT`: the folder of a listed project, its `subject`, does
  not exist, so Delivery Kit cannot tell whether it is a delivery project.
- `tracked-path-forbidden`, of a project: the local delivered branch tracks a path (`path`) that the
  [gate](runner.md#gate) refuses, so no delivery that runs the gate succeeds. It names the first such path.

As text, a problem is one line, `error: SUBJECT: MESSAGE (CODE)`, and a warning
`warning: SUBJECT: MESSAGE (CODE)`. `SUBJECT` is the `path`, followed by the JSON pointer for a
`config-invalid` issue. Without a `path`, it is the project ID or the workspace folder. If the line does
not already contain the project ID, or the folder name for a workspace problem, that name comes first:

```text
error: /work/demo/delivery-kit.json/gate/0: must be a non-empty string (config-invalid)
error: demo: /src/site: remote origin has no HEAD; run git remote set-head origin --auto (git-remote-head-missing)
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
| `runner-incompatible`                                 | `status`, in `runner.problems`: the active runner uses another [runner protocol](runner.md#runner-protocol).   |
| `projects-none`                                       | The workspace lists no delivery projects (workspace problem, `path` is the workspace).                         |
| `deploy-receipt-invalid`, `deploy-receipt-unreadable` | A deployment receipt (`path`) is invalid or unreadable. Blocks `runner start` and `runner stop`.               |

`check [PROJECT...]` validates the `delivery-kit.json` of each `PROJECT`, or of every delivery project,
including that no other listed project shares its path and that the checkout supplies its [Git
settings](configuration.md#git-settings). It also compares Delivery Kit reusable workflow and action calls
within each checkout's `.github/workflows/` to the running package's `HOSTED_COMMITS`: the full commit
SHAs of the installed release and of each earlier release with the same hosted code. A pin therefore
changes only when the hosted code does. `projects` lists what was checked as `{projectId, config}`, with
the absolute `config` path. `problems` and `warnings` hold those of the workspace first, then those of
each project with its ID as `subject`. The workspace problems are a `schedule-shared` problem for each set
of projects whose schedules share a minute of the week on some date, naming the first shared minute and
the count, such as `schedule minute Mon 09:00 of the week is used by A, B (5 shared minutes of the week)`,
and `projects-none` when the workspace lists no delivery projects. With `PROJECT`, the report holds only
problems involving a named project.

The text output starts with a count, such as `2 problems, 1 warning in 3 projects of example` or
`No problems in demo of example`. Each problem or warning gets one line, the workspace's first. `check` exits
0 exactly when `problems` is empty, 1 with any problem and 2 for a usage error. It reads local files, Git
settings, tracked paths on the local delivered branch and `session list`. It makes no network call.

### Exit status

| Exit | Meaning                                                                                  |
| ---- | ---------------------------------------------------------------------------------------- |
| 0    | Success                                                                                  |
| 1    | Invalid configuration, failed precondition, unavailable read or unexpected runtime error |
| 2    | Usage error                                                                              |
| 3    | Refusal                                                                                  |

A refusal prints one stderr line,
`delivery-kit: REASON (CODE)`, or `delivery-kit: CODE` without a reason. With `--format json` it is the last
stderr line, as JSON: `{"error": CODE, "reason"?: TEXT, ...subject}`, with `project` when the command names
exactly one and `workspace` once it is named or found, such as
`{"error":"project-unknown","project":"a","reason":"Coordination Kit does not list a in work","workspace":"/work"}`.
Usage errors and failures are text in both formats. Only a usage error prints a hint: one line,
`Hint: run delivery-kit COMMAND --help`, or `Hint: run delivery-kit --help` without a command, after the
problem. No error prints the usage.

- **Usage:** an unknown command, `help` topic or option, a command group such as `runner` without a verb, a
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
- **Runner:** `runner run` is refused with `runner-active` when a workspace runner holds the workspace's
  lock, and `runner start` [when it cannot identify the holder](#runner-run-service-and-start).
  `runner run` exits 130 on `SIGINT` and 143 on `SIGTERM`. When no project runner is left (none could start, or
  every one stopped with an error) it exits 1 and names each project's cause.

| Refusal code                                     | Cause                                                                         |
| ------------------------------------------------ | ----------------------------------------------------------------------------- |
| `kit-missing`                                    | No Coordination Kit CLI is in the workspace or on `PATH`.                     |
| `kit-unsupported`                                | Coordination Kit has another interface, or reports no version.                |
| `workspace-required`                             | The working directory is in no workspace; `workspaces` lists them.            |
| `kit-refused`                                    | `session list` refused without a code.                                        |
| `project-unknown`                                | `session list` does not list `PROJECT`.                                       |
| `project-path-missing`                           | `session list` lists `PROJECT` with a null `path`.                            |
| `runner-active`                                  | Another process holds the workspace's lock.                                   |
| `runner-incompatible`                            | The active runner uses another runner protocol.                               |
| `head-pushed`                                    | The delivered branch's local HEAD is already pushed.                          |
| `ci-not-failed`                                  | There is no recorded push, or the last one has no CI `failure`.               |
| `workspace-unrelated`                            | `PATH` is not known to hold the workspace that left the `--workspace` folder. |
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

### Status

`status [PROJECT...]` creates no state. Outside a workspace with no project selected, each workspace
with delivery projects supplies its own report in `workspaces`, using its pinned version. In place of
a missing or unreadable report is `{schema, error, reason, workspace}`, where `error` is a refusal code
or `status-failed`, and the exit code is 1. `status-unsupported` means that the pinned version prints
another `schema` than this one: run `status` in that workspace, or upgrade its Delivery Kit.

`status` also exits 1 after printing the report if it couldn't read or parse `runner.json`,
the control record, the outbox, a bus directory, the last push, a CI record, a request or deployment
receipt, or a project's `delivery-kit.json` or Git remotes. A stopped runner, missing initial state
or another configuration problem still allows exit 0.

`projects` lists the [selected projects](#project-status). The `runner` object covers the workspace.

| Field             | Meaning                                                                                                                                                                                      |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `running`         | Whether the workspace lock is held.                                                                                                                                                          |
| `identityStatus`  | Whether the identity of the lock's holder is current (below).                                                                                                                                |
| `pid`             | The PID of a `current` runner, otherwise null.                                                                                                                                               |
| `version`         | The version of the running build, or null unless `provenance` attests it.                                                                                                                    |
| `notify`          | The `--notify` addresses of a `current` runner, otherwise null.                                                                                                                              |
| `provenance`      | [Installed and running builds](runner.md#status-provenance).                                                                                                                                 |
| `state`           | `<workspace>/.delivery-kit`.                                                                                                                                                                 |
| `service`         | The systemd unit or launchd agent running the current runner. Null otherwise, including when launchd doesn't answer within a second.                                                         |
| `serviceOutdated` | Whether the installed unit or agent differs from `runner service`, ignoring the Node path, `PATH`, comments, spacing and drop-ins. Null without a readable file. Text output names the file. |
| `protocol`        | `{installed, resident}` gives the [runner protocol](runner.md#runner-protocol) of this release and the current runner. `resident` is null without a current runner.                          |
| `problems`        | [Runner problems](#problems).                                                                                                                                                                |
| `idle`            | True when all delivery projects are idle, even if you specified only one `PROJECT`.                                                                                                          |

`identityStatus` is `current` while `runner.lock` is held with the token from the identity record. Another
token gives `unattested` and a free lock gives `stale`. `absent` and `unreadable` describe the record
itself. Tokens stay in the [runner records](runner.md#runner-record).

### Delivery ship

`delivery ship PROJECT` requests a user-authorized delivery of the delivered branch's local HEAD.
The SHA identifies the request. The output has the SHA and the `state` of its
[receipt](state.md#delivery-request-receipts).

- If the request is `pending` or the current runner has `started` it, the command joins it.
- If it ended without pushing the commit, the command makes it `pending` again.
  A new request clears a previous gate failure so the gate can run again.
- A push already recorded or visible on the remote-tracking branch causes a refusal with
  `head-pushed` and `sha`, even for a push outside Delivery Kit. A remaining
  [push intent](runner.md#deliveries) lets the runner resolve an interrupted push first.
- On a paused project, text mode warns on stderr that a pending request waits for
  `delivery resume`. A started request continues.

### Delivery show

`delivery show PROJECT [REV]` reads local branches and the runner's records without using the network.
`REV` can be a full or abbreviated SHA, branch or tag. It defaults to the delivered branch's local HEAD.
After a cherry-pick or rebase, use the new SHA on the delivered branch. An unknown revision or
unreadable push or CI record exits 1.

`state` shows how far the commit got. Possible values are `unmerged`, `merged` (on the local
delivered branch), `gate-failed` (its own gate failed), `pushed` and `deployed` (included in the last
recorded deployment).

- `push` is the first recorded push containing the commit whose CI passed, or the last containing
  it if none passed. `ci` gives that push's [recorded result](runner.md#recent-delivery-status).
- Without a recorded push, `push` and `ci` are null. The remote-tracking branch can still establish
  `pushed` after [pruning](state.md#retention) or a push outside Delivery Kit.
- `deployment` is `success` if the last successful deployment included the commit, even via a later
  push. Otherwise it gives the selected push's deployment result or null when unknown.

### Delivery recheck

`delivery recheck PROJECT` asks the project runner to read the last push's CI runs once more.
It finds `PROJECT` in `session list` without loading `delivery-kit.json` and works while paused.

The last push must have recorded CI `failure`. With no push, no recorded result or any other result
(`running`, `success`, `superseded`, `timeout` or `unauthenticated`), the command refuses with
`ci-not-failed` and records nothing. The refusal includes `sha` when there is a push.
An unreadable push or CI record exits 1.

The command writes [`ci/recheck.json`](state.md) or joins the pending request for the same SHA.
It waits up to 90 s for the [CI recheck](runner.md#deliveries).

| `state`     | Exit | Outcome                                                                                                                                  |
| ----------- | ---- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `success`   | 0    | Every run passed.                                                                                                                        |
| `unchanged` | 1    | Read `reason` in JSON or stderr in text mode.                                                                                            |
| `pending`   | 1    | The wait expired, or no runner holds the project's bus and the next runner start performs the request. Repeat the command to wait again. |

### Delivery pause and resume

`delivery pause` and `delivery resume` save the desired state for subsequent deliveries.
They leave the runner and active deliveries alone. Both look up `PROJECT` in `session list`
without loading `delivery-kit.json` or Git settings, so you can pause even with a configuration
or remote problem.

`delivery pause` requires `--reason`. For `delivery resume` the default reason is `resumed`.
A blank reason or one longer than 4096 characters causes exit 2.
Without a [control record](state.md#desired-and-observed-delivery-control), the runner uses the
configured `enabled` default when it first claims the project.

### Runner stop

`runner stop [--timeout DURATION]` waits for all projects to become [idle](#project-status).
Pending requests on paused projects and pending Coordination Kit messages don't delay a stop.
`DURATION` defaults to `15m`. Use a whole number from 1 to 9999999 without leading zeros,
followed by `s`, `m` or `h`, such as `90s` or `15m`. A bare number exits 2.

1. An invalid or unreadable deployment receipt exits 1 before signalling, even with no runner.
   Look for the `deploy-receipt-*` problem and project ID (`subject`) in `problems`.
   Repair the receipt at the reported path before replacing the runner.
2. If the idle wait expires, or the lock is held without a [current identity](#status), the command
   leaves the runner alone and exits 1.
3. The command sends `SIGTERM` to the verified PID, through the service manager for its own runner.
   It also stops an installed [systemd unit](runner.md#systemd-unit) or [launchd agent](runner.md#launchd-agent)
   waiting to restart.
4. It waits up to another 150 s for `runner.lock` to be free and the service to stop.
   It exits 0 with `stopped` true when both conditions hold, including when nothing was running.
   If the wait expires, it exits 1.

In the JSON result, `pid` is the runner that the command stopped or tried to stop. With `stopped` true, a
null `pid` means that none ran. With `stopped` false, it means that none ran or that the lock holder was
not identified. Failures other than receipt problems print `delivery-kit: runner stop of WORKSPACE: CAUSE`
on stderr in both formats. An idle timeout lists the projects' blockers, cut after 300 characters. Text
mode also lists them when the wait begins, for example
`delivery-kit: runner stop of WORKSPACE: waiting up to 900 s until idle (BLOCKERS)`. See [Supervision](runner.md#supervision).

### Runner run, service and start

- `runner run [--notify ADDRESS]... [--notify-file FILE]` holds the workspace lock, then starts one
  project runner per delivery project. A project whose configuration fails to load or whose lock is
  held is logged and left untouched while the other projects run. `--notify-file` adds the addresses
  in `FILE`, one per line. A `FILE` that does not exist adds none, which stderr says; one with
  an invalid address exits 1.
- `runner service`: prints the [systemd user unit](runner.md#systemd-unit) on Linux, the same for every
  workspace, or the workspace's [launchd agent](runner.md#launchd-agent) on macOS, with the running
  Node and the caller's `PATH`. It exits 1 without a `PATH` and on another platform.
- `runner start [--notify ADDRESS]...`: exits 0 only when the process `pid` holds the workspace lock and
  its [identity is current](#status). `started` tells whether this command started it. When a runner
  already runs, also one of another build, the command checks and changes nothing, and has the warning
  `notify-different` if that runner has other `--notify` addresses than the given ones. It is refused with
  `runner-active` while the lock is held without a current identity. Otherwise it exits 1 while a
  deployment receipt of any project is unreadable or invalid or while `check` with no `PROJECT` reports a
  problem, and prints each problem on stderr as an `error:` line. It records the `--notify` values in
  `<workspace>/.delivery-kit/runner-notify`. With the [systemd unit](runner.md#systemd-unit) or [launchd
  agent](runner.md#launchd-agent) installed for the workspace, and the workspace's own Delivery Kit
  running the command, the service manager then starts the runner; the command stops the unit or agent
  again if the runner exits during startup. Otherwise it spawns the running Delivery Kit CLI as
  `runner run --workspace DIR`, with the absolute workspace and only the given `--notify` values, detached, in the
  workspace directory, with output appended to `<workspace>/.delivery-kit/runner.out`. After the launch,
  the command waits up to 30 s for the new runner to hold the lock and record its PID. If it does not, the
  command exits 1 and leaves the runner running. It also exits 1 if the runner exits during startup.
  Either error names `runner.out` or the `journalctl` command that shows the cause. When two starts run at
  once, the later one is refused with `runner-active`. In text format, stderr shows what `systemctl` says
  although the start succeeded, such as that a changed unit file needs a `daemon-reload`.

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
- In the JSON result, `from` is `OLD` and `workspace` is `PATH`. `moved` is whether this call moved state, or
  whether a dry run found any. Without state in `OLD` it is false and the exit code is 0.
- The warning `service-old-path` names a [systemd unit](runner.md#systemd-unit) or [launchd
  agent](runner.md#launchd-agent) that still starts a runner in `OLD` at login, and says what to run.
- It is refused with `runner-active` while a runner runs in either folder, and with `workspace-unrelated`,
  `state-conflict` or `path-invalid`.

### Completion

`completion bash` prints the script that completes `delivery-kit` in bash 3.2 or later.
[Complete commands in bash](../guides/getting-started.md#complete-commands-in-bash) installs it. The
script holds no command names, so a new version needs no new script. On each Tab it runs
`completion suggest` with the `delivery-kit` that is typed. Completion never switches to the
workspace's pinned copy, so pressing Tab won't run code from the current folder. A version without
that command suggests nothing.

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
| `problems`                             | Configuration [problems](#problems). Run `check` to see warnings.                                                                                                                                            |
| `running`                              | Whether the project runner holds the bus `runner.lock`.                                                                                                                                                      |
| `deliveryMode`, `initialEnabled`       | `scheduled` or `one-off`, and the configured `enabled`. Both are null when `delivery-kit.json` is invalid.                                                                                                   |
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

In text, the line of a project says whether it is idle, then only what is not normal: that it does not run
while the runner does, that delivery is paused or its control record unknown, and that it delivers only on
request. `status` says when the last delivery failed (`control.observed.state` is `failed`), unless that
push has since passed CI and its deployment did not fail. The runner log has the cause.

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
