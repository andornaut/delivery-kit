# Resident runner

Run one resident per app with `delivery-kit run --app ID` in the foreground
or `delivery-kit runner start --app ID` for detached supervision. The resident
loads the configured app and uses the existing departure schedule and the
periodic local resource sampler. Use `request --app ID --id SAFE_ID` for an
authorized one-off against exact local main. The resident executes departures.

## Coordinator CLI seam

DK14 uses its local event log as the external integration boundary.
See [Events](review.md#events) for independent consumption.

## Event log

The runner alone appends to its [resolved bus](state.md) at `bus/events.jsonl`.
An external Coordination Kit consumer can read it. The schema lives in `src/state/events.ts`.

- **Lines:** one JSON object per line, terminated by `\n`. The file is opened with `O_APPEND`;
  each line is a single `write()` under 4096 bytes, then `fsync`. A `detail` that does not fit is
  cut at a character boundary and ends in `[truncated]`.
- **Fields:** schema 1 lines use `appId`, `schema`, `id`, `kind`, `type`, `key`, `at`, `sha`,
  `status`, `detail` and `work`. The event ID is the SHA-256 hex digest of
  `${appId}\n${type}\n${key}`. `sha` is the key when it is a commit SHA or is set explicitly
  for `attempt-captured`. `at` is UTC to the second. `detail` carries the operator-facing text.
- **Deduplication:** the runner rebuilds an in-memory ID set from the live log at startup and
  keeps it across rotations for the lifetime of the runner. Coordination Kit's store deduplicates
  previously ingested IDs. A failed append logs
  `bus: event TYPE KEY not appended to events.jsonl (...); operator review required` to
  `runner.log` and stderr and never stops a departure.
- **`runner.started`:** appended at each start with the
  runner token when available. Its `detail` is a JSON string with `token`, `deliveryKitVersion`
  and `cliSha256` for the running Delivery Kit.
- **`work`:** on a deploy event with status `ok` or `skipped`, the work IDs whose
  `docs/work/<id>.md` front matter is `status: done` at this SHA but not at the last complete SHA,
  from `git` in the app checkout; `[]` when none, null when either commit is unknown. A commit is
  complete once its push, CI and deploy events are `ok` (deploy `ok` or `skipped`); the runner
  keeps the last one in `bus/last-complete.sha`. Elsewhere `work` is null. A deploy event appended
  before an earlier commit completes can list items that commit also lists; ingest records each
  item once.
- **Capture evidence:** `attempt` identifies the candidate before load and source checks.
  `attempt-captured` retains its attempt key and records the full SHA after the gate verifies the
  immutable source snapshot, before executing a gate. A docs-only departure records the SHA
  selected for the pinned push after preflight, identified as docs-only in the event detail.
  Idle slots, stale requests and failures before capture have no capture event. Gate, push, CI
  and deploy outcomes retain their own evidence.
- **COMPLETE:** a coordination-kit projection with a unique `(app ID, complete, sha)` key, formed
  when the gate passes (`gate_passed`) or a docs-only range skips it (`gate_skipped`), push and CI
  succeed and the deploy status is `ok` or `skipped`. The runner appends no `complete` event.

| `type`                                               | `kind`    | `status`  |
| ---------------------------------------------------- | --------- | --------- |
| `attempt`, `attempt-captured`                        | `attempt` | null      |
| `blocked-main`, `blocked-fetch`, `blocked-load`      | `attempt` | `blocked` |
| `gate_passed`                                        | `gate`    | `ok`      |
| `gate_skipped`                                       | `gate`    | `skipped` |
| `blocked-gate`                                       | `gate`    | `blocked` |
| `blocked-full-gate`, `blocked-install`               | `gate`    | `failed`  |
| `push`                                               | `push`    | `ok`      |
| `blocked-push`                                       | `push`    | `blocked` |
| `ci_pending`                                         | `ci`      | null      |
| `ci_success`                                         | `ci`      | `ok`      |
| `ci_failure`                                         | `ci`      | `failed`  |
| `ci_auth_failed`                                     | `ci`      | `blocked` |
| `ci_timeout`                                         | `ci`      | `timeout` |
| `deploy_success`                                     | `deploy`  | `ok`      |
| `deploy_failure`                                     | `deploy`  | `failed`  |
| `deploy_skipped`, `deploy_disabled`                  | `deploy`  | `skipped` |
| `scheduled-status`, `pin-mismatch`, `runner.started` | `runner`  | null      |

`blocked-full-gate` and `blocked-install` are failed gates: the SHA is never gated again.
`blocked-gate` is a gate that could not run. `deploy_disabled` reports a push under
`deploy.mode` `none`. A null status is progress or a notice, not an outcome.

### Cursor and drain

`events ingest` writes `bus/events.cursor` atomically, and the runner and `status` only read it:
`{"schema":1,"file":"events.jsonl","offset":BYTES,"lines":N,"lastId":ID|null,"firstId":ID|null,
"inode":N,"dev":N,"at":ISO}`. `firstId` is the ID of the first complete line of the file the
cursor names, null when it has none; `inode` and `dev` identify that file. A cursor names a file
when `firstId` equals that file's first line ID or, when `firstId` is null, when the file has no
first line ID and its inode and device match. The offset counts only for the file the cursor
names; the runner and `status` parse every field strictly.

External ingest has caught up when the cursor names the live file, its
offset equals the file size and no rotated file or torn line is pending.
Unconsumed bytes and rotated files alone do not prevent local delivery drain.

A cursor naming a rotated log adds `events_cursor_rotated`, and one naming no file present
`events_cursor_unmatched`. Ingest finds the file the cursor names, finishes it from `offset` and
reads newer files from 0, or every file from 0 when none matches; it never consumes a torn line
and moves a malformed complete line to `events.quarantine.jsonl`.

### Rotation

Before an append, when the cursor names the live file, its offset equals the file size and the
size exceeds 1 MiB, the runner renames the file to `events.<epochSeconds>.jsonl` and starts a new
one. It never deletes a
rotated file; ingest consumes and deletes it.

### Torn last line

A last line without its newline can only come from a runner that stopped mid-append. At startup,
holding `runner.lock`, the runner writes a newline after it. A fragment that is valid JSON is the
whole event without its newline and becomes a normal line, deduplicated with the rest. Any other
fragment becomes a malformed complete line that ingest quarantines. Leaving it unterminated would
merge the next append into it and lose that event to quarantine. After a failed append the runner
checks the tail the same way before its next append.

### Unmigrated 6.0 outbox

Startup refuses an app with a `bus/events` outbox before changing runner state. Use the
[6.1.2 migration bridge](../guides/upgrading.md#upgrading-to-80) to import and drain it. Previously
imported schema-1 records remain readable, and archived `events.imported-<epoch>/` directories
are left in place.

## Supervision

`runner start` inherits the active bus owner's environment. In app mode that
environment must carry the registered native ID in `CODEX_THREAD_ID` or
`CLAUDE_CODE_SESSION_ID` for the selected harness. Git push and `gh`
authentication must work in the resident's environment.

- `runner stop --app APP_ID [--timeout SECONDS]` polls `status` (default timeout 900 s) until
  the runner is idle and drained: no active departure, deploy retry, CI watch or pending
  request. Coordinated delivery also waits for event ingestion. It then sends `SIGTERM` to the PID in `bus/runner.json`, but only while `runner.lock` holds the token `runner.identity.json`
  records for that PID, so a recycled PID is never signalled. It waits up to 150 s for both locks
  to be free and prints one JSON line `{schema, appId, pid, method, stopped, locksFree}`, `method`
  being `signal` or `none`. It exits 0 when the runner stopped with both locks free,
  or when no runner was running (`method` `none`, `pid` null). On a timeout, or when the PID does
  not hold the identity, it exits 1 and leaves the runner running and untouched.
- `runner start --app APP_ID` exits 1 and starts nothing while either lock is held or the
  legacy outbox check fails. It spawns the running Node binary
  directly with the app's installed Delivery Kit CLI, detached in its own
  session from the app checkout with `DELIVERY_KIT_ROOT` set and stdout and stderr appended to
  `bus/runner.out`, creating its parent directory if needed. It waits up to 30 s for both locks,
  a current identity and a `runner.json` naming that PID, then prints `{schema, appId, pid, method, status}`, where
  `method` is `spawn` and `status` is `{running, idle, coordinator_cli}`. A runner
  that does not come up, or exits first, exits 1.

Neither command changes desired delivery control or any coordination-kit state. Both use the status
report and `runner.json` to attest the runner. Startup also checks the legacy outbox path.
Both refuse replacement when `status` cannot verify a present pending or prepared deployment
receipt. Use the reported path and reason to repair the receipt before attempting replacement.
When starts race, the singleton locks admit only one runner.

Upgrade or replace a supervised runner in a quiet window:

1. Install the new pin in the app checkout and run `npm ci`.
2. Run `runner stop --app APP_ID`, which waits until the runner is idle and drained.
3. Run `runner start --app APP_ID`.
4. Verify exactly one holder of each lock with `status` (`runner_lock_held`, `loop_lock_held`,
   `identity_status` `current`) and `runner.json`.
5. Confirm `observer_adoption` `current` once the new runner's `runner.started` is ingested (see
   [Observer adoption](#observer-adoption)), then observe the next normal slot.

## Observer adoption

Verify resident identity and both singleton locks with `status --app ID`.
Verify external consumer progress separately using the event log and cursor.

## Pin guard

At startup the runner writes `bus/runner.json` with `schema`, `pid`, `startedAt`,
`version`, `cliPath`, `cliSha256` and `integrity`. The older bundled-version
fields remain null in new runner records.

- npm installs use the app's `node_modules/@andornaut/delivery-kit` and
  `package-lock.json` integrity. Before departure the runner compares the
  loaded version, CLI digest and integrity with the current install. On a
  mismatch it logs, emits a deduplicated `pin-mismatch` event and continues on
  the loaded code until a controlled idle replacement.
- Workspace archive installs use the Delivery Kit entry from `tool-pins.json`
  and the local installed selection. The runner
  records the declared archive digest as `sha256-<hex>` after checking it
  against the installed archive. It refuses new departures after the selected
  installation changes, pending controlled idle replacement.

## Retired selected admission

Before using ordinary startup in a previously enrolled workspace, finish the
owner-controlled offline retirement and preserve its historical records. The
CLI refuses dispatch while a Delivery Kit admission pin remains.

## Recent delivery status

The default `status --app ID` response includes `delivery` for that app.

| Field               | Recorded value                                                                           |
| ------------------- | ---------------------------------------------------------------------------------------- |
| `push_sha`          | The last pushed commit.                                                                  |
| `ci`                | The watch state for `push_sha`, including pending, running, success, failure or timeout. |
| `deployment`        | The outcome for `push_sha`: pending, success, failure, skipped or disabled.              |
| `last_deployed_sha` | The latest successful deployment stamp, which may precede `push_sha`.                    |

Each value is null when its evidence is unavailable. CI and deployment for the
last push are independent. An older successful deployment can remain current
while CI or deployment for a newer push is pending or failed.

## Status provenance

`status --app ID` includes `provenance` in its existing JSON report:

```json
{
  "archive": { "reason": "no_independent_verification", "status": "unknown" },
  "comparison": { "cli_sha256": "unknown", "source_commit": "unknown", "version": "unknown" },
  "installed": { "cli_sha256": null, "source_commit": null, "version": null },
  "resident": { "cli_sha256": null, "source_commit": null, "version": null },
  "resident_status": "unknown"
}
```

- `installed` reads the workspace archive selection or the app-local npm
  installation independently of the package running the status command.
  Missing, unreadable or invalid evidence is null.
- `resident` uses the startup pin capture bound into `runner.identity.json`, including its
  `cli_sha256`. It is `attested` only with the current identity token, both singleton locks held
  and a valid startup digest. Otherwise its fields are null and `resident_status` is `unknown`.
  Older identities without that digest stay unknown; `runner.json` is not an attestation source.
- Each comparison is `match`, `different` or `unknown` when either value is unavailable.
  Version and source are metadata claims. The digest compares the startup CLI bytes with the
  current installed CLI; hashing today's installed file cannot reconstruct the startup digest.
- `archive.status` stays `unknown`: neither package metadata, lockfile integrity nor matching
  installed/resident digests independently verifies a published archive. No archive verifier or
  adoption-record attestation is consumed by this report.

A provenance match does not establish readiness or authorise replacement. Inspect the existing
configuration, control, lock, idle and reporter/drain fields separately. Status performs no repair,
registry update, runner replacement or scheduling action.

Inspect external ingest progress independently of local delivery drain.

## Departures

Delivery is trunk-based. Tech merges each reviewed feature branch into the app's local `main`, as
a real merge or a fast-forward, and never pushes. There is no queue, batch merge,
cherry-pick, rewrite or revert. Each scheduled or requested departure, under `departure.lock`:

1. Restarts timed-out or unauthenticated CI watches for the pending deployment and the last
   push, then retries any pending deployment whose CI has passed. A requested departure first
   reads the local branch named by `git.main`, verifies its captured SHA and keeps that SHA.
2. For a scheduled departure, reads the local branch named by `git.main` in the canonical
   checkout. Reads the remote counterpart with `git ls-remote` in both cases.
   The read has a 25-second deadline that covers Git and its transport.
   A timeout records a blocked preflight before gate admission.
3. Skips when HEAD is the remote `main` or the last pushed SHA, or has a `gate-failed/<sha>`
   record. Nothing new means nothing departs.
4. Waits while the one-minute load is at or above `loadLimit`, re-checking it every 60 seconds
   with `departure.lock` and the runner locks held, so nothing else departs meanwhile. It
   continues once the load is below the limit. A load still at or above the limit 15 minutes after
   the scheduled slot (for a request, 15 minutes after it starts) skips the slot with
   `blocked-load` and `main` retained. A runner shutdown ends the wait without a report.
5. Stops with `blocked-push` when the remote `main` is known locally and is not an ancestor of
   HEAD. Nothing is gated or pushed; Tech merges the remote `main` into local `main`.
6. Gates HEAD on a detached scratch worktree, so merge commits are gated as they are, and
   appends `gate_passed` for HEAD once the gate passes. A docs-only range skips this step.
7. Pushes the checked SHA to main by fast-forward. A deployable Cloudflare departure also pushes
   its exact admission ref in the same atomic operation. A rejected push advances neither ref.
8. Stages observation, then watches CI and any protected GitHub deployment for that exact SHA.
   An eligible docs-only push writes no admission ref.

The runner leaves the checked-out files and local branch untouched. Git updates worktree
metadata when adding or removing a gate worktree and can update the remote-tracking ref on push.

- **Fix forward:** a red gate (install or a gate step exiting non-zero inside the running
  container) leaves `main` unpushed and records `gate-failed/<sha>`, so that SHA is never gated
  again. Red CI also requires a new commit. A failed deployment with passing CI retains its
  exact attempt identity for retry or supersession.
- **Docs-only range:** when every path changed from the remote `main` to HEAD starts with `docs/`
  (both sides of a rename count) and no deployment is pending, the departure starts no gate
  container. It pushes the exact SHA as in step 7, records `last-deploy-skipped.sha`, reports
  `deploy_skipped` and watches CI as usual; that range is never deployed. The `push` and
  `complete` reports say the gate was skipped. An unknown range (no remote `main`, or a remote
  commit missing locally), an empty diff or a pending deployment of an earlier push departs with
  the full gate, so the gated push supersedes the pending deployment. The prefix is fixed, not
  configured.
- **Gate infrastructure:** when Docker is unavailable, the image cannot be pulled, the container
  cannot be created or started, install fails with an npm network code (`E5xx`, `ETIMEDOUT`,
  `ECONNRESET`, `ECONNREFUSED`, `EAI_AGAIN`, `ENOTFOUND`, `ESOCKETTIMEDOUT`), a passing install
  skipped an optional package that `package-lock.json` lists for the container's platform (see
  [Gate container](#gate-container)), the network cannot be
  detached, more than loopback remains, copying the deployment outputs fails or the worktree
  fingerprint changes, the departure reports `blocked-gate` with the cause. It writes no
  `gate-failed` record and retries the same SHA at the next departure.
- **CI:** polls the check runs of the exact pushed commit through the existing `gh` login, or the
  public GitHub API (User-Agent `delivery-kit`) when `gh` is not installed. Only the runs named in
  `requiredNames` decide the result, from the latest run of each name: the watch fails once a
  required run completes with a conclusion other than `success`, `neutral` or `skipped`, and
  passes once every required run has completed and passed. Runs of other names, such as a
  third-party integration's check, are recorded in `ci/<sha>.json` and the log but never fail or
  hold the watch. `requiredNames` must not be empty. A workflow that skips jobs by changed paths
  lists its path-classification job in `requiredNames`, and its skippable jobs run unless that
  job explicitly reports a docs-only change, because a skipped required run counts as passing.
  delivery-kit's own workflow uses `!cancelled() && needs.changes.outputs.code != 'false'`.
  `ci/<sha>.json` marks each run `required`. A failure names the failed required runs, and a timeout names the required checks with no run and
  those still incomplete. The watch polls at least once, even past its deadline. A watch that
  reaches `timeoutSeconds` reports the status as unknown
  (`ci_timeout`), and a refused GitHub
  authentication stops the watch with `ci_auth_failed`. The next departure restarts either watch,
  so a pending deployment still runs once CI passes.
- **Deployment:** a deployable Cloudflare departure runs the configured local checks with the
  `build` step omitted. It records the deployment intent before pushing and atomically
  advances main and the lightweight `refs/tags/delivery-kit-admitted/<sha>` ref. Recovery verifies
  both refs before promoting an interrupted push. GitHub Actions builds and uploads the admitted
  artifact. The minute observer reports confirmed admission, build or deployment failures for
  the exact repository, main SHA, run, attempt and job. It keeps watching the pending receipt.
  A successful GitHub retry can complete the receipt on the next observation once local CI
  records success. Missing or ambiguous observations stay pending. The runner never uploads
  locally. It refuses a legacy local upload record, in gate worktree or sealed payload form, with
  `deploy_failure` and keeps it and its inputs until the operator clears it or a gated push
  supersedes it.
- **`request`:** an operator-authorized one-off departure of the current `main` HEAD with the same
  rules and receipts, including the 15-minute load wait, which starts when the request departs. A
  HEAD that is the last pushed SHA or failed its gate is refused. At departure, the runner compares
  the captured SHA with the local ref and uses that exact SHA for gate and push. A changed ref
  rejects the request. An unavailable ref is a main-read failure.
  The request command, runner and status validate the receipt against its file ID and
  captured SHA. An invalid receipt is preserved and blocks a drained status.

## Gate container

One container per gated SHA, named `delivery-kit-gate-<app-id>-<short sha>` and labelled
`delivery-kit-gate=<app-id>`:

- requires the complete approved tracked source inventory, rejecting extra ignored/untracked
  paths and unsupported filesystem entries before creating a source-mounted container;
- runs `gate.image` as `--user 19001:19001` with `HOME=/tmp`, `--group-add` of the staged source's
  group, `--cpus` from `resources.cpus` and `--memory <memoryMiB>m` from
  `resources.memoryMiB` (MiB);
- binds a verified source-only stage read-only at `/src` (`--mount type=bind,...,readonly`) and the npm cache
  volume at `/var/tmp` (`npm_config_cache=/var/tmp/npm`), and sets `WORKERS_CI_COMMIT_SHA`;
- checks that the image has `git`, `tar`, `ls` and `tail`, then copies `/src` without `.git`
  into `/tmp/work` and checks that the copy's tree is the commit's tree;
- captures exact commit/tree/digest pins with the source-identity helpers and validates the
  source bytes in fresh runner scratch before the stage is exposed to the image. A dirty or
  mismatched stage is rejected; original Git metadata is never mounted;
- transfers only freshly generated, sanitized Git metadata as a binary archive. The gate
  verifies its digest, genuine detached HEAD, raw/index tree, exact object inventory and clean
  status before install. Original Git configuration, history, refs, remotes, hooks and
  credentials are not copied;
- runs `install` with network access.
- after a passing install, when the commit's `package-lock.json` (lockfileVersion 2 or 3) lists
  optional packages, checks that each one npm installs on the container's platform is present,
  because npm skips an optional package whose fetch or build fails and still exits 0. `node` in
  the container reports the platform (`process.platform`, `process.arch` and libc when detected)
  and the Node and npm versions, so such a commit needs `node` in the image. The check follows
  npm's effective omit: `npm config get omit` run in the working copy (so project configuration,
  `npm_config_omit` and `NODE_ENV=production` count), joined with a best-effort reading of the
  install command's words (`--omit=X` or `--omit X`, `--production`, `--only=prod[uction]`,
  `--no-optional`, an inline `NODE_ENV=production`), less the kinds it names with `--include`.
  Expected are the `optional` entries the root and workspace folders reach whose `os`, `cpu`,
  `libc` and `engines` match and whose kind is not omitted (`dev` omits `dev` entries, `optional`
  omits `optional` ones, `peer` omits `peer` ones, and a `devOptional` entry goes only when both
  dev and optional are omitted). An unmatched, unreadable or omitted entry is skipped together
  with what only it reaches. `devOptional` entries are not checked themselves, since npm fails
  the install when one fails, nor are bundled entries. A missing package blocks the gate with a
  reason naming it, the platform, any omitted kinds and the install log. An empty install, a
  failing install and a commit without such a lock run no check.
- disconnects the Docker bridge and confirms only loopback remains.
- repeats read-only identity and clean-source validation before running the gate steps. Changed
  or unavailable identity fails closed without resetting, cleaning or rewriting source.
- runs the ordered steps in one `sh -c` script with `set -e`, logging to `NN-<name>.log`.
- allows up to four hours for install and four hours for the entire step sequence.

The identity bridge runs in the Node runner and adds no gate-image tool requirement. Builds
read genuine Git identity alongside the existing `WORKERS_CI_COMMIT_SHA`; no synthetic commit,
build-ID override or consumer-specific identity environment is required.

Installers may change only `core.hooksPath` in the generated Git configuration; all other
configuration and source-identity fields remain pinned. Validation disables hooks and
fsmonitor only for its own Git commands, leaving installer and category configuration untouched.

After a gate the host attempts to copy the logs and remove the container, including after a
failure or timeout. A passing gate compares Git status and the contents of the files it reports
with the pre-gate fingerprint. A change discards the result. The host copies out only the logs;
build outputs stay in the container because GitHub Actions builds the deployment. If container
removal cannot be confirmed, it retains the source stage and blocks an otherwise passing gate.
The next gate attempts to remove leftover containers for the app.

## Test overrides

Two environment variables are test-only overrides for the contract harness, never configuration.
`run` honours them. An invalid value stops the command.

- `DELIVERY_KIT_TEST_CLOCK` names a JSON file `{epoch, realStartMs, speed, maxRealSleep?}`.
  Virtual time is `epoch` plus the sum of a `clock-offsets` file beside it (one number per line)
  plus the elapsed wall time times `speed`; both files are re-read on every reading. A runner sleep
  lasts until virtual time has advanced by its full interval. With `maxRealSleep` (seconds), each
  real wait is at most that long and the clock is re-read after it, so a stepped clock ends the
  sleep promptly.
- `DELIVERY_KIT_TEST_LOADAVG` is a one-minute load average, a decimal number of at least 0 such as
  `0.5`, read in place of the host load. A `loadLimit` of 0 still holds every departure, after the
  15-minute load wait.
