# Commands

The `delivery-kit` CLI manages delivery runners, configuration checks, status and delivery
requests. Every command is one verb followed by its `APP` positional, a Coordination Kit app ID.
There is no all-apps form; a caller that manages several apps runs one command per app.

Delivery Kit requires Coordination Kit 20. Each command resolves the Coordination Kit root from
`--root DIR` or `--root=DIR`, then a nonempty `COORDINATION_KIT_ROOT`, then the working
directory, the same order the Coordination Kit CLI uses. Supply `--root` at most once, before the
`--` option terminator. The command then runs
`<root>/node_modules/@andornaut/coordination-kit/dist/cli.js --root <root>`, first with
`--version --json` and then with `role list`, and takes the app's checkout from the `path` of
its `apps[]` entry. See [Configuration](configuration.md) for where each app keeps its
`delivery-kit.json` and bus.

| Command                          | Purpose                                                                                             |
| -------------------------------- | --------------------------------------------------------------------------------------------------- |
| `status APP`                     | Read-only runner identity, singleton, idle and drain report as one JSON line.                       |
| `check APP`                      | Validate the app's `delivery-kit.json` and hosted workflow pins, with no network or container use.  |
| `deliver APP --key KEY`          | Record a user-authorized one-off delivery of the current local `main` HEAD. The runner performs it. |
| `pause APP --reason TEXT`        | Persist paused delivery control with its reason.                                                    |
| `resume APP [--reason TEXT]`     | Persist enabled delivery control with its reason.                                                   |
| `start APP [--notify ADDR]...`   | Start one detached resident runner for the app.                                                     |
| `stop APP [--timeout SECONDS]`   | Wait until the app's runner is idle and drained, then stop it by signal.                            |
| `run APP [--notify ADDR]...`     | The resident runner for one app, in the foreground.                                                 |
| `help`, `--help`, `--version`    | Usage and version.                                                                                  |
| `COMMAND --help`, `help COMMAND` | Show the syntax and purpose of one command.                                                         |

## Output

Every command that agents and kits parse prints one JSON line on stdout. Errors, refusals and
usage go to stderr with the exit codes below, and stdout stays empty unless noted.

| Command                       | Stdout                                                                            |
| ----------------------------- | --------------------------------------------------------------------------------- |
| `status APP`                  | JSON: the app's status object plus absolute `config`, `repo` and `state`.         |
| `check APP`                   | JSON: `{schema, appId, config, ok, problems, repo, state}`, also when it exits 1. |
| `deliver APP --key KEY`       | JSON: the delivery request receipt.                                               |
| `pause APP`, `resume APP`     | JSON: the desired control record.                                                 |
| `start APP`                   | JSON: `{schema, appId, pid, method, status}`.                                     |
| `stop APP`                    | JSON: `{schema, appId, pid, method, stopped, locksFree}`, also when it exits 1.   |
| `run APP`                     | Nothing: the resident writes text log lines to `bus/runner.log`.                  |
| `--version --json`            | JSON: `{"version": VERSION}`.                                                     |
| `--version`, `help`, `--help` | Text, for people.                                                                 |

`check APP` validates the app's `delivery-kit.json`, including that its `app` field equals
`APP`. It also compares Delivery Kit reusable workflow and action calls within
`.github/workflows/` to the installed package's `SOURCE_COMMIT`. Use the same full commit SHA
in each hosted call. It prints `{"schema": 1, "appId", "config", "ok", "problems", "repo",
"state"}`, where `config`, `repo` and `state` are absolute paths and `problems` lists each
problem as text, and repeats each problem on stderr prefixed `delivery-kit:`. It exits 0 with no
problems, 1 with any problem and 2 for a usage error. A configuration that cannot be read or
fails validation is reported as a problem.

Exit status is 0 on success, 1 for invalid configuration, a failed precondition or an unavailable
read, 2 for a usage error or an unexpected failure, and 3 for a refusal. Errors and refused
delivery requests go to stderr prefixed `delivery-kit:`.

- **App resolution:** a missing Coordination Kit CLI, a version outside `>=20.0.0 <21.0.0` or
  an unreadable `role list` exits 1. An `APP` that `role list` does not report, or reports with
  a null `path`, exits 3 with one stderr JSON line `{"app": APP, "error": CODE}`, where `CODE` is
  `unknown-app` or `app-path-missing`. A Coordination Kit refusal (exit 3, such as
  `config-missing` or `config-invalid`) exits 3 with the same line and code.
- **Configuration:** a missing `delivery-kit.json` exits 1 and names both places it can live. An
  invalid one, or one whose `app` differs from `APP`, exits 1 for every command except `check`,
  which reports it as a problem.
- **Runner:** `run` exits 3 for held singleton locks or an unmigrated legacy outbox, 130 on
  `SIGINT` and 143 on `SIGTERM`.

