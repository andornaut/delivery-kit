# Commands

The `delivery-kit` CLI manages delivery runners, configuration checks, status and delivery
requests. Every command is one verb followed by its `APP` positional, the app ID from
`delivery-workspace.json`.

Delivery commands resolve the workspace root from `--root DIR` or `--root=DIR`, then
`DELIVERY_KIT_ROOT`, then the working directory. Supply `--root` at most once, before the
`--` option terminator. The workspace configuration determines which
[authorization rules](#app-mode-authorization) apply.

- `status` and `check` cover every configured app when `APP` is omitted.
- `deliver`, `pause`, `resume`, `start`, `stop` and `run` require `APP` even when the workspace
  contains one app. Omission is a usage error (exit 2).

| Command                          | Purpose                                                                                                                   |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `status [APP]`                   | Read-only runner identity, singleton, idle and drain report as one JSON line, for one app or every app.                   |
| `check [APP]`                    | Validate the workspace layout and each selected `delivery-kit.json` together, with no Git, network or container activity. |
| `deliver APP --key KEY`          | Record a user-authorized one-off delivery of the current local `main` HEAD. The runner performs it.                       |
| `pause APP --reason TEXT`        | Persist paused delivery control with its reason.                                                                          |
| `resume APP [--reason TEXT]`     | Persist enabled delivery control with its reason.                                                                         |
| `start APP`                      | Start one detached resident runner for the app.                                                                           |
| `stop APP [--timeout SECONDS]`   | Wait until the app's runner is idle and drained, then stop it by signal.                                                  |
| `run APP`                        | The resident runner for one app, in the foreground.                                                                       |
| `help`, `--help`, `--version`    | Usage and version.                                                                                                        |
| `COMMAND --help`, `help COMMAND` | Show the syntax and purpose of one command.                                                                               |

## Output

Every command that agents and kits parse prints one JSON line on stdout. Errors, refusals and
usage go to stderr with the exit codes below, and stdout stays empty unless noted.

| Command                       | Stdout                                                                                          |
| ----------------------------- | ----------------------------------------------------------------------------------------------- |
| `status APP`                  | JSON: the app's status object.                                                                  |
| `status`                      | JSON: `{"schema": 1, "apps": [...]}`, each entry the `status APP` object plus `path` and `bus`. |
| `check [APP]`                 | JSON: `{"schema": 1, "ok": BOOL, "apps": [{"appId", "problems"}]}`, also when it exits 1.       |
| `deliver APP --key KEY`       | JSON: the delivery request receipt.                                                             |
| `pause APP`, `resume APP`     | JSON: the desired control record.                                                               |
| `start APP`                   | JSON: `{schema, appId, pid, method, status}`.                                                   |
| `stop APP`                    | JSON: `{schema, appId, pid, method, stopped, locksFree}`, also when it exits 1.                 |
| `run APP`                     | Nothing: the resident writes text log lines to `bus/runner.log`.                                |
| `--version --json`            | JSON: `{"version": VERSION}`.                                                                   |
| `--version`, `help`, `--help` | Text, for people.                                                                               |

`check` reads the selected [workspace configuration](configuration.md#workspace-configuration)
and the selected app configurations.
It also compares Delivery Kit reusable workflow and action calls within
`.github/workflows/` to the installed package's `SOURCE_COMMIT`. Use the same
full commit SHA in each hosted call. When `coordination-kit.json` is at the workspace root, an
app with no [`notify`](configuration.md#workspace-configuration) recipients is a problem. It
prints `{"schema": 1, "ok": BOOL, "apps": [...]}` with one `{"appId", "problems"}` entry per
checked app, sorted by app ID, where `problems` lists each problem as text, and repeats each problem on stderr prefixed `delivery-kit:`. Any problem
exits 1. An unreadable or invalid `delivery-workspace.json` exits 1 with nothing on stdout, and
an unknown `APP` exits 2.

Exit status is 0 on success, 1 for invalid configuration, a failed precondition or an unavailable
read, 2 for a usage error or an unexpected failure, and 3 for a refused `run` (held singleton locks or an
unmigrated legacy outbox). `run` exits 130 on `SIGINT` and 143 on `SIGTERM`. Errors, a
refused runner start and a refused delivery request go to stderr prefixed `delivery-kit:`. The
main help groups app operations, runner supervision and foreground execution. Use
`help stop` for the stop syntax and default timeout. The forms removed in 15.0 (`apps`,
`check-config`, `request`, `control`, the `runner` group and `--app`) are usage errors (exit 2);
see [Upgrading to 15.0](../guides/upgrading.md#upgrading-to-150).

## App-mode authorization

Trusted local access to the workspace authorizes operations. Use the account
with access to the configured repositories, bus paths and existing Git and
GitHub authentication. `pause` and `resume` record no requester; attribute a
change in the reason or in the caller's own records.

## Command semantics

- `status` with no `APP` prints `{"schema": 1, "apps": [...]}` with one entry per configured
  app, sorted by app ID. Each entry is exactly the object `status APP` prints, plus `path` and
  `bus`, the absolute app repository and bus directory from the validated
  `delivery-workspace.json`. An invalid workspace or app configuration exits 1 and prints
  nothing on stdout.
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
- `start APP`: exits 1 and starts nothing while either lock is held, a deployment
  receipt is unreadable or invalid, or the legacy outbox check fails. Spawns
  the app's installed Delivery Kit CLI as `run APP`, detached, with output appended to
  `bus/runner.out`. Stdout is one JSON line `{schema, appId, pid, method, status}` with
  `method` `spawn` and `status`
  `{running, idle}`. After the launch call returns, the command waits up to
  30 s to attest startup. It exits 1 if attestation fails.

## Moved commands

The `inbox`, `message`, `ledger`, `harness`, `protocol`, `claude` and `codex` groups moved to
Coordination Kit in 5.0. From 8.0, their former Delivery Kit forms exit 2 with standard usage.
See the command mapping in [Upgrading to 5.0](../guides/upgrading.md#upgrading-to-50).
