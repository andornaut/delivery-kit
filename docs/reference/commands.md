# Commands

The `delivery-kit` CLI manages the root runner, configuration checks, status and delivery
requests. Each command is one verb, then an `APP` positional where the command takes one: a
Coordination Kit app ID.

Delivery Kit requires Coordination Kit 20. Each command resolves the Coordination Kit root from
`--root DIR` or `--root=DIR`, then a nonempty `COORDINATION_KIT_ROOT`, then the working
directory, the same order the Coordination Kit CLI uses. Supply `--root` at most once, before the
`--` option terminator. The command then runs
`<root>/node_modules/@andornaut/coordination-kit/dist/cli.js --root <root>`, first with
`--version --json` and then with `role list`. A delivery app is a listed app whose checkout, the
`path` of its `apps[]` entry, holds `delivery-kit.json`. Listed apps without that file, or with a
null `path`, are ignored unless named as `APP`. One root runner runs every delivery app of the
root. See [Configuration](configuration.md) for `delivery-kit.json` and [State](state.md) for
`<root>/.delivery-kit/`.

| Command                          | Purpose                                                                                             |
| -------------------------------- | --------------------------------------------------------------------------------------------------- |
| `status [APP]`                   | Read-only root runner and app report as one JSON line.                                              |
| `check [APP]`                    | Validate each app's `delivery-kit.json` and hosted workflow pins, with no network or container use. |
| `deliver APP --key KEY`          | Record a user-authorized one-off delivery of the current local `main` HEAD. The runner performs it. |
| `pause APP --reason TEXT`        | Persist paused delivery control with its reason.                                                    |
| `resume APP [--reason TEXT]`     | Persist enabled delivery control with its reason.                                                   |
| `start [--notify ADDR]...`       | Start the detached root runner.                                                                     |
| `stop [--timeout SECONDS]`       | Wait until every app is idle and drained, then stop the root runner by signal.                      |
| `run [--notify ADDR]...`         | The root runner, in the foreground.                                                                 |
| `help`, `--help`, `--version`    | Usage and version.                                                                                  |
| `COMMAND --help`, `help COMMAND` | Show the syntax and purpose of one command.                                                         |

## Output

Every command that agents and kits parse prints one JSON line on stdout. Errors, refusals and
usage go to stderr with the exit codes below, and stdout stays empty unless noted.

| Command                       | Stdout                                                                               |
| ----------------------------- | ------------------------------------------------------------------------------------ |
| `status [APP]`                | JSON: `{schema, apps, runner}`.                                                      |
| `check [APP]`                 | JSON: `{schema, apps, ok, problems}`, also when it exits 1.                          |
| `deliver APP --key KEY`       | JSON: the delivery request receipt.                                                  |
| `pause APP`, `resume APP`     | JSON: the desired control record.                                                    |
| `start`                       | JSON: `{schema, method, pid, started, status}`.                                      |
| `stop`                        | JSON: `{schema, locksFree, method, pid, stopped}`, also when it exits 1.             |
| `run`                         | Nothing: the root runner writes text log lines to `<root>/.delivery-kit/runner.log`. |
| `--version --json`            | JSON: `{"version": VERSION}`.                                                        |
| `--version`, `help`, `--help` | Text, for people.                                                                    |

`check [APP]` validates the `delivery-kit.json` of `APP`, or of every delivery app, including
that its `app` field equals the listed app ID. It also compares Delivery Kit reusable workflow
and action calls within each checkout's `.github/workflows/` to the running package's
`SOURCE_COMMIT`. Use the same full commit SHA in each hosted call. It prints
`{"schema": 1, "apps", "ok", "problems"}`. Each `apps[]` entry is `{appId, config, problems}`
with the absolute `config` path. The top-level `problems` holds root problems: a scheduled minute
that two apps of the root share, named with the minute and the apps (with `APP`, only those
involving `APP`). Each problem is text and is repeated on stderr prefixed `delivery-kit:`. It
exits 0 with no problems, 1 with any problem and 2 for a usage error. A configuration that cannot
be read or fails validation is reported as a problem.

Exit status is 0 on success, 1 for invalid configuration, a failed precondition or an unavailable
read, 2 for a usage error or an unexpected failure, and 3 for a refusal. Errors and refused
delivery requests go to stderr prefixed `delivery-kit:`.

- **App resolution:** a missing Coordination Kit CLI, a version outside `>=20.0.0 <21.0.0` or
  an unreadable `role list` exits 1. An `APP` that `role list` does not report, or reports with
  a null `path`, exits 3 with one stderr JSON line `{"app": APP, "error": CODE}`, where `CODE` is
  `unknown-app` or `app-path-missing`. A Coordination Kit refusal (exit 3, such as
  `config-missing` or `config-invalid`) exits 3 with the same line and code, or with
  `{"error": CODE}` when the command names no app.
- **Configuration:** an `APP` whose checkout has no `delivery-kit.json` exits 1. An invalid one,
  or one whose `app` differs from `APP`, exits 1 for `deliver`, `pause` and `resume`; `check` and
  `status` report it as a problem of that app.
- **Runner:** `run` exits 3 when another root runner holds the root's locks, 130 on `SIGINT` and
  143 on `SIGTERM`. When no app runner is left (none could start, or every one stopped with an
  error) it exits 3 if every app was refused (held app locks or an unmigrated legacy outbox) and 1
  otherwise, naming each app's cause.

