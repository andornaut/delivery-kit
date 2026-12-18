# State

Where delivery-kit keeps mutable state, how it writes it durably, and the persistent delivery control record.

Coordination Kit owns its own state, such as the registry and messages; see the
[Coordination Kit store reference](https://github.com/andornaut/coordination-kit/blob/main/docs/reference/store.md).
Delivery Kit reads it only through the Coordination Kit CLI.

Delivery Kit keeps all of its state in `<root>/.delivery-kit/`, where `<root>` is the `root`
that Coordination Kit `role list` reports (a real path). Ignore it in the root repository with
`.delivery-kit/`, or `/.*-kit/` for every kit's state.

- The root runner keeps `runner.lock`, `loop.lock`, `runner.json`, `runner.log` and
  `runner.out` (the output of a root runner that `start` spawned) directly in
  `<root>/.delivery-kit/`. `status` prints the path as `runner.state`.
- Each delivery app's bus is `<root>/.delivery-kit/apps/<id>/bus/`. `status` prints the absolute
  path as the app's `state`. The bus ignores files it does not use.

The app bus holds:

- `runner.lock`, `loop.lock` and `departure.lock`, plus the [runner record](runner.md#runner-record)
  `runner.json`. The app runner runs in the root runner's process, so it names the root runner's
  PID.
- `active-departure`: the running delivery's start epoch, empty when none.
- `gate-failed/<sha>`, disposable detached `gate-<sha>` worktrees and `gate-logs/`.
- `ci/` (`<sha>.status` and `<sha>.json` per watched commit), `deploy/` and `deploy-pending`.
  A status is `pending` or `running` while the watch runs, then `success`, `failure`,
  `superseded`, `timeout` or `unauthenticated`.
- `last-push`, `last-push.sha`, `last-deploy`, `last-deploy.sha`, `last-deploy-skipped.sha` and
  `last-deploy-disabled.sha` (the last push whose deployment `deploy.mode` `none` disabled).
- `last-complete.sha`: the last commit the runner saw complete.
- `push-intent.json`: the push a delivery is about to make (`schema` 1, `sha`, the delivery's
  event `key`, `gated` and `deploy`), written before the push and removed once its outcome is
  recorded ([Deliveries](runner.md#deliveries)).
- `outbox/`: pending [Coordination Kit messages](runner.md#delivery-messages), one `<key>.json`
  body each, and `outbox/parked/` with each refused message's unchanged `<key>.json` body and
  `<key>.cause` record.
- `requests/`: [delivery request receipts](#delivery-request-receipts) and `requests.lock`.
- `delivery-control.json` and `control.lock`
  ([delivery control](#desired-and-observed-delivery-control)).
- `runner.log`: the app runner's log. At startup its `bus: scheduled` line names the cron
  expression, the time zone, the deployment route and the next scheduled delivery.

For deployment, `deploy/prepared.json` and `deploy-pending` retain the source SHA and attempt.
The runner records the observed hosted deployment by workflow run, attempt and job. Terminal
`deploy/<sha>.completed`, `deploy/<sha>.superseded` (a later push replaced the deployment,
cancelled the commit's push runs, or ended its hosted run without deploying) and
`deploy/<sha>.abandoned` (a prepared record replaced before its push) records keep the binding
and outcome.

Each new gate log attempt is a directory `gate-logs/gate-<short-sha>/attempt.<id>/` holding
`commit.sha` and one `<n>.log` per gate command, with a sibling `attempt.<id>.json` receipt.
The receipt records the app runner, full SHA, scheduled time
or ad hoc request (`association` is `{scheduledAt}` with the scheduled epoch or
`{requestKey}`), gate outcome, and any live log payload. After a verified pass,
the gate's output has been consumed and the runner removes its exact log directory.
The receipt remains with `payload: null`. Failed or interrupted gates preserve
diagnostics until the delivery operator confirms the last consumer is done.

Durable record replacement uses a temporary file, file fsync, rename and directory fsync. Outbox
messages use the same procedure, and their removal syncs the directory. Locks use
`flock(1)`.

## Desired and observed delivery control

`bus/delivery-control.json` is the single persistent control record. Writers hold
`control.lock` and use the durable write procedure above. Its schema is:

| Field                | Content                                                                                       |
| -------------------- | --------------------------------------------------------------------------------------------- |
| `schema`, `revision` | `1` and the record revision.                                                                  |
| `desired`            | `state` (`enabled` or `paused`), `reason`, `requester` (null), `updatedAt` and `revision`.    |
| `observed`           | Null before a runner claims control; otherwise `state`, `sha`, `updatedAt` and `runnerToken`. |
| `activities`         | Activity IDs mapped to `state` (`checking`, `deploying` or `failed`), `sha` and `updatedAt`.  |
| `lastFailure`        | Optional failed observation for the current runner token, or null.                            |

`requester` is always null; a record with any other value is invalid.

The runner claims observations only after acquiring its singleton locks. Observation writes
must match its token; an earlier runner cannot overwrite the current runner's observations.
Observed states are `idle`, `checking`, `deploying`, `stopped` and `failed`. Concurrent CI and
deployment activities are aggregated into the observation. A SHA is a full 40-character commit
ID or null; timestamps are ISO strings.

`paused` prevents admission of new scheduled and requested deliveries. An already admitted gate,
CI watch or deployment finishes. On restart, an existing CI watch can resume while paused;
pause does not admit a new delivery to retry a deployment. When the runner first claims an app
whose record is missing, it creates it with desired `enabled`, reason `enabled on first claim`
and a null requester. An invalid or unreadable record fails closed until repaired; the runner
never replaces it. Readiness probes, candidates and blockers remain separate from desired
control; none creates a competing control file or implies permission to deliver.

Each `apps[]` entry of `status` includes a `control` object:

| Field                                 | Content                                                                                |
| ------------------------------------- | -------------------------------------------------------------------------------------- |
| `desired`, `desired_status`           | The desired record or null, and `valid`, `missing` or `invalid`.                       |
| `desired_state`, `migration_required` | `enabled`, `paused` or `unknown`, and whether repair of an invalid record is required. |
| `observed`, `observed_status`         | The observation or null, and `current`, `stale`, `unattested`, `missing` or `invalid`. |
| `mismatch`, `mismatch_reason`         | Boolean or null when comparison is unknown, plus a bounded reason code or null.        |
| `draining`                            | Whether a current admitted batch is finishing while desired control is paused.         |

`mismatch_reason` is null or one of `control_missing`, `control_invalid`, `observation_missing`,
`observation_unattested` or `desired_enabled_observed_stopped`.

The nested records keep their SHA, timestamps and revisions; `observed` omits the runner token.
A paused runner draining a current batch has `mismatch: false`; an enabled runner attested as
stopped has `mismatch: true`. Stale or unattested idle/checking observations do not prove a current phase:
the comparison is unknown (`mismatch: null`). Status never fabricates a phase from old identity
or treats missing data as clearance. A stopped observation is attested only when both runner
locks are free and its runner token matches the identity and lock token.

## Adopt persistent control

The runner enables an app without a control record when it first claims it. To start such an
app paused, record the pause before the runner first starts with it:

```bash
delivery-kit pause APP_ID --reason 'Approved initial pause'
```

Preserve an existing control record and its desired state on later upgrades. Check `status`
before and after the authorized operator's idle replacement, including singleton identity,
desired/observed control, drain state and blockers. Observe the next scheduled delivery; adoption
starts no manual delivery.

## Delivery request receipts

`deliver APP --key KEY` writes `requests/<sha256 of KEY>.json`, named by the lowercase hex
SHA-256 of the UTF-8 key because a 256-character key does not fit in a file name. The receipt is
one JSON line with `key`, `head` (the captured full SHA) and `state` (`pending`, `started`,
`finished`, `rejected` or `interrupted`). A rejected receipt adds `reason`; a finished one adds
`delivery_exit` and `completion`. Repeating a key returns the stored receipt. The runner marks a
receipt `started` when its delivery begins and `finished` when that delivery ends. A shutdown or
crash leaves it `started`, and the next runner start marks it `interrupted`; it is never resumed.

A receipt whose name is not its key's SHA-256 is invalid.

<!-- CLEANUP (added 2026-12-17): remove once every Delivery Kit root has started an 18.x runner. -->

On start, the root runner rewrites older records (a control record that names a requester, a
receipt named by its request ID) into these formats and logs any it cannot rewrite. `pause`,
`resume` and `deliver` first rewrite their app's records the same way and print any they cannot
rewrite as a warning on stderr.

## Repository writes

Apart from gate runs, Delivery Kit writes nothing into an app checkout except Git metadata:

- Each gated delivery adds and later removes a detached gate worktree under the bus, which writes
  Git's worktree metadata under `.git/worktrees/`.
- A push of the exact commit updates the remote-tracking ref for the delivered branch in `.git`, and a
  Cloudflare admission pushes an admission tag to the remote.
