# Commands

The `delivery-kit` CLI manages delivery runners, configuration checks, status and requests.

Delivery commands resolve the workspace root from `--root DIR` or `--root=DIR`, then
`DELIVERY_KIT_ROOT`, then the working directory. Supply `--root` at most once, before the
`--` option terminator. Select an app with `--app ID`. The separate Coordination Kit
subprocess selector depends on the installed reader version
([wire contract](runner.md#coordinator-cli-seam)).
The workspace configuration determines which [authorization rules](#app-mode-authorization)
apply.
`check-config` checks all configured apps when no ID is supplied.

| Command                                                                     | Purpose                                                                                                                         |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `run --app ID`, `runner run --app ID`                                       | The resident runner for one app.                                                                                                |
| `runner stop --app ID [--timeout SECONDS]`                                  | Wait until the app's runner is idle and drained, then stop it by signal.                                                        |
| `runner start --app ID`                                                     | Start one detached resident runner for the app.                                                                                 |
| `status [--app ID] [--resources]`                                           | Read-only runner identity, singleton, idle and drain report as one JSON line. `--resources` prints the resource report instead. |
| `status --scope app:ID [--resources]`                                       | Select the app by scope for the same status report.                                                                             |
| `control --app ID --state enabled\|paused --reason TEXT [--requester ROLE]` | Persist desired delivery control with its reason and requesting role.                                                           |
| `check-config [--app ID]`                                                   | Validate the workspace layout and each selected `delivery-kit.json` together, with no Git, network or container activity.       |
| `request --app ID --id SAFE_ID`                                             | Record an operator-authorized one-off departure of the current local `main` HEAD. The runner performs it.                       |
| `help`, `--help`, `--version`                                               | Usage and version.                                                                                                              |
| `COMMAND --help`                                                            | Show the syntax and purpose of one command, including a runner verb.                                                            |

`check-config` reads the selected [workspace configuration](configuration.md#workspace-configuration)
and validates its registry and route when those files are present.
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

Write access to the trusted workspace authorizes ordinary delivery commands.
In an `apps` workspace, the adapter checks that `operations.<appId>.busOwner`
names an active role free of holds. Coordination Kit checks native bindings
when review or event delivery actually targets a native conversation.

Coordinated `control` records the explicit `--requester ROLE` when supplied
and defaults to the configured bus owner. Standalone `control` requires
`--requester ROLE` for attribution.
See [Configuration](configuration.md#optional-coordinated-adapter) and
[Supervision](runner.md#supervision).

## Command semantics

- `request` takes a `SAFE_ID` starting with an ASCII letter or digit, followed by up to 63
  ASCII letters, digits, underscores or hyphens. Reusing an ID returns its existing receipt.
  An invalid ID exits 1. Omitting `--id` exits 2.
- `control` persists the desired state approved for the app. The command changes
  admission for subsequent departures without starting a runner or terminating an active batch.
  `reason` must be non-blank and at most 4096 characters. Stdout is the desired record as one JSON line.
- `status --scope app:ID` and `status --scope ID` select one app with the same report as
  `status --app ID`. Without a selector, status uses the sole configured app. Multi-app
  workspaces require a selector. Add `--resources` to print the resource report in place
  of JSON. Commands that change state require an explicit app.
- `status --app ID`: an unreadable `ci/`, `requests/` or `gate-failed/` directory or event log is
  a blocker, never an empty one, and a corrupt `runner.identity.json` reports `identity_status`
  `unreadable` with the `identity_unreadable` blocker. The runner loads `delivery-kit.json` once
  at startup; `config_status` is `loaded` while the file still matches, `changed` when it differs
  (the runner keeps the loaded copy until an idle restart), `unknown` when either digest is
  unavailable, and `null` without a current runner.
  The JSON report includes `appId`. The `identity` field is null when no identity record can be read
  and otherwise contains only the PID. Use `identity_status` and the lock fields to assess whether
  that PID is current, and `provenance` for build evidence. Control observations report their state,
  SHA and timestamp. Instance tokens stay in the runner state and event journal for attestation.
  `observer_adoption` is `current`, `stale` or `unknown`, derived from bus/ alone: `current` when
  the latest `runner.started` carries the running token, the cursor shows that line ingested and
  the last seen coordinator CLI is in range, and `stale` when that token differs.
  `observer_adoption_reason` is null for `current` and otherwise one of `runner_not_current`,
  `log_unreadable`, `no_runner_started`, `token_differs`, `cli_unseen`, `cli_out_of_range` or
  `not_ingested`; see [Observer adoption](runner.md#observer-adoption). `coordination_kit` retains the compatibility field with `bundled: null` and the supported app protocol range; see [Pin guard](runner.md#pin-guard).
  `coordinator_cli` reports the last coordinator CLI identity a seam result carried, from
  `bus/seam.json`: `{version, distSha256, seenAt, supported}`, where `supported` tests `version`
  against the workspace's supported CLI range, and every field is null before the runner has seen one; see
  [Coordinator CLI seam](runner.md#coordinator-cli-seam).
  `events` reports `{file, size, cursorOffset, rotated, torn, drained}`. `size` is 0 without a log
  and null when unreadable. `cursorOffset` is null without a valid cursor. `rotated` lists logs
  awaiting ingest, and `torn` is true when the last line has no newline. `events.drained` is true
  when the log and cursor have no blockers. An absent or empty log can be drained without a
  cursor when the bus directory is readable. Reporter blockers include `events_uningested:BYTES`,
  `events_rotated:N`,
  `events_torn`, `events_cursor_invalid`, `events_cursor_ahead`, `events_cursor_rotated` (the
  cursor names a rotated log), `events_cursor_unmatched` (it names no file present),
  `events_unreadable` and `events_dir_unreadable` (the bus directory is missing or unreadable). The reporter blocker `events_legacy_outbox`
  indicates a 6.0 `bus/events` outbox that needs the [6.1.2 migration](../guides/upgrading.md#upgrading-to-80).
  `events_legacy_outbox_unreadable` means the path could not be checked. Top-level `drained`
  requires no reporter or idle blockers. See [Event log](runner.md#event-log).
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
  `{running, idle, coordinator_cli}`. After the launch call returns, the command waits up to
  30 s to attest startup. It exits 1 if attestation fails.

## Moved commands

The `inbox`, `message`, `ledger`, `harness`, `protocol`, `claude` and `codex` groups moved to
Coordination Kit in 5.0. From 8.0, their former Delivery Kit forms exit 2 with standard usage.
See the command mapping in [Upgrading to 5.0](../guides/upgrading.md#upgrading-to-50).