The main help groups app operations, runner supervision and foreground execution. Use
`help stop` for the stop syntax and default timeout. The forms removed in 15.0 (`apps`,
`check-config`, `request`, `control`, the `runner` group, `APP` on `run`, `start` and `stop`,
`--app`, `--repo`, `--state`, `--config` and `--coordination-root`) are usage errors (exit 2);
see [Upgrading to 15.0](../guides/upgrading.md#upgrading-to-150).

## Message recipients

Each app runner sends every delivery event to its app, as a bare app address with
`--default-role`, so it reaches that app's default role. `run` and `start` accept repeatable
`--notify ADDR` for other recipients of every app's events, such as `--notify games-workspace`. A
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

- `status [APP]` prints `{"schema": 1, "apps", "runner"}` and creates no state. `runner` is the
  root runner report: `status`, `identity` (null or only the PID), `identity_status`,
  `runner_lock_held`, `loop_lock_held`, `provenance` and `state` (`<root>/.delivery-kit`), plus
  `idle`, `drained` and `deployment_receipt_blockers` (each prefixed with its app ID and a colon)
  over every delivery app, also with `APP`. `apps` holds the report of `APP`, or of every
  delivery app, described below. `status` exits 0 when an app's configuration has problems.
- Each `apps[]` entry has `appId`, absolute `config`, `repo` (the checkout from `role list`) and
  `state` (the app's bus), the configuration `problems`, and the app runner fields below.
  An unreadable `ci/`, `requests/` or `gate-failed/` directory is a blocker, never an empty one,
  and a corrupt `runner.identity.json` reports `identity_status` `unreadable` with the
  `identity_unreadable` blocker. The app runner loads `delivery-kit.json` once at startup;
  `config_status` is `loaded` while the file still matches, `changed` when it differs (the runner
  keeps the loaded copy until an idle restart), `unknown` when either digest is unavailable, and
  `null` without a current runner. The `identity` field is null when no identity record can be
  read and otherwise contains only the PID. Use `identity_status` and the lock fields to assess
  whether that PID is current. Control observations report their state, SHA and timestamp.
  Instance tokens stay in the runner state and `runner.started` messages for attestation.
  `outbox_pending` counts the [Coordination Kit messages](runner.md#delivery-messages) waiting to
  be sent, or is null when `outbox/` cannot be read. `outbox_parked` counts the messages
  Coordination Kit refused for good in `outbox/parked/`, or is null when it cannot be read.
  Pending and parked messages never hold back `idle` or `drained`, which are based on local
  delivery state. An unreadable or invalid `deploy-pending` or `deploy/prepared.json` is listed
  with its path and reason in `deployment_receipt_blockers` and `idle_blockers`. Missing receipts
  are allowed. A valid pending deployment remains an ordinary drain blocker. A running delivery
  adds `active_delivery`, and a pending or started delivery request adds `request_pending:KEY` or
  `request_started:KEY`; an unreadable receipt adds `request_unreadable:STEM` with its file name
  stem. An unmigrated legacy `bus/events` outbox, which keeps the app runner from starting, adds
  `events_legacy_outbox`, or `events_legacy_outbox_unreadable` when it cannot be checked.
- `deliver` takes a `KEY` of 1 to 256 characters from `A-Z`, `a-z`, `0-9`, `.`, `_`, `:` and
  `-`. Reusing a key returns its existing receipt, `{head, key, state}` plus the outcome fields
  once the runner finishes it. An invalid key exits 1. Omitting `--key` exits 2.
- `pause` and `resume` persist the desired state approved for the app. Each changes admission
  for subsequent deliveries without starting a runner or terminating an active batch. `pause`
  requires `--reason`; `resume` records `resumed` when `--reason` is omitted. A reason must be
  non-blank and at most 4096 characters. Stdout is the desired record as one JSON line, with
  `requester` null.
- `stop [--timeout SECONDS]`: waits up to `SECONDS` (default 900) until every app is idle and
  drained, then sends `SIGTERM` to the root `runner.json` PID while that PID holds the root
  runner identity token. After the stop action it waits up to another 150 s for the root
  `runner.lock` and `loop.lock` to be free. The result is one JSON line
  `{schema, locksFree, method, pid, stopped}` with `method` `signal` or `none`. Exit 0 when
  stopped with the locks free or when no root runner runs; 1 on a timeout, a PID that does not
  hold the identity or a runner that does not exit, leaving the runner untouched in the first two
  cases. An unreadable or invalid deployment receipt of any app also exits 1 before signalling,
  with `deployment_receipt_blockers` in the result even if both locks are free. `--timeout`
  accepts 1 to 9999999 seconds in decimal without leading zeros. See
  [Supervision](runner.md#supervision).
- `run [--notify ADDR]...`: holds the root locks, then starts one app runner per delivery app.
  An app whose configuration fails to load, whose locks are held or whose legacy outbox check
  fails is logged and left untouched while the other apps run.
- `start [--notify ADDR]...`: exits 1 and starts nothing while either root lock is held or a
  deployment receipt of any app is unreadable or invalid. Spawns the running Delivery Kit CLI as
  `run --root ROOT`, with the absolute Coordination Kit root and the same `--notify` values,
  detached from the root, with output appended to `<root>/.delivery-kit/runner.out`. Stdout is
  one JSON line `{schema, method, pid, started, status}` with `method` `spawn`, `started` true
  and `status` `{running, idle}`. After the launch call returns, the command waits up to 30 s to
  attest startup. It exits 1 if attestation fails or the root runner exits during startup.

## Moved commands

The `inbox`, `message`, `ledger`, `harness`, `protocol`, `claude` and `codex` groups moved to
Coordination Kit in 5.0. From 8.0, their former Delivery Kit forms exit 2 with standard usage.
See the command mapping in [Upgrading to 5.0](../guides/upgrading.md#upgrading-to-50).
