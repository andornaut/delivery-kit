# Commands

The `delivery-kit` CLI manages the root runner, configuration checks, status and delivery
requests. Each command is one verb, then `APP` positionals where the command takes them: each a
Coordination Kit app ID.

Delivery Kit requires a
[supported Coordination Kit release](../guides/getting-started.md#prerequisites). Each command
resolves the Coordination Kit root from `--root DIR` or `--root=DIR`, then a nonempty
`COORDINATION_KIT_ROOT`, then the working directory, the same order the Coordination Kit CLI
uses. Supply `--root` at most once, before the `--` option terminator. The command then runs
`<root>/node_modules/@andornaut/coordination-kit/dist/cli.js --root <root>`, first with
`--version --json` and then with `role list`. A delivery app is a listed app with a valid app ID
whose checkout, the `path` of its `apps[]` entry, holds `delivery-kit.json`. Listed apps without that file, or with a
null `path`, are ignored unless named as `APP`. One root runner runs every delivery app of the
root. See [Configuration](configuration.md) for `delivery-kit.json` and [State](state.md) for
`<root>/.delivery-kit/`.

| Command                       | Purpose                                                                                           |
| ----------------------------- | ------------------------------------------------------------------------------------------------- |
| `status [APP...]`             | Read-only root runner and app report as one JSON line.                                            |
| `check [APP...]`              | Validate each app's `delivery-kit.json` and hosted workflow pins, with no network use or gate.    |
| `deliver APP --key KEY`       | Record a user-authorized one-off delivery of the delivered branch's HEAD. The runner performs it. |
| `pause APP --reason TEXT`     | Persist paused delivery control with its reason.                                                  |
| `resume APP [--reason TEXT]`  | Persist enabled delivery control with its reason.                                                 |
| `start [--notify ADDRESS]...` | Start the detached root runner.                                                                   |
| `stop [--timeout SECONDS]`    | Wait until every app is idle, then stop the root runner by signal.                                |
| `run [--notify ADDRESS]...`   | The root runner, in the foreground.                                                               |
| `help [COMMAND]`, `--version` | Usage and version.                                                                                |

## Global options

These options go anywhere before the `--` option terminator, each at most once.

| Option                | Effect                                                                                                                                                                                                                  |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--root DIR`          | The Coordination Kit root, also `--root=DIR`.                                                                                                                                                                           |
| `--format json\|text` | `json`, the default, prints the documented JSON. `text` prints a short rendering for people: a summary for `status`, `check` and `stop`, and `key: value` lines for the other commands' JSON. Exit codes do not change. |
| `-h`, `--help`        | Print the help of the command given, or the general help, on stdout and exit 0. Nothing else runs, and other arguments are not checked.                                                                                 |

`help` prints the general help and `help COMMAND` the help of one command.

`status` and `check` take any number of `APP` positionals. Each named app counts once, and
`apps` lists them in app ID order. With none, they cover every delivery app of the root.

## Output

Every command that agents and kits parse prints one JSON line on stdout. Errors, refusals and
usage go to stderr with the exit codes below, and stdout stays empty unless noted.

| Command                       | Stdout                                                                               |
| ----------------------------- | ------------------------------------------------------------------------------------ |
| `status [APP...]`             | JSON: `{schema, apps, runner}`.                                                      |
| `check [APP...]`              | JSON: `{schema, apps, ok, problems}`, also when it exits 1.                          |
| `deliver APP --key KEY`       | JSON: the delivery request receipt.                                                  |
| `pause APP`, `resume APP`     | JSON: the desired control record.                                                    |
| `start`                       | JSON: `{schema, method, pid, started, status}`.                                      |
| `stop`                        | JSON: `{schema, locksFree, method, pid, stopped}`, also when it exits 1.             |
| `run`                         | Nothing: the root runner writes text log lines to `<root>/.delivery-kit/runner.log`. |
| `--version --json`            | JSON: `{schema, version, distSha256}`.                                               |
| `--version`, `help`, `--help` | Text, for people.                                                                    |

`--version --json` prints `{"schema": 1, "version": VERSION, "distSha256": HEX}`, where `HEX` is
the sha256 of the bytes of the running `dist/cli.js`, the same digest `status` reports as the
runner's `cli_sha256`. Run from source, `version` is `0.0.0-source` and `distSha256` is 64 zeros.

`check [APP...]` validates the `delivery-kit.json` of each `APP`, or of every delivery app, including
that no other listed app shares its path and that the checkout supplies its
[Git settings](configuration.md#git-settings). It also compares Delivery Kit reusable workflow and action calls within
each checkout's `.github/workflows/` to the running package's `SOURCE_COMMIT`. Use the same
full commit SHA in each hosted call. It prints
`{"schema": 1, "apps", "ok", "problems"}`. Each `apps[]` entry is
`{appId, config, loadLimit, loadLimitSource, problems}` with the absolute `config` path, the
effective [`loadLimit`](configuration.md#app-delivery-kitjson) and its source, `configured` or
`default`; both are null when the configuration does not load. The top-level `problems` holds
root problems: one for each set of apps whose schedules share a minute of the week on some date, naming the first shared minute and
the count, such as `schedule minute Mon 09:00 of the week is used by A, B (5 shared minutes of
the week)`, and one when the root lists no delivery apps. With `APP`, it holds only those
involving a named app. Each problem is text and is repeated on stderr prefixed `delivery-kit:`. It
exits 0 with no problems, 1 with any problem and 2 for a usage error. A configuration that cannot
be read or fails validation is reported as a problem. `check` reads files, the checkout's local
Git configuration and `role list`; it makes no network call.

Exit status is 0 on success, 1 for invalid configuration, a failed precondition, an unavailable
read or an unexpected runtime error, 2 for a usage error and 3 for a refusal. Errors and refused
delivery requests go to stderr prefixed `delivery-kit:`. Only a usage error prints a hint: one
line, `Hint: run delivery-kit COMMAND --help`, or `Hint: run delivery-kit --help` without a
command, after the problem. No error prints the usage.

- **Usage:** an unknown command, `help` topic or option, a missing or extra positional, an `APP`
  that is not an app ID, a missing `deliver --key` or `pause --reason`, and an invalid `--root`,
  `--format`, `--notify`, `--key`, `--reason` or `--timeout` exit 2 with the problem and hint on
  stderr, before the Coordination Kit root is resolved. An unknown command or `help` topic is
  named.
- **App resolution:** a missing Coordination Kit CLI, a version outside the supported range or
  an unreadable `role list` exits 1. An `APP` that `role list` does not report, or reports with
  a null `path`, exits 3 with one stderr JSON line `{"app": APP, "error": CODE}`, where `CODE` is
  `unknown-app` or `app-path-missing`; with several, the first such `APP` in the order given. A
  Coordination Kit refusal (exit 3, such as `config-missing` or `config-invalid`) exits 3 with
  the same line and code, or with `{"error": CODE}` when the command names no app or several.
- **Configuration:** an `APP` whose checkout has no `delivery-kit.json` exits 1. An invalid one,
  or one whose path another listed app shares, exits 1 for `deliver`; `check` and `status` report it as
  a problem of that app, and `pause` and `resume` do not load it.
- **Runner:** `run` and `start` exit 3 when a root runner holds the root's locks. `run` exits 130
  on `SIGINT` and 143 on `SIGTERM`. When no app runner is left (none could start, or every one
  stopped with an error) it exits 3 if every app was refused (held app locks) and 1
  otherwise, naming each app's cause.

The main help groups app operations, runner supervision and foreground execution. Use
`help stop` for the stop syntax and default timeout.

## Message recipients

Each app runner sends every delivery event to its app, as a bare app address with
`--default-role`, so it reaches that app's default role. `run` and `start` accept repeatable
`--notify ADDRESS` for other recipients of every app's events, such as `--notify games-workspace`.
Each `start` takes the complete set; without `--notify` there are no other recipients. A
bare app address also carries `--default-role`. The `APP/ROLE` form names one role and goes as
written. Each name is a lowercase letter or digit followed by up to 63 lowercase letters, digits
or hyphens; another form exits 2. Repeated addresses send once, and an address equal to the
event's app adds no second send. Messaging cannot be turned off. See
[Delivery messages](runner.md#delivery-messages).

## App-mode authorization

Trusted local access to the app checkout and the Coordination Kit root authorizes operations.
Use the account with access to the repository, its bus and existing Git and GitHub
authentication. `pause` and `resume` record no requester; attribute a change in the reason or
in the caller's own records.

## Command semantics

- `status [APP...]` prints `{"schema": 1, "apps", "runner"}`, creates no state and exits 0 even
  when an app's configuration has problems. `apps` holds the report of each `APP`, or of every
  delivery app ([App status](#app-status)). `runner` is the root runner report: `status`,
  `identity` (null or only the PID), `identity_status`, `runner_lock_held`, `loop_lock_held`,
  `notify` (the `--notify` addresses of a `current` runner, otherwise null), `provenance`
  ([Status provenance](runner.md#status-provenance)) and `state` (`<root>/.delivery-kit`),
  plus `idle` and `deployment_receipt_blockers` (each prefixed with its app ID and a colon)
  over every delivery app, also with `APP`.
- `deliver` takes a `KEY` of 1 to 256 characters from `A-Z`, `a-z`, `0-9`, `.`, `_`, `:` and
  `-`. Reusing a key returns its existing receipt, `{head, key, state}` plus the outcome fields
  once the runner finishes it ([Delivery request receipts](state.md#delivery-request-receipts)).
  A new key exits 1 when the delivered branch's local HEAD is already pushed or its gate already
  failed. Omitting `--key` or giving an invalid key exits 2.
- `pause` and `resume` persist the desired state approved for the app. Each changes admission
  for subsequent deliveries without starting a runner or terminating an active batch. Each finds
  `APP` in `role list` without loading its `delivery-kit.json` or Git settings, so a
  configuration or remote problem does not prevent a pause. `pause`
  requires `--reason`; `resume` records `resumed` when `--reason` is omitted. A reason must be
  non-blank and at most 4096 characters; another reason exits 2. Stdout is the desired record
  as one JSON line, with `requester` null. Without either, the runner creates the record as
  enabled when it first claims the app ([State](state.md#desired-and-observed-delivery-control)).
- `stop [--timeout SECONDS]`: waits up to `SECONDS` (default 900) until every app is idle,
  then sends `SIGTERM` to the root `runner.json` PID while that PID holds the root
  runner identity token. After the stop action it waits up to another 150 s for the root
  `runner.lock` and `loop.lock` to be free. The result is one JSON line
  `{schema, locksFree, method, pid, stopped}` with `method` `signal` or `none`. Exit 0 when
  stopped with the locks free or when no root runner runs; 1 on a timeout, a PID that does not
  hold the identity or a runner that does not exit, leaving the runner untouched in the first two
  cases. An unreadable or invalid deployment receipt of any app also exits 1 before signalling,
  with `deployment_receipt_blockers` in the result even if both locks are free. `--timeout`
  accepts 1 to 9999999 seconds in decimal without leading zeros. See
  [Supervision](runner.md#supervision).
- `run [--notify ADDRESS]...`: holds the root locks, then starts one app runner per delivery app.
  An app whose configuration fails to load or whose locks are held is logged and left untouched
  while the other apps run.
- `start [--notify ADDRESS]...`: starts nothing and exits 3 while either root lock is held, or 1
  while a deployment receipt of any app is unreadable or invalid or while `check` with no `APP`
  reports a problem, which it prints on stderr. Spawns the running Delivery Kit CLI as
  `run --root ROOT`, with the absolute Coordination Kit root and only the given `--notify` values,
  detached, in the root directory, with output appended to `<root>/.delivery-kit/runner.out`.
  Stdout is one JSON line `{schema, method, pid, started, status}` with `method` `spawn`,
  `started` true and `status` `{running, idle}`. After the launch call returns, the command waits up to 30 s to
  attest startup. It exits 1 if attestation fails or the root runner exits during startup.

For `stop`, an app is idle with no active delivery, deploy retry, CI watch or pending delivery
request; pending Coordination Kit messages never delay it, and a recycled PID is never
signalled. `start` spawns the running Node binary directly in its own session, creates
`<root>/.delivery-kit/` if needed and attests both root locks, a current identity and a
`runner.json` naming the new PID. Neither command changes desired delivery control or starts
any other tool. Both attest the root runner with the status report and `runner.json`; repair a
deployment receipt at the reported path before replacing the runner.

### App status

Each `apps[]` entry of `status` reports one app from its bus:

| Field                                          | Content                                                                                                                                                                              |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `appId`, `config`, `repo`, `state`             | The app ID, the absolute `delivery-kit.json` path, the checkout from `role list` and the app's bus directory.                                                                        |
| `problems`                                     | Configuration problems, as text.                                                                                                                                                     |
| `load_limit`, `load_limit_source`              | The effective [`loadLimit`](configuration.md#app-delivery-kitjson) of `delivery-kit.json` on this machine, and `configured` or `default`; null when the configuration does not load. |
| `status`, `runner_lock_held`, `loop_lock_held` | `running` or `not running`, and whether the app runner holds each bus lock.                                                                                                          |
| `identity`, `identity_status`                  | Null or only the app runner PID, and `current`, `unattested`, `stale`, `absent` or `unreadable`.                                                                                     |
| `config_status`                                | `loaded`, `changed`, `unknown` or null, described below.                                                                                                                             |
| `control`                                      | Desired and observed delivery control ([State](state.md#desired-and-observed-delivery-control)).                                                                                     |
| `delivery`                                     | CI and deployment for the last push ([Recent delivery status](runner.md#recent-delivery-status)).                                                                                    |
| `gate_failed`                                  | The commit SHAs in `gate-failed/`.                                                                                                                                                   |
| `outbox_pending`, `outbox_parked`              | [Messages](runner.md#delivery-messages) waiting to be sent, and messages Coordination Kit refused for good in `outbox/parked/`; null when unreadable.                                |
| `idle`, `idle_blockers`                        | True when `idle_blockers`, listed below, is empty.                                                                                                                                   |
| `deployment_receipt_blockers`                  | The deployment receipt entries of `idle_blockers`.                                                                                                                                   |

`identity_status` is `current` when `runner.lock` is held with the identity record's token,
`unattested` when it is held with another token and `stale` when it is free. Use it and the lock
fields to assess whether the PID is current. Instance tokens stay in the runner state and
`runner.started` messages for attestation. The app runner loads `delivery-kit.json` once at
startup; `config_status` is `loaded` while the file still matches, `changed` when it differs
(the runner keeps the loaded copy until an idle restart), `unknown` when either digest is
unavailable, and null without a current runner.

Each idle blocker is local delivery state. Pending and parked messages never hold back `idle`,
and missing deployment receipts are allowed.

| Blocker                                                                      | Cause                                                                                                                                    |
| ---------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `active_delivery`                                                            | A delivery is running.                                                                                                                   |
| `request_pending:KEY`, `request_started:KEY`                                 | A delivery request is pending or started.                                                                                                |
| `request_unreadable:STEM`                                                    | A request receipt, named by its file name stem, cannot be read.                                                                          |
| `ci_watch:SHA`                                                               | A CI watch is pending or running.                                                                                                        |
| `ci_watch_unrecorded:SHA`                                                    | The last push has no CI record.                                                                                                          |
| `deploy_retry_pending`                                                       | A valid `deploy-pending` receipt awaits its deployment.                                                                                  |
| `deploy_KIND_STATE: PATH (REASON)`                                           | `deploy/prepared.json` (`prepared`) or `deploy-pending` (`pending`) is `unreadable` or `invalid`. Also in `deployment_receipt_blockers`. |
| `identity_unreadable`                                                        | `runner.json` cannot be read; `identity_status` is `unreadable`.                                                                         |
| `ci_dir_unreadable`, `requests_dir_unreadable`, `gate_failed_dir_unreadable` | The `ci/`, `requests/` or `gate-failed/` directory cannot be read. An unreadable directory never counts as empty.                        |

## Coordination Kit commands

Messaging, inboxes, the role registry, harnesses, the work protocol and agent sessions are
[Coordination Kit](https://github.com/andornaut/coordination-kit) commands. Delivery Kit has no
such command; the names are usage errors (exit 2).
