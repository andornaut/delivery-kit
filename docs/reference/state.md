# State

Where delivery-kit keeps mutable state, how it writes it durably, and the persistent delivery control record.

Coordination Kit owns the registry, route, review and message state. These paths live under
the workspace's ignored `.coordination-kit/` directory.

- `registry.json` and `registry.lock`.
- `route.json` for the review route.
- `handoffs/<scope>/` for checkpoints the registry references.
- `reviews/` for review and inbox snapshots, health history, acknowledgements and retentions.

Delivery Kit stores its bus under `.delivery-kit/apps/<id>/bus/` by default.
Set `"appStateRoot": "var"` to keep `var/apps/<id>/bus/`.
See [workspace configuration](configuration.md#workspace-configuration).

The bus holds `runner.lock`, `loop.lock`, `departure.lock`,
`active-departure` (the running departure's start epoch, empty when none), `gate-failed/`,
disposable detached `gate-<sha>` worktrees, `gate-logs/`, `ci/`, `deploy/`,
`deploy-pending`, `last-push*`, `last-deploy*` (including `last-deploy-disabled.sha`, the last
push whose deployment `deploy.mode` `none` disabled), `outbox/` (pending
[Coordination Kit messages](runner.md#delivery-messages), one `<key>.json` body each, and
`outbox/parked/` with each refused message's unchanged `<key>.json` body and `<key>.cause`
record),
`last-complete.sha` (the last commit the runner saw complete), `requests/`
(receipts and `requests.lock`),
`runner.json`, `runner.identity.json`,
`resources.log`,
`runner.log`, `runner.out` (the output of a runner `runner start` spawned without a unit), `codex-bus.pid` (the runner's PID), `delivery-control.json` and `control.lock`.

Event files from earlier releases (`events.jsonl`, `events.cursor`, `events.quarantine.jsonl`,
`events.<epoch>.jsonl` and `events.imported-<epoch>/`) stay untouched and are ignored. An
unmigrated `bus/events` outbox directory blocks startup and remains in place. Use the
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

Durable record replacement uses a temporary file, file fsync, rename and directory fsync. Outbox
messages use the same procedure, and their removal syncs the directory. Locks use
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
CLI and the approved state. Control requires an explicit `--requester ROLE` for local attribution.

```bash
delivery-kit control --app APP_ID --state paused \
  --reason 'Approved initial pause' --requester coordinator
delivery-kit control --app OTHER_APP_ID --state enabled \
  --reason 'Approved initial enablement' --requester coordinator
```

These are explicit adoption operations, not built-in defaults. Preserve an existing upgraded
control record and its desired state on later upgrades. Check `status` before and after the authorized operator's
idle replacement, including singleton identity, desired/observed control, drain state and
blockers. Observe the next normal scheduled slot; adoption starts no manual departure.