The main help groups app operations, runner supervision and foreground execution. Use
`help stop` for the stop syntax and default timeout. The forms removed in 15.0 (`apps`,
`check-config`, `request`, `control`, the `runner` group, `--app`, `--repo`, `--state`,
`--config` and `--coordination-root`) are usage errors (exit 2); see
[Upgrading to 15.0](../guides/upgrading.md#upgrading-to-150).

## Message recipients

The runner sends every delivery event to `APP`, the app it runs, as a bare app address with
`--default-role`, so it reaches that app's default role. `run` and `start` accept repeatable
`--notify ADDR` for other recipients, such as `--notify games-workspace`. A bare app address
also carries `--default-role`. The `APP/ROLE` form names one role and goes as written. Each
name is a lowercase letter or digit followed by up to 63 lowercase letters, digits or hyphens;
another form exits 2. Repeated addresses send once, and an address equal to `APP` adds no
second send. Messaging cannot be turned off. See [Delivery messages](runner.md#delivery-messages).

## App-mode authorization

Trusted local access to the app checkout and the Coordination Kit root authorizes operations.
Use the account with access to the repository, its bus and existing Git and GitHub
authentication. `pause` and `resume` record no requester; attribute a change in the reason or
in the caller's own records.

## Command semantics

- `status APP` and `check APP` print absolute `config` (the `delivery-kit.json` in use), `repo`
  (the checkout from `role list`) and `state` (the bus directory). Neither creates state.
- `deliver` takes a `KEY` of 1 to 256 characters from `A-Z`, `a-z`, `0-9`, `.`, `_`, `:` and
  `-`. Reusing a key returns its existing receipt, `{head, key, state}` plus the outcome fields
  once the runner finishes it. An invalid key exits 1. Omitting `--key` exits 2.
- `pause` and `resume` persist the desired state approved for the app. Each changes admission
  for subsequent deliveries without starting a runner or terminating an active batch. `pause`
  requires `--reason`; `resume` records `resumed` when `--reason` is omitted. A reason must be
  non-blank and at most 4096 characters. Stdout is the desired record as one JSON line, with
  `requester` null.
- `status APP`: an unreadable `ci/`, `requests/` or `gate-failed/` directory is
  a blocker, never an empty one, and a corrupt `runner.identity.json` reports `identity_status`
  `unreadable` with the `identity_unreadable` blocker. The runner loads `delivery-kit.json` once
  at startup; `config_status` is `loaded` while the file still matches, `changed` when it differs
  (the runner keeps the loaded copy until an idle restart), `unknown` when either digest is
  unavailable, and `null` without a current runner.
  The JSON report includes `appId`. The `identity` field is null when no identity record can be read
  and otherwise contains only the PID. Use `identity_status` and the lock fields to assess whether
  that PID is current, and `provenance` for build evidence. Control observations report their state,
  SHA and timestamp. Instance tokens stay in the runner state and `runner.started` messages for
  attestation. `outbox_pending` counts the [Coordination Kit messages](runner.md#delivery-messages)
  waiting to be sent, or is null when `outbox/` cannot be read. `outbox_parked` counts the
  messages Coordination Kit refused for good in `outbox/parked/`, or is null when it cannot be
  read. Pending and parked messages never hold back `idle` or `drained`, which are based on local
  delivery state.
  An unreadable or invalid `deploy-pending` or `deploy/prepared.json` is listed with its
  path and reason in `deployment_receipt_blockers` and `idle_blockers`. Missing receipts
  are allowed. A valid pending deployment remains an ordinary drain blocker. A running delivery
  adds `active_delivery`, and a pending or started delivery request adds
  `request_pending:KEY` or `request_started:KEY`; an unreadable receipt adds
  `request_unreadable:STEM` with its file name stem.
- `stop APP [--timeout SECONDS]`: waits up to `SECONDS` (default 900) until the
  runner is idle and drained, then sends
  `SIGTERM` to the `runner.json` PID while that PID holds the runner identity token. After the
  stop action it waits up to another 150 s for `runner.lock` and `loop.lock` to be free. The
  result is one JSON line `{schema, appId, pid, method, stopped, locksFree}` with `method`
  `signal` or `none`.
  Exit 0 when stopped with the locks free or when no runner runs; 1 on a timeout, a PID that does
  not hold the identity or a runner that does not exit, leaving the runner untouched in the first
  two cases. An unreadable or invalid deployment receipt also exits 1 before signalling, with
  `deployment_receipt_blockers` in the result even if both locks are free.
  `--timeout` accepts 1 to 9999999 seconds in decimal without leading zeros. See
  [Supervision](runner.md#supervision).
- `run APP`: exits 3 before writing runner state if the legacy outbox check fails. A
  refused singleton start also exits 3.
- `start APP [--notify ADDR]...`: exits 1 and starts nothing while either lock is held, a
  deployment receipt is unreadable or invalid, or the legacy outbox check fails. Spawns the
  running Delivery Kit CLI as `run APP --root ROOT`, with the absolute Coordination Kit root and
  the same `--notify` values, detached from the app checkout, with output appended to
  `bus/runner.out`. Stdout is one JSON line `{schema, appId, pid, method, status}` with
  `method` `spawn` and `status`
  `{running, idle}`. After the launch call returns, the command waits up to
  30 s to attest startup. It exits 1 if attestation fails.

## Moved commands

The `inbox`, `message`, `ledger`, `harness`, `protocol`, `claude` and `codex` groups moved to
Coordination Kit in 5.0. From 8.0, their former Delivery Kit forms exit 2 with standard usage.
See the command mapping in [Upgrading to 5.0](../guides/upgrading.md#upgrading-to-50).
