# Commands

The `delivery-kit` CLI manages delivery runners, configuration checks, status and requests.

Delivery commands resolve the workspace root from `--root DIR` or `--root=DIR`, then
`DELIVERY_KIT_ROOT`, then the working directory. Supply `--root` at most once, before the
`--` option terminator. The workspace configuration determines which
[authorization rules](#app-mode-authorization) apply.

- `apps` lists every configured app.
- `check-config` checks all configured apps when `--app` is omitted.
- `status` uses the sole configured app when `--app` is omitted. In a multi-app workspace,
  use `--app ID`.
- `run`, `runner start`, `runner stop`, `control`, and `request` require
  `--app ID` even when the workspace contains one app. Omission is a usage error (exit 2).

| Command                                                                   | Purpose                                                                                                                   |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `apps`                                                                    | List the configured apps with their repository and bus paths as one JSON line.                                            |
| `run --app ID`                                                            | The resident runner for one app.                                                                                          |
| `runner stop --app ID [--timeout SECONDS]`                                | Wait until the app's runner is idle and drained, then stop it by signal.                                                  |
| `runner start --app ID`                                                   | Start one detached resident runner for the app.                                                                           |
| `status [--app ID]`                                                       | Read-only runner identity, singleton, idle and drain report as one JSON line.                                             |
| `control --app ID --state enabled\|paused --reason TEXT --requester ROLE` | Persist desired delivery control with its reason and requesting role.                                                     |
| `check-config [--app ID]`                                                 | Validate the workspace layout and each selected `delivery-kit.json` together, with no Git, network or container activity. |
| `request --app ID --id SAFE_ID`                                           | Record an operator-authorized one-off departure of the current local `main` HEAD. The runner performs it.                 |
| `help`, `--help`, `--version`                                             | Usage and version.                                                                                                        |
| `COMMAND --help`                                                          | Show the syntax and purpose of one command, including a runner verb.                                                      |

`check-config` reads the selected [workspace configuration](configuration.md#workspace-configuration)
and the selected app configurations.
It also compares Delivery Kit reusable workflow and action calls within
`.github/workflows/` to the installed package's `SOURCE_COMMIT`. Use the same
full commit SHA in each hosted call.

Exit status is 0 on success, 1 for invalid configuration, a failed precondition or an unavailable
read, 2 for a usage error or an unexpected failure, and 3 for a refused `run` (held singleton locks or an
unmigrated legacy outbox). `run` exits 130 on `SIGINT` and 143 on `SIGTERM`. Errors, a
refused runner start and a refused request go to stderr prefixed `delivery-kit:`. The main
help groups app operations, runner supervision and foreground execution. Use
`runner --help` for supervision commands, or `help runner stop` for the
stop syntax and default timeout.

## App-mode authorization

Trusted local access to the workspace authorizes operations. Use the account
with access to the configured repositories, bus paths and existing Git and
GitHub authentication. Supply `--requester ROLE` on every `control` call
to record explicit local attribution. The label identifies the requester in
the control record.

## Command semantics

- `apps` prints `{"schema":1,"apps":[{"id","name","path","bus"}]}` sorted by ID, with the
  absolute app repository and bus directory from the validated `delivery-workspace.json`. It
  reads no Git, network, container, lock or session state. Invalid configuration exits 1.
- `request` takes a `SAFE_ID` starting with an ASCII letter or digit, followed by up to 63
  ASCII letters, digits, underscores or hyphens. Reusing an ID returns its existing receipt.
  An invalid ID exits 1. Omitting `--id` exits 2.
- `control` persists the desired state approved for the app. The command changes
  admission for subsequent departures without starting a runner or terminating an active batch.
  `reason` must be non-blank and at most 4096 characters. Stdout is the desired record as one JSON line.
- `status --app ID`: an unreadable `ci/`, `requests/` or `gate-failed/` directory is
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
  are allowed. A valid pending deployment remains an ordinary drain blocker.
- `runner stop --app ID [--timeout SECONDS]`: waits up to `SECONDS` (default 900) until the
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
- `run --app ID`: exits 3 before writing runner state if the legacy outbox check fails. A
  refused singleton start also exits 3.
- `runner start --app ID`: exits 1 and starts nothing while either lock is held, a deployment
  receipt is unreadable or invalid, or the legacy outbox check fails. Spawns
  the app's installed Delivery Kit CLI detached with output appended to
  `bus/runner.out`. Stdout is one JSON line `{schema, appId, pid, method, status}` with
  `method` `spawn` and `status`
  `{running, idle}`. After the launch call returns, the command waits up to
  30 s to attest startup. It exits 1 if attestation fails.

## Moved commands

The `inbox`, `message`, `ledger`, `harness`, `protocol`, `claude` and `codex` groups moved to
Coordination Kit in 5.0. From 8.0, their former Delivery Kit forms exit 2 with standard usage.
See the command mapping in [Upgrading to 5.0](../guides/upgrading.md#upgrading-to-50).
