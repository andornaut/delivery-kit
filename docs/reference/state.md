# State

Where delivery-kit keeps mutable state, how it writes it durably, and the persistent delivery control record.

Coordination Kit owns its own state, such as the registry and messages; see the
[Coordination Kit store reference](https://github.com/andornaut/coordination-kit/blob/main/docs/reference/store.md).
Delivery Kit reads it only through the Coordination Kit CLI.

Delivery Kit keeps all of its state in `<workspace>/.delivery-kit/`, where `<workspace>` is the `workspace`
that Coordination Kit `session list` reports (a real path). Ignore it in the root repository with
`.delivery-kit/`, or `/.*-kit/` for every kit's state.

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
- `ci/` (`<sha>.status` and `<sha>.json` per watched commit), `deploy/` and `deploy-pending`.
  A status is `running` while the watch runs, then `success`, `failure`,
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
- `runner.log`: the project runner's log, unless it goes to the [journal](runner.md#log). A line that cannot be written, as on a full disk, goes to stderr.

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

At startup and then daily, each project runner checks each directory separately. It deletes a
commit's finished records in that directory when the newest is more than 30 days old. This applies
to `ci/<sha>.*`, the terminal `deploy/<sha>.*` records, `gate-failed/<sha>` and the commit's
`gate-logs/` directory. It keeps, whatever their age, the records of the last
push, deployment, skipped deployment and complete commit, and of every pending deployment, push
intent, CI recheck and running CI watch. A commit whose `gate-failed` record is deleted can be
gated again; `delivery ship` deletes it too. An unreadable record stops that day's deletion with a log line. Logs, request receipts
and parked messages have no limit: the operator deletes them.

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

`paused` prevents admission of new scheduled and requested deliveries. An already admitted gate,
CI watch or deployment finishes. On restart, an existing CI watch can resume while paused;
pause does not admit a new delivery to retry a deployment. When the runner first claims a project
whose record is missing, it initializes desired control from `enabled` (default true),
with reason `enabled on first claim` or `paused on first claim by configuration`. Explicit control
changes survive runner replacements. An invalid or unreadable record fails closed until repaired; the runner
never replaces it. To repair one, delete it and run `delivery pause` or `delivery resume`: a running runner
claims the new record. While that runner has no record it delivers nothing, whatever `enabled` says. Readiness probes, candidates and blockers remain separate from desired
control; none creates a competing control file or implies permission to deliver.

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

`delivery ship PROJECT` writes `requests/<sha>.json`, one receipt per requested commit. The receipt is
one JSON line with `head` (the captured full SHA) and `state` (`pending`, `started`, `finished`,
`rejected` or `interrupted`). A rejected receipt adds `reason`; a finished one adds `delivery_exit`,
0 when the delivery pushed the commit or found nothing new and 1 otherwise, not its CI or
deployment. The runner marks a receipt `started` when its delivery begins and `finished` when that
delivery ends. A shutdown or crash leaves it `started`, and the next runner start marks it
`interrupted`; the runner never resumes it. Another `delivery ship` for the same HEAD replaces the
receipt of a request that ended, or that a stopped runner left `started`, with a `pending` one, and
leaves one in progress unchanged.

A receipt whose name is not its `head` is invalid. The runner keeps it, reports its path and handles the
other requests; repair or delete it.

## Repository writes

Apart from gate runs, Delivery Kit writes nothing into a project checkout except Git metadata:

- Each gated delivery adds and later removes a detached gate worktree under the bus, which writes
  Git's worktree metadata under `.git/worktrees/`.
- A push of the exact commit updates the remote-tracking ref for the delivered branch in `.git`, and a
  Cloudflare admission pushes an admission tag to the remote.
