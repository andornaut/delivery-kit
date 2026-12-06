# Commands

The `delivery-kit` CLI manages delivery runners, configuration checks, status and requests.

Delivery commands resolve the workspace root from `--root DIR` or `--root=DIR`, then
`DELIVERY_KIT_ROOT`, then the working directory. Supply `--root` at most once, before the
`--` option terminator. Select an app with
`--app ID`. Delivery Kit also accepts `--game ID` as a compatibility alias. Supply only one
selector. The separate Coordination Kit subprocess selector depends on the installed reader
version ([wire contract](runner.md#coordinator-cli-seam)).
The workspace configuration determines which [authorization rules](#app-mode-authorization)
apply.
`check-config` checks all configured apps when no ID is supplied.

| Command                                                                   | Purpose                                                                                                                         |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `run --app ID`                                                            | The resident runner for one app.                                                                                                |
| `runner unit --app ID`                                                    | Print the optional systemd user unit for the app's resident runner without installing it.                                       |
| `runner stop --app ID [--timeout SECONDS]`                                | Wait until the app's runner is idle and drained, then stop it through its unit or by signal.                                    |
| `runner start --app ID`                                                   | Start one runner through the app's systemd user unit, or detached without one.                                                  |
| `status --app ID [--resources]`                                           | Read-only runner identity, singleton, idle and drain report as one JSON line. `--resources` prints the resource report instead. |
| `status --scope app:ID [--resources]`                                     | Select the app by scope for the same status report.                                                                             |
| `control --app ID --state enabled\|paused --reason TEXT --requester ROLE` | Persist desired delivery control with its reason and requesting role.                                                           |
| `check-config [--app ID]`                                                 | Validate the workspace layout and each selected `delivery-kit.json` together, with no Git, network or container activity.       |
| `request --app ID --id SAFE_ID`                                           | Record an operator-authorized one-off departure of the current local `main` HEAD. The runner performs it.                       |
| `help`, `--help`, `--version`                                             | Usage and version.                                                                                                              |
| `COMMAND --help`                                                          | Show the syntax and purpose of one command, including a runner verb.                                                            |

`check-config` reads the selected [workspace configuration](configuration.md#workspace-configuration)
and validates its registry and route when those files are present.

Exit status is 0 on success, 1 for invalid configuration, a failed precondition or an unavailable
read, 2 for a usage error or an unexpected failure, and 3 for a refused `run` (held singleton locks or an
unmigrated legacy outbox). `run` exits 130 on `SIGINT` and 143 on `SIGTERM`. Errors, a
refused runner start and a refused request go to stderr prefixed `delivery-kit:`. The main
help lists the global root option and the legacy selector alias. Command help lists the
canonical forms.

## App-mode authorization

In an `apps` workspace, `run`, `runner start`, `runner stop`, `request` and `control`
require an active registry binding for the caller's exact native conversation ID
(`CODEX_THREAD_ID` or `CLAUDE_CODE_SESSION_ID`). Its role must match
`operations.<appId>.busOwner` and have `delivery:operate` for the app. `run` and
`runner start` also require `review:deliver` and `events:ingest` for the same app.
`control --requester ROLE` must match the resolved caller role.

Both selector spellings apply these checks before mutation. A legacy `games` workspace
retains its existing operating rules, including the registered requester on `control`.
See [Configuration](configuration.md#app-mode) to declare the grants and
[Supervision](runner.md#supervision) to provision the resident's environment.

## Command semantics

- `request` takes a `SAFE_ID` starting with an ASCII letter or digit, followed by up to 63
  ASCII letters, digits, underscores or hyphens. Reusing an ID returns its existing receipt.
  An invalid ID exits 1. Omitting `--id` exits 2.
- `control` persists the desired state approved for the app. The command changes
  admission for subsequent departures without starting a runner or terminating an active batch.
  `reason` must be non-blank and at most 4096 characters. In legacy mode, `requester` resolves
  through the registry to a role. Stdout is the desired record as one JSON line.
- `status --scope app:ID` and `status --scope ID` select one app with the same report as
  `status --app ID`. Use a single selector. Add `--resources` to print the resource report
  in place of the JSON status.
- `status --app ID`: an unreadable `ci/`, `requests/` or `gate-failed/` directory or event log is
  a blocker, never an empty one, and a corrupt `runner.identity.json` reports `identity_status`
  `unreadable` with the `identity_unreadable` blocker. The runner loads `delivery-kit.json` once
  at startup; `config_status` is `loaded` while the file still matches, `changed` when it differs
  (the runner keeps the loaded copy until an idle restart), `unknown` when either digest is
  unavailable, and `null` without a current runner.
  The JSON report includes `appId` with the primary selector. The legacy selector preserves its original report.
  `observer_adoption` is `current`, `stale` or `unknown`, derived from bus/ alone: `current` when
  the latest `runner.started` carries the running token, the cursor shows that line ingested and
  the last seen coordinator CLI is in range, and `stale` when that token differs.
  `observer_adoption_reason` is null for `current` and otherwise one of `runner_not_current`,
  `log_unreadable`, `no_runner_started`, `token_differs`, `cli_unseen`, `cli_out_of_range` or
  `not_ingested`; see [Observer adoption](runner.md#observer-adoption). `coordination_kit` reports the bundled
  coordination-kit version and the supported range; see [Pin guard](runner.md#pin-guard).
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
  runner is idle and drained, then stops it through its active systemd user unit or with
  `SIGTERM` to the `runner.json` PID while that PID holds the runner identity token. After the
  stop action it waits up to another 150 s for `runner.lock` and `loop.lock` to be free. The
  result is one JSON line `{schema, appId, pid, method, stopped, locksFree}` with `method`
  `systemd`, `signal` or `none`.
  Exit 0 when stopped with the locks free or when no runner runs; 1 on a timeout, a PID that does
  not hold the identity or a runner that does not exit, leaving the runner untouched in the first
  two cases. An unreadable or invalid deployment receipt also exits 1 before signalling, with
  `deployment_receipt_blockers` in the result even if both locks are free.
  `--timeout` accepts 1 to 9999999 seconds in decimal without leading zeros. See
  [Supervision](runner.md#supervision).
- `run --app ID`: exits 3 before writing runner state if the legacy outbox check fails. A
  refused singleton start also exits 3.
- `runner start --app ID`: exits 1 and starts nothing while either lock is held, a deployment
  receipt is unreadable or invalid, or the legacy outbox check fails. Starts the systemd user
  unit when its file is installed, otherwise spawns
  the app's installed Delivery Kit CLI detached with output appended to
  `bus/runner.out`. Stdout is one JSON line `{schema, appId, pid, method, status}` with
  `method` `systemd` or `spawn` and `status`
  `{running, idle, coordinator_cli}`. After the launch call returns, the command waits up to
  30 s to attest startup. It exits 1 if attestation fails.
- `runner unit`: prints the systemd user unit for the app's resident runner to stdout and writes
  nothing: no unit file, no `systemctl` call. It resolves the workspace root, the app's
  canonical checkout and installed `dist/cli.js`, the running Node binary and the directories of
  `gh`, `docker`, `git`, `flock` and `claude` on `PATH`. A missing installed CLI or tool exits 1
  with no stdout. Install and upgrade steps are in [Supervision](runner.md#supervision).

## Moved commands

The `inbox`, `message`, `ledger`, `harness`, `protocol`, `claude` and `codex` groups moved to
Coordination Kit in 5.0. From 8.0, their former Delivery Kit forms exit 2 with standard usage.
See the command mapping in [Upgrading to 5.0](../guides/upgrading.md#upgrading-to-50).
