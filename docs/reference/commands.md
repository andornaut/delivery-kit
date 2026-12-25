# Commands

The `delivery-kit` CLI manages the root runner, configuration checks, status and delivery
requests. `status` and `check` are top-level verbs, followed by any number of `APP` positionals:
each a Coordination Kit app ID. The per-app delivery actions are verbs of the `delivery` noun and
take one `APP`. The runner commands are verbs of the `runner` noun and take no `APP`.

Delivery Kit requires a
[supported Coordination Kit release](../guides/getting-started.md#prerequisites). Each command
resolves the Coordination Kit root from `--root DIR` or `--root=DIR`, then a nonempty
`COORDINATION_KIT_ROOT`, then the working directory. A directory in a linked Git worktree means the
same directory of the repository's primary checkout. Supply `--root` at most once, before the `--`
option terminator. The command then runs
`<root>/node_modules/@andornaut/coordination-kit/dist/cli.js --root <root>`, first with
`--version --format json` and then with `crew list`. A delivery app is a listed app with a valid app
ID whose checkout, the `path` of its `apps[]` entry, holds `delivery-kit.json`. Listed apps without
that file, or with a null `path`, are ignored unless named as `APP`. One root runner runs every delivery app of the
root. See [Configuration](configuration.md) for `delivery-kit.json` and [State](state.md) for
`<root>/.delivery-kit/`.

| Command                               | Purpose                                                                                           |
| ------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `status [APP...]`                     | Read-only root runner and app report.                                                             |
| `check [APP...]`                      | Validate each app's `delivery-kit.json` and hosted workflow pins, with no network use or gate.    |
| `delivery ship APP --key KEY`         | Record a user-authorized one-off delivery of the delivered branch's HEAD. The runner performs it. |
| `delivery show APP --commit REV`      | Print whether a commit is merged, pushed, passed CI and deployed. Read-only, without network use. |
| `delivery pause APP --reason TEXT`    | Persist paused delivery control with its reason.                                                  |
| `delivery resume APP [--reason TEXT]` | Persist enabled delivery control with its reason.                                                 |
| `delivery recheck APP`                | Ask the runner to re-read the last push's failed CI; it records success if every run passes.      |
| `runner start [--notify ADDRESS]...`  | Start the detached root runner.                                                                   |
| `runner stop [--timeout DURATION]`    | Wait until every app is idle, then stop the root runner by signal.                                |
| `runner run [--notify ADDRESS]...`    | The root runner, in the foreground.                                                               |
| `help [COMMAND]`                      | Usage.                                                                                            |

A verb without its noun, such as `stop` or `pause`, is an unknown command.

## Global options

These options go anywhere before the `--` option terminator, each at most once.

| Option                | Effect                                                                                                                                                                                                                                                    |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--root DIR`          | The Coordination Kit root, also `--root=DIR`.                                                                                                                                                                                                             |
| `--format text\|json` | `text`, the default, prints a report for `status`, `check`, `delivery show` and `runner stop`, and `key: value` lines for the other commands. `json` prints the documented JSON, for tools. The text is not a stable interface. Exit codes do not change. |
| `-h`, `--help`        | Print the help of the command given, or the general help, on stdout and exit 0. Nothing else runs, and other arguments are not checked.                                                                                                                   |
| `--version`           | Print the version, with `--format json` as [JSON](#output).                                                                                                                                                                                               |

`help` prints the general help, `help runner` or `runner --help` the runner commands,
`help delivery` or `delivery --help` the delivery commands, and `help COMMAND` the help of one
command, such as `help runner stop`.

`status` and `check` take any number of `APP` positionals. Each named app counts once, and
`apps` lists them in app ID order. With none, they cover every delivery app of the root.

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
- With `--format json`, stderr does not repeat what the result object on stdout holds.

| Command                                     | Stdout                                                                                 |
| ------------------------------------------- | -------------------------------------------------------------------------------------- |
| `status [APP...]`                           | JSON: `{schema, apps, runner}`.                                                        |
| `check [APP...]`                            | JSON: `{schema, apps, ok, problems, warnings}`, also when it exits 1.                  |
| `delivery ship APP`                         | JSON: the delivery request receipt.                                                    |
| `delivery show APP`                         | JSON: `{schema, appId, ci, deployment, push, sha, state}`.                             |
| `delivery pause APP`, `delivery resume APP` | JSON: the desired control record.                                                      |
| `delivery recheck APP`                      | JSON: the CI recheck request `{schema, reason?, sha, state}`, also on exit 1.          |
| `runner start`                              | JSON: `{schema, method, pid, started, status}`.                                        |
| `runner stop`                               | JSON: `{schema, locksFree, method, pid, problems, stopped, warnings}`, also on exit 1. |
| `runner run`                                | Nothing: the root runner writes text log lines to `<root>/.delivery-kit/runner.log`.   |
| `--version --format json`                   | JSON: `{schema, distSha256, version}`.                                                 |
| `--version`, `help`, `--help`               | Text, for people.                                                                      |

`--version --format json` prints `{"schema":1,"distSha256":HEX,"version":VERSION}`, where `HEX` is
the sha256 of the bytes of the running `dist/cli.js`, the same digest `status` reports as the
runner's `provenance.resident.cliSha256`. Run from source, `version` is `0.0.0-source` and
`distSha256` is 64 zeros.

Each app entry in `check` and `status` reports `deliveryMode` (`scheduled` or `one-off`) and
`initialEnabled` (the configured default). Both are null when configuration is invalid.
`status` separately reports the persisted runtime desired state in `control.desired`.
`configStatus: changed` indicates that a resident still holds the previous configuration.

## Problems

`check`, the `status` app entries and `runner stop` report `problems` and `warnings`, each a list
of `{code, message, path?, subject?}`. `code` is stable kebab-case, `message` is text for
people, `path` is the absolute file or directory concerned and `subject` the app ID when the
list spans apps. A problem fails the command or blocks the runner; a warning does not.
Delivery Kit currently reports no warnings.

As text, a problem is one line, `error: SUBJECT: MESSAGE (CODE)`, and a warning
`warning: SUBJECT: MESSAGE (CODE)`. `SUBJECT` is the `path`, followed by the JSON pointer for a
`config-invalid` issue, else the app ID, else the root:

```text
error: /work/demo/delivery-kit.json/gate/0: must be a non-empty string (config-invalid)
```

| Code                                                  | Problem                                                                                                        |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `config-invalid`                                      | One validation issue of `delivery-kit.json` (`path`), such as `/gate: is required`.                            |
| `config-unreadable`                                   | `delivery-kit.json` cannot be read or parsed.                                                                  |
| `app-path-shared`                                     | Another listed app has the same checkout path.                                                                 |
| `git-remote-unreadable`                               | The checkout's Git remotes cannot be read.                                                                     |
| `git-remote-count`                                    | The checkout has no remote or several.                                                                         |
| `git-remote-name`                                     | The remote name is not a supported branch-style name.                                                          |
| `git-remote-head-missing`, `git-remote-head-branch`   | The remote has no HEAD, or its HEAD names an unsupported branch.                                               |
| `git-remote-url`                                      | The remote URL is not a GitHub repository.                                                                     |
| `workflows-unreadable`, `workflow-unreadable`         | `.github/workflows/` or one workflow file cannot be read.                                                      |
| `workflow-pin-mismatch`                               | A hosted Delivery Kit workflow or action call names a revision outside the running package's `HOSTED_COMMITS`. |
| `hosted-commits-missing`                              | The running Delivery Kit has no valid `HOSTED_COMMITS`, so hosted pins cannot be compared.                     |
| `schedule-shared`                                     | Apps' schedules share a minute of the week (root problem).                                                     |
| `apps-none`                                           | The root lists no delivery apps (root problem, `path` is the root).                                            |
| `deploy-receipt-invalid`, `deploy-receipt-unreadable` | A deployment receipt (`path`) is invalid or unreadable. Blocks `runner start` and `runner stop`.               |

`check [APP...]` validates the `delivery-kit.json` of each `APP`, or of every delivery app,
including that no other listed app shares its path and that the checkout supplies its [Git
settings](configuration.md#git-settings). It also compares Delivery Kit reusable workflow and
action calls within each checkout's `.github/workflows/` to the running package's
`HOSTED_COMMITS`: the full commit SHAs of the installed release and of each earlier release with
the same hosted code. A pin therefore changes only when the hosted code does. Each `apps[]` entry is
`{appId, config, deliveryMode, initialEnabled, loadLimit, loadLimitSource, problems, warnings}`
with the absolute `config` path, `deliveryMode` and `initialEnabled` ([Output](#output)),
the effective [`loadLimit`](configuration.md#app-delivery-kitjson) and its source, `configured` or
`default`; all four are null when the configuration does not load. The top-level `problems` holds root
problems: a `schedule-shared` problem for each set of apps whose schedules share a minute of the
week on some date, naming the first shared minute and the count, such as
`schedule minute Mon 09:00 of the week is used by A, B (5 shared minutes of the week)`, and
`apps-none` when the root lists no delivery apps. With `APP`, it holds only those involving a
named app. The text output is one line per problem, the root's first, and a last line with the count,
such as `2 problems` or `No problems in 3 apps`. It exits 0 with no problems, 1 with any problem and
2 for a usage error. A configuration that cannot be read or fails validation is reported as a problem.
`check` reads files, the checkout's local Git configuration and `crew list`; it makes no network
call.

Exit status is 0 on success, 1 for invalid configuration, a failed precondition, an unavailable
read or an unexpected runtime error, 2 for a usage error and 3 for a refusal. A refusal is one
stderr line, `delivery-kit: REASON (CODE)`, or `delivery-kit: CODE` without a reason. With
`--format json` it is the last stderr line, as JSON: `{"error": CODE, "reason"?: TEXT, ...subject}`,
such as `{"app":"a","error":"app-unknown","reason":"Coordination Kit does not list a"}`. Usage errors
and failures are text in both formats. Only a usage error prints a hint: one line,
`Hint: run delivery-kit COMMAND --help`, or `Hint: run delivery-kit --help` without a command, after
the problem. No error prints the usage.

- **Usage:** an unknown command, `help` topic or option, `delivery` or `runner` without a verb,
  a missing or extra positional, an `APP` that is not an app ID, a missing
  `delivery ship --key`, `delivery show --commit` or `delivery pause --reason`, and an invalid
  `--root`, `--format`, `--notify`, `--key`, `--commit`, `--reason` or `--timeout` exit 2 with the problem and hint on
  stderr, before the Coordination Kit root is resolved. The problem names an unknown command, option
  or `help` topic, and never an option's value.
- **App resolution:** a missing Coordination Kit CLI is refused with `kit-missing` and an [unsupported
  release](../guides/getting-started.md#prerequisites) with `kit-unsupported`. An unreadable
  `crew list` exits 1. An
  `APP` that `crew list` does not report, or reports with a null `path`, is refused with
  `app-unknown` or `app-path-missing` and `app`; with several, the first such `APP` in the order
  given. A Coordination Kit refusal of `crew list` (exit 3, such as `config-missing` or
  `config-invalid`) is refused with its code and any `reason` unchanged, plus `app` when
  the command names exactly one.
- **Configuration:** an `APP` whose checkout has no `delivery-kit.json` exits 1. An invalid one,
  or one whose path another listed app shares, exits 1 for `delivery ship` and `delivery show`; `check` and
  `status` report it as a problem of that app, and `delivery pause`, `delivery resume` and
  `delivery recheck` do not load it.
- **Runner:** `runner run` and `runner start` are refused with `runner-active` when a root runner
  holds the root's locks. `runner run` exits 130 on `SIGINT` and 143 on `SIGTERM`. When no app
  runner is left (none could start, or every one stopped with an error) it is refused with
  `app-runners-active` if every app was refused (held app locks), and exits 1 otherwise, naming
  each app's cause.

| Refusal code                                     | Cause                                                   |
| ------------------------------------------------ | ------------------------------------------------------- |
| `kit-missing`                                    | The root has no Coordination Kit CLI.                   |
| `kit-unsupported`                                | Coordination Kit has another version or interface.      |
| `kit-refused`                                    | `crew list` refused without a code.                     |
| `app-unknown`                                    | `crew list` does not list `APP`.                        |
| `app-path-missing`                               | `crew list` lists `APP` with a null `path`.             |
| `runner-active`                                  | A root runner holds the root's locks.                   |
| `app-runners-active`                             | Other runners hold the locks of every app.              |
| `ci-not-failed`                                  | The last push has no recorded CI `failure`.             |
| Coordination Kit codes, such as `config-missing` | `crew list` refused; the code passes through unchanged. |

## Message recipients

Each app runner sends the final result of each delivery, and every failure, to its app, as a bare
app address, which reaches that app's default crew. A result that needs no action wakes nobody, nor
does a [repeated `blocked-*` failure](runner.md#repeated-failures), which goes at most to the app.
Other events are only logged. `runner run` and `runner start` accept repeatable `--notify ADDRESS`
for other recipients of every app's failures, such as `--notify games-workspace`. Each `runner
start` takes the complete set; without `--notify` there are no other recipients. The `APP/CREW` form
names one crew. Each name is a lowercase letter or digit followed by up to 63 lowercase letters,
digits or hyphens; another form exits 2. Repeated addresses send once, and an address equal to the
event's app adds no second send. Messaging cannot be turned off. See
[Delivery messages](runner.md#delivery-messages).

## App-mode authorization

Trusted local access to the app checkout and the Coordination Kit root authorizes operations.
Use the account with access to the repository, its bus and existing Git and GitHub
authentication. `delivery pause` and `delivery resume` record only a reason; attribute a change in the reason or
in the caller's own records.

## Command semantics

- `status [APP...]` prints `{schema, apps, runner}` and creates no state. It exits 1 after the report
  when a source of it could not be read or parsed: `runner.json`, the control record, the outbox, a
  bus directory, the last push, a CI record, a request or deployment receipt, or an app's
  `delivery-kit.json` or Git remotes. A stopped runner, state that does not exist yet and any
  other configuration problem exit 0. `apps` holds the report of each `APP`, or of every delivery
  app ([App status](#app-status)). `runner` is the root runner report: `status`, `identity` (null or
  only the PID), `identityStatus`, `runnerLockHeld`, `loopLockHeld`, `notify` (the `--notify`
  addresses of a `current` runner, otherwise null), `provenance` ([Status
  provenance](runner.md#status-provenance)) and `state` (`<root>/.delivery-kit`), plus `idle` and
  `deploymentReceiptBlockers` (deployment receipt problems with the app ID as `subject`) over every
  delivery app, also with `APP`.
- `delivery ship APP --key KEY` takes a `KEY` of 1 to 256 characters from `A-Z`, `a-z`, `0-9`, `.`, `_`, `:` and
  `-`. Reusing a key returns its existing receipt, `{head, key, state}` plus `completion`,
  `deliveryExit` and `reason` once the runner finishes it
  ([Delivery request receipts](state.md#delivery-request-receipts)).
  A new key exits 1 when the delivered branch's local HEAD is already pushed or its gate already
  failed. Omitting `--key` or giving an invalid key exits 2.
- `delivery show APP --commit REV` reports one commit of the app's checkout from its branches and the
  runner's records. `REV` is a SHA, also abbreviated, a branch or a tag; one that names no commit
  exits 1. `state` is the furthest the commit has gone: `unmerged`, `merged` (on the local delivered
  branch), `pushed` or `deployed` (in the last deployed commit). A commit ships in the push of a
  branch head that contains it: `push` is the first such push whose CI passed, else the last one, and
  `ci` and `deployment` are its [recorded states](runner.md#recent-delivery-status), with
  `deployment` `success` for a deployed commit. The three are null without a recorded push, as for a
  push made without Delivery Kit or older than the [retention](state.md#retention), and `pushed`
  then rests on the remote-tracking branch. A cherry-picked or rebased commit has a new SHA; look up
  the one on the delivered branch. An unreadable push or CI record exits 1.
- `delivery recheck APP` asks the app runner to re-read, once, the push runs of the last push whose
  recorded CI result is `failure`, as after GitHub reruns of its failed runs. With no recorded
  push, or a result other than `failure` (`pending`, `running`, `success`, `superseded`,
  `timeout` or `unauthenticated`), it is refused with `ci-not-failed`, plus `sha` when there is a
  push, and records nothing. An unreadable push or CI record exits 1.
  Otherwise it writes a pending request in `ci/recheck.json` ([State](state.md)), or joins the
  one already pending for that SHA, and waits up to 90 s for the runner's outcome
  ([CI recheck](runner.md#deliveries)). Stdout is the request as one JSON line with `state`
  `pending`, `success` or `unchanged`, and `reason` when unchanged, which the text output prints on
  stderr. It exits 0 on `success` and 1 when CI is unchanged, when no app runner holds the app's bus
  (the next runner start performs the request) or when the wait ends with the request pending (run
  the command again to wait for the same request). It finds `APP` in `crew list` without loading
  its `delivery-kit.json`, and paused delivery does not hold it back.
- `delivery pause` and `delivery resume` persist the desired state approved for the app. Each changes admission
  for subsequent deliveries without starting a runner or terminating an active batch. Each finds
  `APP` in `crew list` without loading its `delivery-kit.json` or Git settings, so a
  configuration or remote problem does not prevent a pause. `delivery pause` requires
  `--reason`; `delivery resume` records `resumed` when `--reason` is omitted. A reason must be
  non-blank and at most 4096 characters; another reason exits 2. Stdout is the desired record
  as one JSON line. Without a control record, the runner initializes it from the configured
  `enabled` default when it first claims the app ([State](state.md#desired-and-observed-delivery-control)).
- `runner stop [--timeout DURATION]`: waits up to `DURATION` (default `15m`) until every app is
  idle, then sends `SIGTERM` to the root `runner.json` PID while that PID holds the root
  runner identity token. After the stop action it waits up to another 150 s for the root
  `runner.lock` and `loop.lock` to be free. The result is one JSON line
  `{schema, locksFree, method, pid, problems, stopped, warnings}` with `method` `signal` when
  the signal was sent, otherwise `none`. Exit 0 when stopped with the locks free or when no root
  runner runs; 1 on a timeout, a missing PID or one that does not hold the identity, or a runner
  that does not exit, leaving the runner untouched in the first two cases. An unreadable or
  invalid deployment receipt of any app also exits 1 before signalling, with its
  `deploy-receipt-*` problem and the app ID as `subject` in `problems`, even if both locks are
  free. Any other failure prints its cause as one stderr line in both formats,
  `delivery-kit: runner stop: CAUSE`; a timeout names the idle blockers of each app, cut after 300
  characters. `DURATION` is a whole number from 1 to 9999999 without leading zeros followed by `s`,
  `m` or `h`, such as `90s` or `15m`; a bare number exits 2. See
  [Supervision](runner.md#supervision).
- `runner run [--notify ADDRESS]...`: holds the root locks, then starts one app runner per
  delivery app. An app whose configuration fails to load or whose locks are held is logged and
  left untouched while the other apps run.
- `runner start [--notify ADDRESS]...`: starts nothing and is refused with `runner-active` while
  either root lock is held. It exits 1 while a deployment receipt of any app is unreadable or
  invalid or while `check` with no `APP` reports a problem, and prints each problem on stderr as an
  `error:` line. Spawns the
  running Delivery Kit CLI as `runner run --root ROOT`, with the absolute Coordination Kit root
  and only the given `--notify` values,
  detached, in the root directory, with output appended to `<root>/.delivery-kit/runner.out`.
  Stdout is one JSON line `{schema, method, pid, started, status}` with `method` `spawn`,
  `started` true and `status` `{running, idle}`. After the launch call returns, the command waits up to 30 s to
  attest startup. It exits 1 if attestation fails or the root runner exits during startup.

For `runner stop`, an app is idle with no active delivery, deploy retry, CI watch or pending delivery
request; pending Coordination Kit messages never delay it, and a recycled PID is never
signalled. `runner start` spawns the running Node binary directly in its own session, creates
`<root>/.delivery-kit/` if needed and attests both root locks, a current identity and a
`runner.json` naming the new PID. Neither command changes desired delivery control or starts
any other tool. Both attest the root runner with the status report and `runner.json`; repair a
deployment receipt at the reported path before replacing the runner.

### App status

Each `apps[]` entry of `status` reports one app from its bus:

| Field                                      | Content                                                                                                                                                                              |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `appId`, `config`, `repo`, `state`         | The app ID, the absolute `delivery-kit.json` path, the checkout from `crew list` and the app's bus directory.                                                                        |
| `problems`, `warnings`                     | Configuration [problems](#problems), and warnings.                                                                                                                                   |
| `loadLimit`, `loadLimitSource`             | The effective [`loadLimit`](configuration.md#app-delivery-kitjson) of `delivery-kit.json` on this machine, and `configured` or `default`; null when the configuration does not load. |
| `status`, `runnerLockHeld`, `loopLockHeld` | `running` or `not running`, and whether the app runner holds each bus lock.                                                                                                          |
| `identity`, `identityStatus`               | Null or only the app runner PID, and `current`, `unattested`, `stale`, `absent` or `unreadable`.                                                                                     |
| `configStatus`                             | `loaded`, `changed`, `unknown` or null, described below.                                                                                                                             |
| `control`                                  | Desired and observed delivery control ([State](state.md#desired-and-observed-delivery-control)).                                                                                     |
| `delivery`                                 | CI and deployment for the last push ([Recent delivery status](runner.md#recent-delivery-status)).                                                                                    |
| `nextDelivery`                             | The next scheduled minute, in UTC; null without a `cron`, while the app is paused or its runner is not running, and while `configStatus` is not `loaded`.                            |
| `gateFailed`                               | The commit SHAs in `gate-failed/`, which holds [30 days](state.md#retention) of gate failures.                                                                                       |
| `outboxPending`, `outboxParked`            | [Messages](runner.md#delivery-messages) waiting to be sent, and messages Coordination Kit refused for good in `outbox/parked/`; null when unreadable.                                |
| `idle`, `idleBlockers`                     | True when `idleBlockers`, listed below, is empty.                                                                                                                                    |
| `deploymentReceiptBlockers`                | The `deploy-receipt-*` [problems](#problems) of the receipts that also appear in `idleBlockers`.                                                                                     |

`identityStatus` is `current` when `runner.lock` is held with the identity record's token,
`unattested` when it is held with another token and `stale` when it is free. Use it and the lock
fields to assess whether the PID is current. Instance tokens stay in the runner state and the
logged `runner.started` events for attestation. The app runner loads `delivery-kit.json` once at
startup; `configStatus` is `loaded` while the file still matches, `changed` when it differs (the
runner keeps the loaded copy until an idle restart), `unknown` when either digest is unavailable,
and null without a current runner.

Each idle blocker is local delivery state. Pending and parked messages never hold back `idle`,
and missing deployment receipts are allowed.

| Blocker                                                                      | Cause                                                                                                                                  |
| ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `active_delivery`                                                            | A delivery is running.                                                                                                                 |
| `request_pending:KEY`, `request_started:KEY`                                 | A delivery request is pending or started.                                                                                              |
| `request_unreadable:STEM`                                                    | A request receipt, named by its file name stem, cannot be read.                                                                        |
| `ci_watch:SHA`                                                               | A CI watch is pending or running.                                                                                                      |
| `ci_watch_unrecorded:SHA`                                                    | The last push has no CI record.                                                                                                        |
| `last_push_unreadable: PATH (REASON)`, `ci_status_unreadable: PATH (REASON)` | `last-push` or `last-push.sha`, or a `ci/<sha>.status`, exists but cannot be read.                                                     |
| `deploy_retry_pending`                                                       | A valid `deploy-pending` receipt awaits its deployment.                                                                                |
| `deploy_KIND_STATE: PATH (REASON)`                                           | `deploy/prepared.json` (`prepared`) or `deploy-pending` (`pending`) is `unreadable` or `invalid`. Also in `deploymentReceiptBlockers`. |
| `identity_unreadable`                                                        | `runner.json` cannot be read; `identityStatus` is `unreadable`.                                                                        |
| `ci_dir_unreadable`, `requests_dir_unreadable`, `gate_failed_dir_unreadable` | The `ci/`, `requests/` or `gate-failed/` directory cannot be read. An unreadable directory never counts as empty.                      |

## Coordination Kit commands

Messaging, inboxes, the crew registry, harnesses, the work protocol and agent sessions are
[Coordination Kit](https://github.com/andornaut/coordination-kit) commands. Delivery Kit has no
such command; the names are usage errors (exit 2).
