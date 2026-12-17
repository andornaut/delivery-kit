# Resident runner

Run one root runner per Coordination Kit root with `delivery-kit run` in the foreground or
`delivery-kit start` for detached supervision. The root runner hosts one app runner per delivery
app ([Commands](commands.md)) in its process. Each app runner loads its app's `delivery-kit.json`
and uses its delivery schedule (`schedule.cron`, in the system time zone) and the periodic
local resource sampler, with its own bus, locks, receipts, control, outbox and messages. Use
`deliver APP --key KEY` for an authorized one-off against exact local main. The app runner
executes deliveries.

- **App set:** the root runner reads `role list` once, at startup. Apps added to or removed from
  it, and new or removed `delivery-kit.json` files, take effect at the next root runner start;
  there is no live reload.
- **Isolation:** an app whose configuration fails to load, whose app locks are held or whose
  legacy outbox check fails is logged in the root `runner.log` as `bus: APP: not started: ...` or
  `bus: APP: runner stopped: ...`, while the other apps keep running. `status` lists a
  configuration problem in that app's `problems`.
  Once no app runner is left, the root runner stops too ([Commands](commands.md)).
- **Departure errors:** an unexpected error in one scheduled or requested delivery ends that
  delivery only. The app runner logs it with its stack, reports `blocked-departure` with the
  error and keeps its schedule. After a failed request, pending requests wait for the next
  scheduled minute. A runner that stops for any other reason is not restarted.
- **Time:** the cron schedule and day boundaries use the system time zone. A local time that a
  daylight saving change skips does not run, and a matching minute of a repeated hour runs once,
  at its first occurrence. Stored timestamps are UTC.

## Delivery messages

The runner sends each delivery event as a Coordination Kit message through the installed CLI at
the Coordination Kit root. It runs the running Node binary with the CLI file and an argument
array, without a shell:

```sh
node <root>/node_modules/@andornaut/coordination-kit/dist/cli.js --root <root> \
  msg send --from delivery-kit --to APP --default-role --key KEY --body-file FILE
```

