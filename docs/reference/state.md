# State

Delivery Kit keeps its state in `<workspace>/.delivery-kit/`. Use the real path that Coordination
Kit's `session list` reports as `workspace`. Add `.delivery-kit/` to the root `.gitignore`,
or `/.*-kit/` for all kits. Delivery Kit accesses the
[Coordination Kit store](https://github.com/andornaut/coordination-kit/blob/main/docs/reference/store.md)
only through its CLI.

- The workspace runner keeps `runner.lock`, `runner.json`, `runner.log`, `runner.out` (the output of a
  workspace runner that is detached or under launchd) and `runner-notify` (the `--notify` addresses
  of the last `runner start`, one per line) directly in `<workspace>/.delivery-kit/`. `status` prints the
  path as `runner.state`. `moved-from` is there only while [`workspace
move`](commands.md#move-the-state-of-a-workspace) deletes the state in the folder it names.
- Each delivery project's bus is `<workspace>/.delivery-kit/projects/<id>/bus/`. `status` prints the absolute
  path as the project's `state`. The bus ignores files it does not use.

The project bus holds:

- `runner.lock` and `delivery.lock`, plus the [runner record](runner.md#runner-record)
  `runner.json`. The project runner runs in the workspace runner's process, so it names the workspace runner's
  PID.
- `active-delivery`: the running delivery's start epoch, empty when none.
- `gate-failed/<sha>`, disposable detached `gate-<sha>` worktrees and `gate-logs/`. The next gated
  delivery removes a worktree that a crash left.
- `ci/` (`<sha>.status`, `<sha>.json` and the watch log `<sha>.log` per watched commit), `deploy/` and
  `deploy-pending`. A status is `running` while the watch runs, then `success`, `failure`,
  `superseded`, `timeout` or `unauthenticated`. A [CI recheck](runner.md#deliveries) can change
  `failure` to `success`.
- `ci/recheck.json` and `ci/recheck.lock`: the latest `delivery recheck` request, one JSON line with
  `schema` 1, `sha`, `state` (`pending` until the runner records `success` or `unchanged`) and,
  when unchanged, `reason`. The command writes pending requests and the runner records outcomes,
  each holding the lock.
- `last-push`, `last-push.sha`, `last-deploy`, `last-deploy.sha` and `last-deploy-skipped.sha`
  (the last push that is never deployed). `last-push` and `last-deploy` hold the epoch second at which
  the runner recorded the push or deployment.
- `last-complete.sha`: the last commit whose delivery completed, deployed or skipped.
- `push-intent.json`: the push a delivery is about to make (`schema` 1, `sha`, the delivery's
  event `key`, `gated` and `deploy`), written before the push and removed once its outcome is
  recorded ([Deliveries](runner.md#deliveries)).
- `outbox/`: pending [Coordination Kit messages](runner.md#delivery-messages), one body file each:
  `<key>.txt` or, for one that wakes nobody, `<key>.fyi`. `outbox/parked/` holds each refused
  message's unchanged body file and `<key>.cause` record.
- `requests/`: [delivery request receipts](#delivery-request-receipts) and `requests.lock`.
- `delivery-control.json` and `control.lock`
  ([delivery control](#desired-and-observed-delivery-control)).
- `runner.log`: the project runner's log, unless it goes to the [journal](runner.md#log). A line that
  cannot be written, as on a full disk, goes to stderr.

For deployment, `deploy/prepared.json` and `deploy-pending` retain the source SHA and attempt. The
runner records the observed hosted deployment by workflow run, attempt and job. Terminal
`deploy/<sha>.completed`, `deploy/<sha>.skipped` (the reason a pushed commit is never deployed),
`deploy/<sha>.superseded` (a later push replaced the deployment, cancelled the commit's push runs,
or ended its hosted run without deploying) and `deploy/<sha>.abandoned` (a prepared record
replaced before its push) records keep the binding and outcome.

Each gate attempt logs to a directory `gate-logs/gate-<short-sha>/attempt.<id>/` with one
`<n>.log` per gate command. The runner removes the directory after a verified pass; a failed or
interrupted gate keeps it for diagnosis.

## Retention

At startup and daily, each project runner checks each directory separately. It deletes a commit's
finished records there when the newest is more than 30 days old. This applies to `ci/<sha>.*`,
terminal `deploy/<sha>.*` records, `gate-failed/<sha>` and the commit's `gate-logs/` directory.
Once the gate failure record is gone, the schedule can retry the commit. A new `delivery ship`
request also clears that record.

The runner keeps the following commits' records regardless of age.

- The last push, successful deployment, skipped deployment and complete commit.
- Prepared and pending deployments, the push intent, the latest CI recheck and unfinished CI watches.

If the runner can't read a record needed to identify those commits, it logs the error and skips
that day's deletion. Runner log files, request receipts and parked messages have no automatic limit.

## Durability

Durable record replacement uses a temporary file, file fsync, rename and directory fsync. Outbox
messages use the same procedure, and their removal syncs the directory. Locks use
`flock(1)` on Linux and `open(2)` on macOS.

## Desired and observed delivery control

`bus/delivery-control.json` is the single persistent control record. Writers hold
`control.lock` and use the durable write procedure above. Its schema is:

| Field                | Content                                                                                       |
| -------------------- | --------------------------------------------------------------------------------------------- |
| `schema`, `revision` | `1` and the record revision.                                                                  |
| `desired`            | `state` (`enabled` or `paused`), `reason`, `updatedAt` and `revision`.                        |
| `observed`           | Null before a runner claims control; otherwise `state`, `sha`, `updatedAt` and `runnerToken`. |
| `activities`         | Activity IDs mapped to `state` (`checking`, `deploying` or `failed`), `sha` and `updatedAt`.  |
| `lastFailure`        | Optional failed observation for the current runner token, or null.                            |

A record with any other key, at the top level or in a nested record, is invalid.

The runner claims observations only after acquiring `runner.lock`. Observation writes
must match its token; an earlier runner cannot overwrite the current runner's observations.
Observed states are `idle`, `checking`, `deploying`, `stopped` and `failed`. Concurrent CI and
deployment activities are aggregated into the observation. A SHA is a full 40-character commit
ID or null; timestamps are ISO strings.

The `desired` setting controls whether new deliveries can start. Readiness probes, candidates
and blockers neither grant permission nor create another control file.

- **First start.** If the record is missing, the runner uses `enabled` (default true). It records
  `enabled on first claim` or `paused on first claim by configuration` as the reason.
  Explicit changes survive runner replacement.
- **Pause.** With `paused`, no new scheduled or requested delivery starts. A gate, CI watch
  or deployment already underway can finish, and an unfinished CI watch resumes after a restart. A watch that
  timed out or lost authentication waits for the next delivery, and so for `delivery resume`.
- **Repair.** An invalid or unreadable record blocks delivery. The runner never overwrites it.
  To repair it, delete it and run `delivery pause` or `delivery resume`.
  An active runner claims the new record. Until then it delivers nothing, regardless of `enabled`.

Each `projects[]` entry of `status` includes a `control` object:

| Field                        | Content                                                                                  |
| ---------------------------- | ---------------------------------------------------------------------------------------- |
| `desired`                    | The desired record, with `state` `enabled` or `paused`, or null when missing or invalid. |
| `observed`, `observedStatus` | The observation or null, and `current`, `stale`, `unattested`, `missing` or `invalid`.   |
| `mismatch`, `mismatchReason` | Boolean or null when comparison is unknown, plus a bounded reason code or null.          |
| `draining`                   | Whether a current admitted batch is finishing while desired control is paused.           |

`mismatchReason` is null or one of `control_missing`, `control_invalid` (repair the record),
`observation_missing`, `observation_unattested` or `desired_enabled_observed_stopped`.

The nested records keep their SHA, timestamps and revisions; `observed` omits the runner token. A
paused runner draining a current batch has `mismatch: false`; an enabled runner attested as stopped
has `mismatch: true`. Stale or unattested idle/checking observations do not prove a current phase:
the comparison is unknown (`mismatch: null`). Status never fabricates a phase from old identity or
treats missing data as clearance. A stopped observation is attested only when `runner.lock` is free
and its runner token matches the identity and lock token.

## Delivery request receipts

`delivery ship PROJECT` writes one JSON line to `requests/<sha>.json` per requested commit.
`head` is the full SHA captured at request time. Read `state` to see what happened.

| `state`       | Meaning                                                                                                                     |
| ------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `pending`     | Waiting for the runner to start the delivery.                                                                               |
| `started`     | The runner began the delivery.                                                                                              |
| `finished`    | `delivery_exit` is 0 if the runner pushed the commit or found nothing new, 1 otherwise. Check CI and deployment separately. |
| `rejected`    | The branch moved. `reason` explains the rejection.                                                                          |
| `interrupted` | After a shutdown or crash, the next runner marks a receipt left `started` as interrupted. It never resumes that request.    |

Another `delivery ship` for the same HEAD joins an active request. If the command accepts a retry,
it replaces a finished, rejected or interrupted receipt, or one a stopped runner left `started`,
with a `pending` receipt.

A receipt whose name is not its `head` is invalid. The runner keeps it, reports its path and handles the
other requests; repair or delete it.

## Repository writes

Apart from gate runs, Delivery Kit writes nothing into a project checkout except Git metadata:

- Each gated delivery adds and later removes a detached gate worktree under the bus, which writes
  Git's worktree metadata under `.git/worktrees/`.
- A push of the exact commit updates the remote-tracking ref for the delivered branch in `.git`, and a
  Cloudflare admission pushes an admission tag to the remote.
