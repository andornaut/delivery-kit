# State

Where delivery-kit keeps mutable state, how it writes it durably, and the persistent delivery control record.

Coordination Kit owns the registry, route, review and message state. These paths live under
the workspace's ignored `.coordination-kit/` on the canonical layout or `var/` on the legacy
layout.

- `registry.json` and `registry.lock`.
- `route.json`: the review route.
- `handoffs/<scope>/`: checkpoints the registry references.
- `reviews/`: review and inbox snapshots, health history, acknowledgements and retentions.
  A `games` config or an `apps` config with `"appStateDir": "games"` uses `game-dev/`.

Delivery Kit owns each app's bus and shares the event log and cursor formats with
Coordination Kit. The bus follows the workspace's coordination state directory by default. With
`appStateRoot: "var"`, the bus stays under `var/`. A `games` config or an `apps` config
with `appStateDir: "games"` uses `games/<id>/bus/` instead of `apps/<id>/bus/`.
See [workspace configuration](configuration.md#workspace-configuration).

The bus holds `runner.lock`, `loop.lock`, `departure.lock`,
`active-departure` (the running departure's start epoch, empty when none), `gate-failed/`,
disposable detached `gate-<sha>` worktrees, `gate-logs/`, `ci/`, `deploy/`,
`deploy-pending`, `last-push*`, `last-deploy*`,
`events.jsonl` (the runner's event log), `events.cursor` (the ingest cursor, written only by
`coordination-kit events ingest`, naming its file by first line ID, inode and device), `events.quarantine.jsonl` (malformed lines ingest set aside),
`events.<epoch>.jsonl` (rotated logs awaiting ingest), `events.imported-<epoch>/` (a retained
6.0 outbox archive with its `<sha>.state` files), `last-complete.sha` (the last commit the
runner saw complete), `requests/` (receipts and `requests.lock`), `unblock/` (Coordination Kit delivery state),
`runner.json`, `runner.identity.json`,
`seam.json` (the last coordinator CLI identity a seam result carried), `resources.log`,
`runner.log`, `runner.out` (the output of a runner `runner start` spawned without a unit), `codex-bus.pid` (the runner's PID), `delivery-control.json` and `control.lock`.

An unmigrated `bus/events` outbox blocks startup and remains in place. Use the
[6.1.2 migration bridge](../guides/upgrading.md#upgrading-to-80) to import and drain it.

For deployment, `deploy/prepared.json` and `deploy-pending` retain the source SHA and
attempt. The runner records the observed hosted deployment by workflow run, attempt
and job. Terminal `deploy/<sha>.completed` and
`deploy/<sha>.superseded` records keep the binding and outcome. A legacy local upload
record can refer to its original gate worktree or to `deploy/payloads/<sha256>/`. The
runner refuses to deploy it and preserves those inputs until the operator clears the record
or a gated push supersedes it.

The gate's npm cache is the Docker volume `delivery-kit-npm-<id>`.

Each new gate log attempt has a sibling `attempt.<id>.json` receipt under
`gate-logs/gate-<short-sha>/`. It records the app runner, full SHA, scheduled slot
or ad hoc request, gate outcome, and any live log payload. After a verified pass,
the gate's output has been consumed and the runner removes its exact log directory.
The receipt remains with `payload: null`. Failed or interrupted gates preserve
diagnostics until the delivery operator confirms the last consumer is done.
Deployment artifacts remain governed by the separate pending-deployment lifecycle.

Coordination Kit owns the external coordination state root. The legacy protocol used
`<stateRoot>/accounting` and `<stateRoot>/transport/messages`. See the [Coordination Kit 3.0 migration](https://github.com/andornaut/coordination-kit/blob/main/docs/guides/upgrading.md#from-21)
for retirement and the current configuration pointer.

Durable record replacement uses a temporary file, file fsync, rename and directory fsync. The
[event log](runner.md#event-log) uses single `O_APPEND` writes followed by fsync. Locks use
`flock(1)`. Runners load `delivery-kit.json` from the app repository. Gates also create
detached worktrees and use a Docker cache volume.

## Desired and observed delivery control

`bus/delivery-control.json` is the single persistent control record. Writers hold
`control.lock` and use the durable write procedure above. Its schema is:

| Field                | Content                                                                                       |
| -------------------- | --------------------------------------------------------------------------------------------- |
| `schema`, `revision` | `1` and the record revision.                                                                  |
| `desired`            | `state` (`enabled` or `paused`), `reason`, `requester`, `updatedAt` and `revision`.           |
| `observed`           | Null before a runner claims control; otherwise `state`, `sha`, `updatedAt` and `runnerToken`. |
| `activities`         | Activity IDs mapped to `state` (`checking`, `deploying` or `failed`), `sha` and `updatedAt`.  |
| `lastFailure`        | Optional failed observation for the current runner token, or null.                            |

The runner claims observations only after acquiring its singleton locks. Observation writes
must match its token; an earlier runner cannot overwrite the current runner's observations.
Observed states are `idle`, `checking`, `deploying`, `stopped` and `failed`. Concurrent CI and
deployment activities are aggregated into the observation. A SHA is a full 40-character commit
ID or null; timestamps are ISO strings.

`paused` prevents admission of new scheduled and requested departures. An already admitted gate,
CI watch or deployment finishes. On restart, an existing CI watch can resume while paused;
pause does not admit a new departure to retry a deployment. Missing or invalid control fails
closed until explicitly initialized or repaired. A legacy installation never becomes enabled
implicitly. Readiness probes, candidates and blockers remain separate from desired control;
none creates a competing control file or implies permission to depart.

`status --app ID` includes a `control` object:

| Field                                 | Content                                                                                      |
| ------------------------------------- | -------------------------------------------------------------------------------------------- |
| `desired`, `desired_status`           | The desired record or null, and `valid`, `missing` or `invalid`.                             |
| `desired_state`, `migration_required` | `enabled`, `paused` or `unknown`, and whether explicit initialization or repair is required. |
| `observed`, `observed_status`         | The observation or null, and `current`, `stale`, `unattested`, `missing` or `invalid`.       |
| `mismatch`, `mismatch_reason`         | Boolean or null when comparison is unknown, plus a bounded reason code or null.              |
| `draining`                            | Whether a current admitted batch is finishing while desired control is paused.               |

`mismatch_reason` is null or one of `control_missing`, `control_invalid`, `observation_missing`,
`observation_invalid`, `observation_unattested` or `desired_enabled_observed_stopped`.

The nested records retain their SHA, timestamps, revisions and runner identity fields. A paused
runner draining a current batch has `mismatch: false`; an enabled runner attested as stopped has
`mismatch: true`. Stale or unattested idle/checking observations do not prove a current phase:
the comparison is unknown (`mismatch: null`). Status never fabricates a phase from old identity
or treats missing data as clearance. A stopped observation is attested only when both runner
locks are free and its runner token matches the identity and lock token.

## Adopt persistent control

During an idle, drained replacement, initialize any missing desired record with the upgraded
CLI and the approved state. In app mode, use the [active bus owner's binding](commands.md#app-mode-authorization)
and pass that exact role as `--requester`. In a legacy workspace with a registered
`game-coordinator`, use the corresponding command for each approved state.

```bash
delivery-kit control --game GAME_ID --state paused \
  --reason 'Approved initial pause' --requester game-coordinator
delivery-kit control --game OTHER_GAME_ID --state enabled \
  --reason 'Approved initial enablement' --requester game-coordinator
```

These are explicit adoption operations, not built-in defaults. Preserve an existing upgraded
control record and its desired state on later upgrades. Check `status` before and after Tech's
idle replacement, including singleton identity, desired/observed control, drain state and
blockers. Observe the next normal scheduled slot; adoption starts no manual departure.