Each app address carries `--default-role` and reaches that app's default role, because an app can
gain roles later. A `--notify` address that names a role
([Message recipients](commands.md#message-recipients)) goes as written, without
`--default-role`.

The message uses the default queue intent. The child inherits the runner's environment without
the agent session variables `CLAUDE_CODE_SESSION_ID` and `CODEX_THREAD_ID`, so the store
attributes each message to the `delivery-kit` sender alone.

- **Startup:** messaging is always on. Before the root runner starts, the command checks that the
  CLI file exists and that `--root <root> --version --json` reports a `version` in
  `>=20.3.0 <21.0.0`, and reads the apps with `role list`; otherwise it exits without starting
  ([Commands](commands.md)). Each app runner logs
  `bus: Coordination Kit VERSION messaging on; recipients ...`.
- **Recipients:** the app and each `--notify` address, once each, so a `--notify` address equal
  to the app ID adds no second send. There is no worker-parent routing.
- **Keys:** one message per (event, recipient). The key is the event ID, a colon and the address
  with any `/` replaced by `.`, for example `ID:games-workspace`. Coordination
  Kit derives the message ID from the sender and key, so each recipient needs its own key. Keys
  stay within `[A-Za-z0-9._:-]` and 194 characters. A repeated key returns a duplicate result,
  which the runner treats as stored.
- **Outbox:** the runner writes each message body durably to `bus/outbox/<key>.json` before
  sending, and removes it once the send exits 0. A background loop sends pending messages oldest
  first and retries a failed key after 5 seconds, doubling to at most 300 seconds. A send
  interrupted by a crash or shutdown is retried with the same key at the next start, so it never
  duplicates a message. Deliveries never wait for a send, and `stop` and drain never wait
  for pending messages. `status` reports the count as `outbox_pending`.
- **Exit codes:** `msg send` exit 0 means stored, or a duplicate when stdout reports
  `"duplicate": true`. Exit 2 (usage error) and exit 3 (refused, with one stderr line
  `{"error": CODE}` such as `recipient-unregistered`, `message-role-unregistered`,
  `role-ambiguous`, `id-conflict`, `body-too-large` or `secret-shaped-body`) are permanent,
  whatever the code. Exit 1, any other exit, a signal, a timeout or a spawn failure is transient
  and retried.
- **Parking:** the runner never retries a permanent failure. It durably writes
  `bus/outbox/parked/<key>.cause`, a JSON record with `schema`, `key`, `to`, `exit`, `error` (the
  refusal code or null), `stderr` (the first stderr line, at most 200 printable characters, when
  there is no code, otherwise null) and `parkedAt`, then renames the unchanged body to
  `bus/outbox/parked/<key>.json`. A later event with a parked key is not queued again. `status`
  reports the parked count as `outbox_parked`, which never holds back `idle`. To
  retry after fixing the cause, move `parked/<key>.json` back to `outbox/<key>.json` and remove
  `parked/<key>.cause`; the runner sends it at its next start or when the send loop next wakes.
- **Log:** each event is also one `runner.log` line, `bus: event JSON`. Send outcomes are logged as
  `bus: message KEY to ADDRESS sent`, `already stored`, `not sent (CAUSE); retrying in N s` or
  `parked: CODE`, where `CODE` is the refusal code or `exit N` without one. A refusal the runner
  cannot park is logged as `refused (CODE) but not parked (CAUSE); retrying in N s`.

### Message body

Each body is one schema 1 event: a JSON object and a newline under 4096 bytes. The schema lives
in `src/state/events.ts`.

- **Fields:** `schema`, `id`, `appId`, `kind`, `type`, `key`, `at`, `sha`, `status`,
  `detail` and `work`. The event ID is the SHA-256 hex digest of `${appId}\n${type}\n${key}`.
  `sha` is the key when the key is a commit SHA. The runner sets it explicitly for
  `attempt-captured` and for `deploy_failure` keys that add a run or `:legacy` suffix. `at` is
  UTC to the second. `detail` carries the operator-facing text; one that does not fit is cut at
  a character boundary and ends in `[truncated]`.
- **Deduplication:** the runner records each (type, key) at most once while it runs. Across
  restarts, Coordination Kit stores each key once.
- **`runner.started`:** recorded at each start with the runner token when available. Its
  `detail` is a JSON string with `token`, `deliveryKitVersion` and `cliSha256` for the running
  Delivery Kit.
- **`work`:** on a deploy event with status `ok` or `skipped`, the work IDs whose
  `docs/work/<id>.md` front matter is `status: done` at this SHA but not at the last complete SHA,
  from `git` in the app checkout; `[]` when none, null when either commit is unknown. A commit is
  complete once its push, CI and deploy events are `ok` (deploy `ok` or `skipped`) within one
  runner's lifetime; the runner keeps the last one in `bus/last-complete.sha`. Elsewhere `work` is
  null. A deploy event recorded before an earlier commit completes can list items that commit
  also lists; the consumer records each item once.
- **Capture evidence:** `attempt` identifies the candidate before load and source checks.
  `attempt-captured` retains its attempt key and records the full SHA after the gate verifies the
  immutable source snapshot, before executing a gate. A docs-only delivery records the SHA
  selected for the pinned push after preflight, identified as docs-only in the event detail.
  Idle scheduled minutes, stale requests and failures before capture have no capture event.
  Gate, push, CI and deploy outcomes retain their own evidence.
- **COMPLETE:** a consumer projection with a unique `(app ID, complete, sha)` key, formed
  when the gate passes (`gate_passed`) or a docs-only range skips it (`gate_skipped`), push and CI
  succeed and the deploy status is `ok` or `skipped`. The runner records no `complete` event.

| `type`                                                               | `kind`    | `status`  |
| -------------------------------------------------------------------- | --------- | --------- |
| `attempt`, `attempt-captured`                                        | `attempt` | null      |
| `blocked-main`, `blocked-fetch`, `blocked-load`, `blocked-departure` | `attempt` | `blocked` |
| `gate_passed`                                                        | `gate`    | `ok`      |
| `gate_skipped`                                                       | `gate`    | `skipped` |
| `blocked-gate`                                                       | `gate`    | `blocked` |
| `blocked-full-gate`, `blocked-install`                               | `gate`    | `failed`  |
| `push`                                                               | `push`    | `ok`      |
| `blocked-push`                                                       | `push`    | `blocked` |
| `ci_pending`                                                         | `ci`      | null      |
| `ci_success`                                                         | `ci`      | `ok`      |
| `ci_failure`                                                         | `ci`      | `failed`  |
| `ci_auth_failed`                                                     | `ci`      | `blocked` |
| `ci_timeout`                                                         | `ci`      | `timeout` |
| `deploy_success`                                                     | `deploy`  | `ok`      |
| `deploy_failure`                                                     | `deploy`  | `failed`  |
| `deploy_skipped`, `deploy_disabled`                                  | `deploy`  | `skipped` |
| `scheduled-delivery-status`, `runner.started`                        | `runner`  | null      |

`blocked-full-gate` and `blocked-install` are failed gates: the SHA is never gated again.
`blocked-gate` is a gate that could not run; a forbidden tracked path refusal also records the
SHA as failed. `blocked-departure` is an unexpected error that
ended one delivery; the next delivery tries again. `deploy_disabled` reports a push under
`deploy.mode` `none`. `scheduled-delivery-status` reports each scheduled minute, keyed by its
epoch second, when
`reports.scheduledTicks` is true. A null status is progress or a notice, not an outcome.

Event files from earlier releases, and an unmigrated `bus/events` outbox that keeps an app from
starting, are described in [State](state.md#earlier-event-files).

## Supervision

`start` inherits the caller's environment. Git push and `gh` authentication must work
in the root runner's environment. Both commands act on the root runner in `<root>/.delivery-kit/`.

- `stop [--timeout SECONDS]` polls `status` (default timeout 900 s) until every app is idle: no
  active delivery, deploy retry, CI watch or pending delivery request. It never waits
  for pending Coordination Kit messages. It then sends `SIGTERM` to the PID in the root
  `runner.json`, but only while the root `runner.lock` holds the token `runner.json` records for
  that PID, so a recycled PID is never signalled. It waits up to 150 s for both root
  locks to be free and prints one JSON line `{schema, locksFree, method, pid, stopped}`, `method`
  being `signal` or `none`. It exits 0 when the root runner stopped with both locks free, or when
  none was running (`method` `none`, `pid` null). On a timeout, or when the PID does not hold the
  identity, it exits 1 and leaves the runner running and untouched.
- `start [--notify ADDR]...` exits 3 and starts nothing while either root lock is held. It spawns
  the running Node binary directly with the running Delivery Kit CLI as `run --root ROOT`,
  passing the absolute Coordination Kit root and the same `--notify` values as flags, detached in
  its own session from the root with stdout and stderr appended to
  `<root>/.delivery-kit/runner.out`, creating its parent directory if needed. It waits up to 30 s
  for both root locks, a current identity and a `runner.json` naming that PID, then prints
  `{schema, method, pid, started, status}`, where `method` is `spawn`, `started` is true and
  `status` is `{running, idle}`. A root runner that does not come up, or exits first, exits 1.

Neither command changes desired delivery control or starts any other tool. Both use the status
report and `runner.json` to attest the root runner. Both refuse replacement when `status` cannot
verify a present pending or prepared deployment receipt of any app. Use the reported path and
reason to repair the receipt before attempting replacement. When starts race, the root locks
admit only one root runner.

Upgrade or replace a supervised root runner in a quiet window:

1. Install the new Delivery Kit in the root and run `npm ci`.
2. Run `stop`, which waits until every app is idle.
3. Run `start`.
4. Verify exactly one holder of each root lock with `status` (`runner.runner_lock_held`,
   `runner.loop_lock_held`, `runner.identity_status` `current`), and each app's locks in `apps`.
5. Observe the next scheduled delivery.

## Observer adoption

`status` reports no observer adoption. Verify root runner identity and both root locks with
`status`, and message delivery with each app's `outbox_pending`, `outbox_parked` and
Coordination Kit.

## Runner record

At startup, while holding its locks, the root runner, and each app runner in its bus, writes one
record, `runner.json`, then writes its `token` into `runner.lock`:

| Field                                 | Content                                                                               |
| ------------------------------------- | ------------------------------------------------------------------------------------- |
| `schema`                              | `2`.                                                                                  |
| `pid`, `token`                        | The runner process and its instance token, `PID:STARTED_NS:UUID`.                     |
| `started_at`, `started_ns`            | The start time in ISO seconds and in epoch nanoseconds.                               |
| `version`, `source_commit`            | The loaded Delivery Kit version and its `SOURCE_COMMIT`, or null.                     |
| `cli_path`, `cli_sha256`, `tool_root` | The loaded `dist/cli.js`, its SHA-256 at startup, and its package directory.          |
| `config`, `config_sha256`             | The app's `delivery-kit.json` and its SHA-256 as loaded, or null for the root runner. |
| `notify`                              | The root runner's `--notify` addresses, or null for an app runner.                    |
| `state_dir`                           | The directory that holds the record.                                                  |

`status` attests the record only while `runner.lock` is held with its `token`. The runner reads
no app pin: it runs only the package installed in the root.

## Recent delivery status

Each `apps[]` entry of the `status` response includes `delivery` for that app.

| Field               | Recorded value                                                                                  |
| ------------------- | ----------------------------------------------------------------------------------------------- |
| `push_sha`          | The last pushed commit.                                                                         |
| `ci`                | The watch state for `push_sha`: pending, running, success, failure, timeout or unauthenticated. |
| `deployment`        | The outcome for `push_sha`: pending, success, failure, skipped or disabled.                     |
| `last_deployed_sha` | The latest successful deployment stamp, which may precede `push_sha`.                           |

Each value is null when its evidence is unavailable. CI and deployment for the
last push are independent. An older successful deployment can remain current
while CI or deployment for a newer push is pending or failed.

## Status provenance

`status` includes `provenance` in its `runner` report:

```json
{
  "archive": { "reason": "no_independent_verification", "status": "unknown" },
  "comparison": { "cli_sha256": "unknown", "source_commit": "unknown", "version": "unknown" },
  "installed": { "cli_sha256": null, "source_commit": null, "version": null },
  "resident": { "cli_sha256": null, "source_commit": null, "version": null },
  "resident_status": "unknown"
}
```

- `installed` reads the package that runs the status command: its version, `SOURCE_COMMIT` and
  CLI digest. Missing, unreadable or invalid evidence is null.
- `resident` uses the startup capture in the root `runner.json`, including its `cli_sha256`.
  It is `attested` only with the current identity token, both root locks held and a valid
  startup digest. Otherwise its fields are null and `resident_status` is `unknown`.
- Each comparison is `match`, `different` or `unknown` when either value is unavailable.
  Version and source are metadata claims. The digest compares the startup CLI bytes with the
  current installed CLI; hashing today's installed file cannot reconstruct the startup digest.
- `archive.status` stays `unknown`: neither package metadata, lockfile integrity nor matching
  installed/resident digests independently verifies a published archive. No archive verifier or
  adoption-record attestation is consumed by this report.

A provenance match does not establish readiness or authorize replacement. Inspect the existing
configuration, control, lock, idle and drain fields separately. Status performs no repair,
runner replacement or scheduling action.

## Deliveries

Delivery is trunk-based. Tech merges each reviewed feature branch into the app's local `main`, as
a real merge or a fast-forward, and never pushes. There is no queue, batch merge,
cherry-pick, rewrite or revert. Each scheduled or requested delivery, under `departure.lock`:

1. Restarts timed-out or unauthenticated CI watches for the pending deployment and the last
   push, then retries any pending deployment whose CI has passed. A requested delivery first
   reads the local delivered branch ([Git settings](configuration.md#git-settings)), verifies
   its captured SHA and keeps that SHA.
2. For a scheduled delivery, reads the local delivered branch in the canonical
   checkout. Reads the remote counterpart with `git ls-remote` in both cases, with a 25-second
   deadline that covers Git and its transport. An unreadable local branch reports
   `blocked-main`; a failed or timed-out remote read reports `blocked-fetch`.
3. Skips when HEAD is the remote `main` or the last pushed SHA, or has a `gate-failed/<sha>`
   record. Nothing new means nothing is delivered.
4. Waits while the one-minute load is at or above `loadLimit`, re-checking it every 60 seconds
   with `departure.lock` and the runner locks held, so nothing else is delivered meanwhile. It
   continues once the load is below the limit. A load still at or above the limit 15 minutes after
   the scheduled minute (for a request, 15 minutes after it starts) skips that delivery with
   `blocked-load` and `main` retained. A runner shutdown ends the wait without a report.
5. Stops with `blocked-push` when the remote `main` is known locally and is not an ancestor of
   HEAD. Nothing is gated or pushed; Tech merges the remote `main` into local `main`.
6. Gates HEAD on a detached scratch worktree, so merge commits are gated as they are, and
   records `gate_passed` for HEAD once the gate passes. A docs-only range skips this step.
7. Pushes the checked SHA to main by fast-forward, after durably recording it in
   `push-intent.json`. A deployable Cloudflare delivery also pushes its exact admission ref in the
   same atomic operation. A rejected push advances neither ref.
8. Stages observation, then watches CI and any protected GitHub deployment for that exact SHA.
   An eligible docs-only push writes no admission ref.

The runner leaves the checked-out files and local branch untouched. Git updates worktree
metadata when adding or removing a gate worktree and can update the remote-tracking ref on push.

- **Push intent:** the runner removes `push-intent.json` once the push, its events, deployment
  staging and CI watch are recorded. A delivery that stops after pushing, or whose push reports a
  failure, leaves it. The next delivery, after reading the remote `main` in step 2 and before
  step 3, records a push whose SHA the remote `main` holds as if it had just completed: it
  updates `last-push.sha`, reports `push` (and `gate_skipped` for a docs-only range), stages or
  skips the deployment and watches CI. Otherwise it discards the intent. A hosted Cloudflare
  deployment is recovered by its prepared deployment record, which verifies the admission ref.
- **Fix forward:** a red gate (install or a gate step exiting non-zero inside the running
  container) leaves `main` unpushed and records `gate-failed/<sha>`, so that SHA is never gated
  again. Red CI also requires a new commit. A failed deployment with passing CI retains its
  exact attempt identity for retry or supersession.
- **Forbidden tracked path:** when source admission refuses a tracked path by name (see
  [Source identity library](libraries.md#source-identity-library)), no container is created.
  The delivery reports `blocked-gate` naming the path and records `gate-failed/<sha>`, so that SHA
  is not gated again; the next delivery gates a new main HEAD.
- **Docs-only range:** when every path changed from the remote `main` to HEAD starts with `docs/`
  (both sides of a rename count) and no deployment is pending, the delivery starts no gate
  container. It pushes the exact SHA as in step 7, records `last-deploy-skipped.sha`, reports
  `deploy_skipped` and watches CI as usual; that range is never deployed. The `gate_skipped`
  event and the `push` detail say the gate was skipped. An unknown range (no remote `main`, or a
  remote commit missing locally), an empty diff or a pending deployment of an earlier push is
  delivered with the full gate, so the gated push supersedes the pending deployment. The prefix
  is fixed, not configured.
- **Gate infrastructure:** the delivery reports `blocked-gate` with the cause, writes no
  `gate-failed` record and retries the same SHA at the next delivery when:
  - Docker is unavailable, the image cannot be pulled, or the container cannot be created or
    started;
  - copying the source into the container, or source identity validation, fails for a reason
    other than a forbidden tracked path;
  - install fails with an npm network code (`E5xx`, `ETIMEDOUT`, `ECONNRESET`, `ECONNREFUSED`,
    `EAI_AGAIN`, `ENOTFOUND`, `ESOCKETTIMEDOUT`);
  - a passing install skipped an optional package that `package-lock.json` lists for the
    container's platform ([Gate container](#gate-container));
  - the network cannot be detached, or more than loopback remains;
  - copying the logs out fails, the worktree fingerprint changes or container removal cannot be
    confirmed.
- **CI:** polls the check runs of the exact pushed commit through the existing `gh` login, or the
  public GitHub API (User-Agent `delivery-kit`) when `gh` is not installed. Only the runs named in
  `requiredNames` decide the result, from the latest run of each name: the watch fails once a
  required run completes with a conclusion other than `success`, `neutral` or `skipped`, and
  passes once every required run has completed and passed. Runs of other names, such as a
  third-party integration's check, are recorded in `ci/<sha>.json` and the log but never fail or
  hold the watch. `ci/<sha>.json` marks each run `required`. A workflow that skips jobs by
  changed paths lists its path-classification job in `requiredNames`, and its skippable jobs run
  unless that job explicitly reports a docs-only change, because a skipped required run counts as
  passing. delivery-kit's own workflow uses `!cancelled() && needs.changes.outputs.code != 'false'`.
  A failure names the failed required runs, and a timeout names the required checks with no run
  and those still incomplete, plus the last query error when the final query failed. The watch polls at least once, even past its deadline. A watch that
  reaches `timeoutSeconds` reports the status as unknown (`ci_timeout`), and a refused GitHub
  authentication stops the watch with `ci_auth_failed`. The next delivery restarts either watch,
  so a pending deployment still runs once CI passes.
- **Deployment:** under `deploy.mode` `cloudflare` the gate omits the step named `build`. A
  deployable Cloudflare delivery records the deployment intent before pushing and atomically
  advances main and the lightweight `refs/tags/delivery-kit-admitted/<sha>` ref. Recovery verifies
  both refs before promoting an interrupted push. GitHub Actions builds and uploads the admitted
  artifact. The minute observer reports confirmed admission, build or deployment failures for
  the exact repository, main SHA, run, attempt and job. It keeps watching the pending receipt.
  A successful GitHub retry can complete the receipt on the next observation once local CI
  records success. Missing or ambiguous observations stay pending. The runner never uploads
  locally. It refuses a legacy local upload record, in gate worktree or sealed payload form, with
  `deploy_failure` and keeps it and its inputs until the operator clears it or a gated push
  supersedes it.
- **`deliver`:** a user-authorized one-off delivery of the current `main` HEAD with the same
  rules and receipts, including the 15-minute load wait, which starts when the request starts. A
  HEAD that is the last pushed SHA or failed its gate is refused. At delivery, the runner compares
  the captured SHA with the local ref and uses that exact SHA for gate and push. A changed ref
  rejects the request. An unavailable ref is a main-read failure. Pending requests start in key
  order. Their events use the key `request-KEY`.
  The `deliver` command, runner and status validate the receipt against its file name and
  captured SHA. An invalid receipt is preserved and blocks an idle status. See
  [state](state.md#delivery-request-receipts) for the receipt format.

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
fsmonitor through the environment of its own Git commands only.

After a gate the host attempts to copy the logs and remove the container, including after a
failure or timeout. A passing gate compares Git status and the contents of the files it reports
with the pre-gate fingerprint. A change discards the result. The host copies out only the logs;
build outputs stay in the container because GitHub Actions builds the deployment. If container
removal of a created container cannot be confirmed, it retains the source stage and blocks an
otherwise passing gate. When `docker create` failed, as when Docker is down, no container holds
the stage and it is released. The next gate attempts to remove leftover containers for the app.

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
  `0.5`, read in place of the host load. A `loadLimit` of 0 still holds every delivery, after the
  15-minute load wait.
