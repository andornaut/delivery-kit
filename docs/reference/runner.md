# Resident runner

Run one workspace runner per workspace with `delivery-kit runner run` in the foreground or
`delivery-kit runner start` in the background, [under systemd](#systemd-unit), [under launchd](#launchd-agent)
or detached. The workspace runner hosts one project runner per delivery project ([Commands](commands.md)) in
its process. Each project runner loads its project's `delivery-kit.json` and uses its optional delivery
schedule (`cron`, in the system time zone), with its own bus, locks, receipts, control, outbox and messages.
Use `delivery ship PROJECT` for an authorized one-off against the exact local HEAD of the delivered branch.
Omit `cron` for one-off-only delivery. Initially paused projects still host the runner and observer; runtime
control governs delivery admission.

- **Project set:** the workspace runner selects projects and loads their configurations at startup.
  [Replace the runner](../guides/operations.md#replace-the-runner) to add a project, stop watching one
  or load a changed configuration. Before each gate and push, the runner reads `session list` again.
  If the project is missing, has moved or no longer has `delivery-kit.json`, the runner skips delivery
  and logs why. If it cannot read the list, it delivers nothing and reports `delivery_error`.
- **Isolation:** a project whose configuration fails to load or whose project lock is held is logged by the
  workspace runner as `PROJECT: not started: ...`, and one whose runner fails as `PROJECT: stopped: ...`,
  while the other projects keep running. `status` lists a configuration problem in that project's `problems`.
  Once no project runner is left, the workspace runner stops too ([Commands](commands.md)).
- **Delivery errors:** an unexpected error in one scheduled or requested delivery ends that
  delivery only. The project runner reports `delivery_error` with the error, logs its stack at `debug` and
  keeps its schedule. It reports an unreadable receipt and continues processing other requests.
  If an error prevents request processing, the runner retries at the next scheduled minute or
  after 60 seconds in one-off-only mode. A runner that stops for any other reason is not restarted.
- **Time:** the cron schedule and day boundaries use the system time zone. A local time that a
  daylight saving change skips does not run, and a matching minute of a repeated hour runs once,
  at its first occurrence. Stored timestamps are UTC.

## Delivery messages

The runner logs every delivery event and sends two kinds as Coordination Kit messages. A result
that needs no action goes to the project with `--fyi`, which wakes nobody: the project reads it at its next
inbox check. A failure that needs action goes to the project and every `--notify` address, and wakes
them. A [repeated failure](#repeated-failures) of a delivery goes at most to the project, with `--fyi`.
The [event table](#events) names the recipients of each type. The runner calls the workspace's
Coordination Kit CLI with its own Node binary and an argument array, without a shell:

```sh
node <workspace>/node_modules/@andornaut/coordination-kit/dist/cli.js --workspace <workspace> \
  msg send --from delivery-kit --to PROJECT --key KEY --body-file FILE --format json [--fyi]
```

A bare project address reaches the project's default role
([Message recipients](commands.md#message-recipients)).

The child inherits the runner's environment without the agent session variables
`CLAUDE_CODE_SESSION_ID`, `CODEX_THREAD_ID`, `COORDINATION_KIT_PI_SESSION_ID`, `COORDINATION_KIT_VIBE_SESSION_ID`, `PI_ROAM_SESSION_ID`,
`PI_SESSION_ID` and `VIBE_SESSION`, so the store
attributes each message to the `delivery-kit` sender alone.

- **Startup:** messaging is always on. Before the workspace runner starts, the command checks that the
  CLI file exists and that `--workspace <workspace> --version --format json` reports a
  [supported release](../guides/getting-started.md#prerequisites): one whose
  `interface` is 6. It then reads the projects with `session list`; otherwise it exits without
  starting ([Commands](commands.md)). Each project runner names the
  recipients of failures in its `started` line.
- **Recipients:** each address gets a message once, so a `--notify` address equal to the project ID
  adds no second send.
- **Keys:** one message per (event, recipient). The key is the event ID, a colon and the address
  with any `/` replaced by `.`, for example `ID:example.lead`. Coordination Kit derives the message
  ID from the sender and key, so each recipient needs its own key. Keys stay within
  `[A-Za-z0-9._:-]` and 194 characters. A repeated key returns a duplicate result, which the runner
  treats as stored.
- **Outbox:** the runner writes each message body durably to `bus/outbox/<key>.txt`, or
  `<key>.fyi` for one sent with `--fyi`, before sending, and removes it once the send exits 0. A
  background loop sends pending messages oldest first and retries a failed key after 5 seconds,
  doubling to at most 300 seconds. A send interrupted by a crash or shutdown is retried with the
  same key at the next start, so it never duplicates a message. Deliveries never wait for a send,
  and startup, `runner stop` and drain never wait for pending messages. `status` reports the count
  as `outboxPending`.
- **Exit codes:** `msg send` exit 0 means stored, or a duplicate when stdout reports
  `"duplicate": true`. Exit 2 (usage error) and exit 3 (refused, with one stderr line
  `{"error": CODE}` such as `recipient-unknown`, `id-conflict`, `body-too-large` or
  `body-secret`) are permanent, whatever the code. Exit 1, any other exit, a signal, a
  timeout or a spawn failure is transient and retried. So is exit 2 or 3 of a Coordination Kit whose
  interface this runner does not support, or that cannot report it, as while an install replaces it:
  the runner checks the interface again before it parks a message.
- **Parking:** the runner never retries a permanent failure. It durably writes
  `bus/outbox/parked/<key>.cause`, a JSON record with `schema`, `key`, `to`, `exit`, `error` (the
  refusal code or null), `stderr` (the first stderr line, at most 200 printable characters, when
  there is no code, otherwise null) and `parkedAt`, then moves the unchanged body file
  to `bus/outbox/parked/`. A later event with a parked key is not queued again. `status`
  reports the parked count as `outboxParked`, which never holds back `idle`. See
  [Retry a parked message](../guides/operations.md#retry-a-parked-message).
- **Log:** each event is also one [log](#log) line. A sent or already stored message is logged at
  `debug`, a failed send as `message KEY to ADDRESS not sent: CAUSE; next try in 5 s` and a parked
  message as `message KEY to ADDRESS parked: CODE`, where `CODE` is the refusal code or `exit N`
  without one.

### Message body

Each body is text under 4096 bytes: the project ID and what happened, then the event's `detail`, which
includes any remedy. A result lists the work it completes, if any, and ends with
`No action needed.`:

```text
demo: delivered 2c554cb3029f: CI passed, deployed.
GitHub delivery for 2c554cb3029f..., run 12 attempt 1 job 34 succeeded; CI passed.
Work done: demo-0123.
No action needed.
```

### Repeated failures

The first failure of a cause below wakes its recipients. Each repeat goes to the project alone
with `--fyi`, until the cause ends. The runner keeps this in memory, so a restart wakes them
again, as does a failure whose first message could not be queued. A repeat for a request that cannot
be read is only logged, since without a schedule it recurs every 60 seconds.

| Cause                                             | Ends when                                        |
| ------------------------------------------------- | ------------------------------------------------ |
| `main_blocked`: the local branch is unreadable    | the branch is read                               |
| `fetch_blocked`: the remote branch is unreadable  | the branch is read, also for a deployment        |
| `push_blocked`: the remote branch is not in HEAD  | HEAD contains the remote branch                  |
| `push_blocked`: the push fails or times out       | a push succeeds                                  |
| `gate_blocked`: the gate does not run, per commit | another commit fails, or a gate passes           |
| `gate_blocked`: no deployment intent, per commit  | another commit fails, or an intent is recorded   |
| `delivery_error`: an error in a delivery          | a push succeeds                                  |
| `delivery_error`: a request cannot be read        | the runner handles its requests without an error |

### Events

Each event is one line in the runner log and, by its type, a message. The levels, the log lines and the
message texts live in `src/state/events.ts`.

- **ID:** the SHA-256 hex digest of `${projectId}\n${type}\n${key}`, which leads the message keys.
- **Detail:** the operator-facing text of the message. One that does not fit is cut at a character
  boundary and ends in `[truncated]`, as is a cause in the log.
- **Deduplication:** the runner records each (type, key) at most once while it runs. Across
  restarts, Coordination Kit stores each key once.
- **Work done:** the message of a `deploy_success` or `deploy_skipped` lists the work IDs whose
  `docs/work/<id>.md` front matter is `status: done` at this SHA but not at the last complete SHA,
  from `git` in the project checkout; none when either commit is unknown. A commit is
  complete at its `deploy_success` or `deploy_skipped`, which follow passing CI; the runner keeps
  the last one in `bus/last-complete.sha`. A superseded commit's items appear in the later commit's
  message.
- **Capture evidence:** `attempt_captured` names the commit after source admission verifies the
  gate worktree, before executing a gate. A docs-only delivery names the commit selected for
  the pinned push after preflight, and says that the push is docs-only. Idle scheduled minutes,
  stale requests and failures before capture have no capture event. Gate, push, CI and deploy
  outcomes retain their own evidence.
- **Final result:** each pushed commit ends in one of `deploy_success`, `deploy_skipped`,
  `deploy_superseded` or `ci_superseded`, or in a failure. The first three are reported only after
  CI passes, so they alone mean that the gate, push and CI are done. The runner reports a result
  before it records it, so a crash between the two repeats the event under the same key, which
  Coordination Kit stores once.

`project` in the last column is a message without a wake. A [repeated failure](#repeated-failures) of a
delivery is sent that way or only logged.

| `type`                                                    | Level     | Sent to                |
| --------------------------------------------------------- | --------- | ---------------------- |
| `attempt_captured`                                        | `debug`   | log only               |
| `main_blocked`                                            | `error`   | project and `--notify` |
| `fetch_blocked`, `delivery_error`                         | `warning` | project and `--notify` |
| `request_rejected`                                        | `info`    | project                |
| `gate_passed`, `gate_skipped`                             | `info`    | log only               |
| `gate_blocked`: no result                                 | `warning` | project and `--notify` |
| `gate_blocked`: a refused commit, or no deployment intent | `error`   | project and `--notify` |
| `gate_failed`                                             | `error`   | project and `--notify` |
| `push`                                                    | `info`    | log only               |
| `push_blocked`: the push fails or times out               | `warning` | project and `--notify` |
| `push_blocked`: the remote branch is not in HEAD          | `error`   | project and `--notify` |
| `ci_success`                                              | `info`    | log only               |
| `ci_superseded`                                           | `info`    | project                |
| `ci_failure`, `ci_unauthenticated`                        | `error`   | project and `--notify` |
| `ci_timeout`                                              | `warning` | project and `--notify` |
| `deploy_success`, `deploy_skipped`, `deploy_superseded`   | `info`    | project                |
| `deploy_failure`                                          | `error`   | project and `--notify` |

`gate_failed` is a failed gate: no scheduled delivery gates the SHA while its
[record](state.md#retention) exists. It always wakes its recipients. `gate_blocked` is a gate that could not run, or a passing gate whose deployment intent could
not be recorded; a forbidden tracked path refusal also records the SHA as failed.
`delivery_error` is an unexpected error that ended one delivery; the next delivery tries again.
Without a schedule, messages and log lines name `delivery ship PROJECT` instead of the next delivery.
`request_rejected` is a `delivery ship` request whose commit is no longer the local HEAD.
`deploy_skipped` reports a push that passed CI and is never deployed, with the reason in its detail:
every changed path matches `deploy.skipPattern`, every changed path is under `docs/`, or the project has
no `deploy`. `deploy_superseded` reports a commit that passed CI and whose deployment a later push
replaced. `ci_superseded` reports a commit whose push runs a later push cancelled; the later
commit's delivery decides. A `ci_success` after a `ci_failure` for the same SHA reports a [CI
recheck](#deliveries) that found every rerun passing. A scheduled minute sends no event of its own; read the delivery state with `status`.

## Supervision

[`runner start` and `runner stop`](commands.md#command-semantics) supervise the workspace runner in
`<workspace>/.delivery-kit/`. A detached workspace runner inherits the environment of the `runner start`
caller. One under systemd or launchd has that of the user's service manager with the `PATH` in the
unit or agent and without an SSH agent, so Git pushes with the keys of the SSH configuration.
Git push and `gh` authentication must work there. The workspace `runner.lock` admits only one workspace runner
when starts race. See [Replace the runner](../guides/operations.md#replace-the-runner).

The output of `runner start` and `runner stop` is the same with a unit, with an agent and detached. Both
fail with the cause when the service manager fails. A start that the service manager makes by itself:

- runs no `check`: a project whose configuration is invalid is logged and the others run;
- takes the `--notify` addresses of the last `runner start` from `runner-notify`.

### Log

The workspace runner logs its own lines, and each project runner those of its project.

| Runner                                  | Workspace runner                       | Project runner          |
| --------------------------------------- | -------------------------------------- | ----------------------- |
| Detached, or `runner run` in a terminal | `<workspace>/.delivery-kit/runner.log` | `runner.log` in the bus |
| Under a launchd agent                   | `<workspace>/.delivery-kit/runner.log` | `runner.log` in the bus |
| Under a systemd unit                    | The journal                            | The journal             |

The runner uses the journal when its stderr is the stream that systemd names in `JOURNAL_STREAM`, so a unit
that redirects its output to a file keeps the files. Coordination Kit's service writes its log by the same
convention:

- **Line:** `SUBJECT: MESSAGE (CODE)`. The subject is the project ID; a line about the runner itself has
  none. The code is an event type and appears only for an event.
- **Message:** one entry for each thing that happened, in words for a person. It starts in lower case and has
  no full stop, JSON, time, program name or internal name. `\n` replaces a newline.
- **Levels:**
  - `error`: it will not mend itself, or a person has to act.
  - `warning`: it failed and is tried again, or the runner works with less.
  - `info`: a start, a stop, a change or a result.
  - `debug`: routine without a change, such as "nothing new on main" or a message that was sent.
- **Lifecycle:** `started VERSION for WORKSPACE: FACTS`, with the name of the workspace's folder,
  `stopping: SIGNAL`, `stopped`.
- **Repeats:** a failure that is tried again ends with `; next try in 5 s` or names what tries it. The first of
  a run is a warning and repeats are `debug` until the cause changes. The end of a run is
  `works again after 12 failures`, at `info`.
- **Identifiers:** a commit has 12 characters and a message ID is whole.
- **Files:** without the journal, the same line follows an ISO time with its offset and the level:
  `2026-12-28T02:00:00-05:00 warning demo: ...`.

```text
started 0.36.0 for example: projects demo
demo: started: next delivery 2026-12-28 03:00 EST, deployment cloudflare, failures go to demo, lead
demo: gate failed for 0f0852c1167c: step 1 (make typecheck) exited 1; log PATH (gate_failed)
```

A project's `started` line names the next delivery, or that only one-off deliveries run. It has no
version, since its runner is part of the workspace runner. A repeated `error` is also `debug`. Causes that
differ only in a time in milliseconds, an IP address or the name of a temporary file count as the same.

In the journal, the levels are the priorities `err`, `warning`, `info` and `debug`. What prevents a
start is an `error` there. Output without a level, such as a crash, is a `warning` there.
[Read the log](../guides/operations.md#read-the-log) has the commands. The output of gate commands is
never in the log, only in `gate-logs`.

### Systemd unit

`runner service` prints a systemd user unit, the template `delivery-kit@.service`. Its instance is the
absolute workspace escaped with `systemd-escape --path`, so one file serves every workspace of the user and each
instance runs the Delivery Kit in its own workspace's `node_modules`. See [Run under
systemd](../guides/getting-started.md#run-under-systemd).

`runner start` and `runner stop` use the instance when the user's service manager runs, which they tell
from `systemd/` in `$XDG_RUNTIME_DIR` or `/run/user/UID`, and knows the unit. An instance need not be
enabled for that; `systemctl --user mask` keeps one workspace on detached runners. A service manager that runs
but does not answer or cannot load the unit is a failure.

- systemd starts the runner again 30 seconds after it ends for any reason except a stop.
- A stop signals only the runner, which ends its gate. What is left after it ends is killed, as is
  everything after 180 seconds.
- A process of a gate that the kernel kills for lack of memory does not stop the runner.

### Launchd agent

On macOS, `runner service` prints the property list of a launchd agent for one workspace. Its
`Label` is `delivery-kit.NAME.DIGEST`, from the name of the workspace's folder and a digest of its absolute path.
Save it as `~/Library/LaunchAgents/LABEL.plist`. See [Run under
launchd](../guides/getting-started.md#run-under-launchd).

`runner start` and `runner stop` use the agent when that file exists, in the `gui/UID` domain of
`launchctl`: it needs a user who is logged in to the desktop.

- launchd starts the runner again 30 seconds after its last start, or at once if it ran longer.
- A stop unloads the agent, since launchd would start a runner again that only got a signal. `runner start`
  and the next login load it. To keep one workspace on detached runners, delete the file.
- A stop signals the runner, which ends its gate. launchd kills it after 180 seconds.

### Runner protocol

The commands and a running runner exchange files: `runner.json`, `runner.lock`, delivery control,
delivery requests and the CI recheck request ([State](state.md)). Their formats together have a number, the
runner protocol, apart from the package version. A runner keeps working when its workspace installs another
release, and needs no restart, while both use the same protocol. `status` then says which build runs.

With another protocol, the commands that write these files are refused with `runner-incompatible` and
`status` reports that problem, until `runner stop` and `runner start` replace the runner. `runner stop`
works across protocols.

| Protocol | Used by                                    |
| -------- | ------------------------------------------ |
| 1        | Every release that records none, and later |

## Runner record

At startup, the workspace runner and each project runner hold their own `runner.lock`. Each clears
its previous lock token, writes `runner.json`, then writes the new `token` into `runner.lock`.
This prevents a failed record write from identifying the previous PID as current.

| Field                                 | Content                                                                                        |
| ------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `schema`                              | `2`.                                                                                           |
| `pid`, `token`                        | The runner process and its instance token, `PID:UUID`.                                         |
| `started_at`                          | The start time in ISO seconds.                                                                 |
| `protocol`                            | The [runner protocol](#runner-protocol).                                                       |
| `version`, `source_commit`            | The loaded Delivery Kit version and its `SOURCE_COMMIT`, or null.                              |
| `cli_path`, `cli_sha256`, `tool_root` | The loaded `dist/cli.js`, its SHA-256 at startup, and its package directory.                   |
| `config`, `config_sha256`             | The project's `delivery-kit.json` and its SHA-256 as loaded, or null for the workspace runner. |
| `notify`                              | The workspace runner's `--notify` addresses, or null for a project runner.                     |
| `state_dir`                           | The directory that holds the record.                                                           |

`status` attests the record only while `runner.lock` is held with its `token`. The runner reads
no project pin: it runs only the package installed in the workspace.

## Recent delivery status

Each `projects[]` entry of the `status` response includes `delivery` for that project.

| Field                    | Recorded value                                                                                             |
| ------------------------ | ---------------------------------------------------------------------------------------------------------- |
| `pushSha`                | The last pushed commit.                                                                                    |
| `ci`                     | The watch state for `pushSha`: pending, running, success, failure, superseded, timeout or unauthenticated. |
| `deployment`             | The outcome for `pushSha`: pending, success, failure, superseded or skipped.                               |
| `deploymentPendingSince` | When the runner recorded the push of `pushSha`, in UTC, while `deployment` is pending; otherwise null.     |
| `lastDeployedSha`        | The latest successful deployment stamp, which may precede `pushSha`.                                       |

Each value is null when its evidence is unavailable. An unreadable push or CI record is also an
[idle blocker](commands.md#project-status). The text output states the time since
`deploymentPendingSince`, such as `deployment pending for 3 h`. CI and deployment for the
last push are independent. An older successful deployment can remain current
while CI or deployment for a newer push is pending or failed.

## Status provenance

`status` includes `provenance` in its `runner` report:

```json
{
  "installed": { "cliSha256": null, "sourceCommit": null, "version": null },
  "resident": { "cliSha256": null, "sourceCommit": null, "version": null },
  "residentStatus": "unknown"
}
```

- `installed` reads the package that runs the status command: its version, `SOURCE_COMMIT` and
  CLI digest. Missing, unreadable or invalid evidence is null.
- `resident` uses the startup capture in the workspace `runner.json`, including its `cli_sha256`.
  It is `attested` only with the workspace lock held under the current identity token and a valid
  startup digest. Otherwise its fields are null and `residentStatus` is `unknown`.
- Compare `resident.cliSha256` with `installed.cliSha256` to see whether the runner still runs
  the installed CLI. Version and source are metadata claims; hashing today's installed file
  cannot reconstruct the startup digest.

A provenance match does not establish readiness or authorize replacement. Inspect the existing
configuration, control, lock, idle and drain fields separately. Status performs no repair,
runner replacement or scheduling action.

## Deliveries

Delivery is trunk-based. The project maintainer merges each reviewed feature branch into the project's
local delivered branch ([Git settings](configuration.md#git-settings)), as a real merge or a
fast-forward, and never pushes. There is no queue, batch merge, cherry-pick, rewrite or revert. Each
scheduled or requested delivery, under `delivery.lock`:

1. Restarts timed-out or unauthenticated CI watches for the pending deployment and the last
   push, then retries any pending deployment whose CI has passed. A requested delivery first
   reads the local delivered branch, verifies its captured SHA and keeps that SHA.
2. For a scheduled delivery, reads the local delivered branch in the canonical checkout. An
   unreadable local branch reports `main_blocked`. Skips when HEAD is the last pushed SHA or has a
   `gate-failed/<sha>` record, without reading the remote, unless a push intent is left.
3. Reads the remote branch with `git ls-remote`, with a 25-second deadline that covers Git and its
   transport. A failed or timed-out read reports `fetch_blocked`. Settles a push intent, then skips
   when HEAD is the remote branch's head or meets a condition of step 2.
4. Stops with `push_blocked` when the remote branch's head is known locally and is not an
   ancestor of HEAD. Nothing is gated or pushed; the project maintainer merges the remote branch into
   the local one.
5. Gates HEAD on a detached scratch worktree, so merge commits are gated as they are, and
   records `gate_passed` for HEAD once the gate passes. A docs-only range skips this step.
6. Pushes the checked SHA to the remote branch by fast-forward, after durably recording it in
   `push-intent.json`. A deployable Cloudflare delivery also pushes its exact admission ref in the
   same atomic operation. A rejected push advances neither ref. The push runs in its own process
   group and is stopped after 10 minutes with `push_blocked`, or by a runner shutdown without a
   report.
7. Stages observation, then watches CI and any protected GitHub deployment for that exact SHA.
   An eligible docs-only push writes no admission ref.

The runner leaves the checked-out files and local branch untouched. Git updates worktree
metadata when adding or removing a gate worktree and can update the remote-tracking ref on push.

- **Push intent:** the runner removes `push-intent.json` once it records the push, its events,
  deployment staging and CI watch. An interruption, failed push or timeout can leave the file in
  place. After reading the remote branch in step 3, the next delivery handles the intent as follows:
  - An invalid or unreadable intent blocks the next push until repaired. The runner reports `delivery_error`.
  - The runner discards a valid intent only if its SHA is not the head of the remote delivered branch.
  - If the SHA matches, the runner records the push as if it had just completed. It updates
    `last-push.sha`, reports `push` (and `gate_skipped` for a docs-only range) and starts the CI
    watch if needed. For a skipped deployment it records the reason and reports `deploy_skipped`
    if CI has already passed. Hosted Cloudflare recovery uses the prepared deployment record and
    verifies the admission ref.
- **Fix forward:** a red gate (a gate command that exits nonzero, ends by a signal or times out)
  reports `gate_failed` naming the step and command, leaves the SHA unpushed and records
  `gate-failed/<sha>`, so no scheduled delivery gates that SHA while the record exists. When the
  commit is not the cause, `delivery ship` gates it again. After a CI failure, commit a fix or
  run `delivery recheck PROJECT` once the reruns for the last push pass.
  A failed deployment with passing CI retains its exact attempt identity
  for retry or supersession. A hosted refusal to deploy a commit whose CI failed sends no
  `deploy_failure`, since `ci_failure` reports it: while the CI watch runs, a failed protected job
  is not reported.
- **Forbidden tracked path:** when source admission refuses a tracked path by name (see
  [Gate](#gate)), no gate command runs. The delivery reports `gate_blocked` naming the path and
  records `gate-failed/<sha>`. Scheduled deliveries skip that SHA while the [record](state.md#retention) exists.
- **Docs-only range:** when every path changed from the remote branch's head to HEAD starts with
  `docs/` (both sides of a rename count) and no deployment is pending, the delivery runs no gate.
  It pushes the exact SHA as in step 6, records `last-deploy-skipped.sha` and
  `deploy/<sha>.skipped`, watches CI as usual and reports `deploy_skipped` once CI passes; that
  range is never deployed. The `gate_skipped` event and the `push` detail say the gate was
  skipped. An unknown range (no remote branch, or a remote commit missing locally), an empty diff
  or a pending deployment of an earlier push is delivered with the full gate, so the gated push
  supersedes the pending deployment. The prefix is fixed, not configured.
- **Gate infrastructure:** the delivery reports `gate_blocked` with the cause, writes no
  `gate-failed` record and retries the same SHA at the next delivery when:
  - source admission fails for a reason other than a forbidden tracked path
    ([Gate](#gate));
  - a gate command cannot start;
  - the worktree fingerprint changes during a passing gate; the report names up to five changed files;
  - the deployment intent cannot be recorded after a passing gate.
- **CI:** polls the GitHub Actions workflow runs of the exact pushed commit through the existing
  `gh` login. It waits for every `push` run of that commit on the delivered branch in the project's
  repository, except the hosted delivery workflow `.github/workflows/delivery-artifact.yml`, taking
  the newest run of each workflow and that run's latest attempt. The watch fails once a run, or any
  job of its attempt, completes with a conclusion other than `success` or `skipped`, and passes once
  every run has completed and passed. A queued or running run keeps it waiting. A commit with no
  push run passes at the first poll at least 120 seconds after the watch started, so a run that
  GitHub creates late is still awaited. Run and job listings are read page by page; a listing of
  more than 1000 entries, or one whose pages disagree with its total, fails that query.
  `ci/<sha>.json` records each run with the jobs of its attempt. A failure names the failed runs and
  jobs, and a timeout names the incomplete runs, or that none were found, plus the last query error
  when the final query failed. The watch polls at least once, even past its deadline. A watch that
  reaches `timeoutSeconds` reports the status as unknown (`ci_timeout`), and a refused GitHub
  authentication stops the watch with `ci_unauthenticated`. The next delivery restarts either watch,
  so a pending deployment still runs once CI passes.
- **Superseded CI:** a run that did not pass only through cancellation (every job that did not
  pass was cancelled, and the run concluded `cancelled` or failed through those jobs) is
  superseded when its workflow (same workflow ID and path) has a newer push run on the delivered
  branch for another commit that descends from the watched one, as when a later push cancels runs
  in a `cancel-in-progress` concurrency group. The watch reads the first page of that workflow's
  push runs on the branch and checks ancestry with `git merge-base --is-ancestor` in the project
  checkout, or with the GitHub comparison when the checkout lacks a commit. When every run that
  did not pass is superseded, the watch ends with `ci/<sha>.status` `superseded` and
  `ci_superseded`, and the pending deployment of that commit moves to `deploy/<sha>.superseded`
  without a deploy event, since `ci_superseded` is the final result. A cancelled run without such
  a newer run, one whose newer run is on an unrelated commit, another branch or another workflow,
  a failed lookup, or any other failed run beside it, fails the watch with `ci_failure`; the
  detail names why the cancellation is not superseded. Delivery Kit never reruns a run.
- **CI recheck:** [`delivery recheck PROJECT`](commands.md#command-semantics) records a request that the
  project runner performs at its next observer minute. The runner re-reads, once, the push runs of
  the last push whose `ci/<sha>.status` is `failure`, with the watch's rules: the newest run of
  each workflow and its latest attempt, the delivered branch, the hosted delivery workflow left
  out and the same listing limits. When every run has completed and passed, it rewrites
  `ci/<sha>.json`, sets `ci/<sha>.status` to `success` and reports `ci_success`, and the pending
  hosted deployment of that commit completes at the next observation. A failed or incomplete
  run, no push run, a failed query, a commit that is no longer the last push, a result other than
  `failure` or a running watch of the commit changes nothing; the request records why. A recheck
  does not check supersession.
- **Deployment:** a deployable Cloudflare delivery records the deployment intent before pushing
  and atomically advances the remote delivered branch and the lightweight
  `refs/tags/delivery-kit-admitted/<sha>` ref. Recovery verifies both refs before promoting an
  interrupted push. GitHub Actions builds and uploads the admitted artifact. The minute observer
  reports confirmed admission, build or deployment failures for the exact repository, delivered
  branch SHA, run, attempt and job. It keeps watching the pending receipt. A successful GitHub
  retry can complete the receipt on the next observation once local CI records success, as a CI
  recheck does after passing reruns. Success needs the protected job's
  `Deploy the validated Build Output` step to have succeeded. A hosted run that ended without
  deploying because a later push superseded the commit (the protected job skipped that step, or
  the build succeeded and the protected job was skipped) moves the receipt to
  `deploy/<sha>.superseded` and reports `deploy_superseded`. Missing or ambiguous observations
  stay pending. The runner never uploads locally.
- **`delivery ship`:** a user-authorized one-off delivery of the delivered branch's current local
  HEAD with the same rules and receipts as a scheduled one. The command refuses a HEAD that is the
  last pushed SHA or is on the remote-tracking branch (`head-pushed`), unless a push intent remains
  for the runner to resolve. A new request removes the HEAD's `gate-failed` record so its gate runs
  again. At delivery, the runner compares the captured SHA with the local ref and uses that exact
  SHA for gate and push. A changed ref rejects the request with `request_rejected`. An
  unavailable ref reports `main_blocked`. Only a request for the current HEAD is delivered, so
  pending requests start in no set order. Each attempt's capture, failure and rejection events use the key
  `request-SHA-TIME`, with its start in epoch seconds, so a retry reports its own outcome. The
  `delivery ship` command, runner and status validate the captured SHA of a receipt against its file
  name. An invalid receipt is preserved, holds back no other request and blocks an idle status. See
  [state](state.md#delivery-request-receipts) for the receipt format.

## Gate

The gate runs the project's own `gate` commands on the host. Delivery Kit adds no container, image
or sandbox; the commands provide any isolation the project needs, for example Make targets that build
and run the project's own container.

- The delivery adds a detached worktree of the exact commit at `<bus>/gate-<sha>`.
- Source admission runs first. The worktree must hold the commit's complete tracked tree at
  HEAD and nothing else: an untracked or ignored entry, an entry whose type differs from the
  tracked one or a different HEAD blocks the gate, and a forbidden tracked path refuses it. A
  forbidden path has a component naming Git metadata (`.git`, `.gitconfig`,
  `.git-credentials`), a credential directory (`.ssh`, `.private`, `.aws`, `.gnupg`), `.npmrc`,
  `.netrc`, agent configuration (`.claude`, `.codex`) or instructions, or a secret file: `.env`
  and `.env.*` except `.env.example`; `credentials` or `secrets` with no extension or a data
  extension such as `.json`; `id_rsa`, `id_ed25519` or `id_ecdsa` keys; and `.pem`, `.key`,
  `.p12`, `.pfx`, `.jks`, `.keystore`, `.crt` or `.cer` files. Source files such as
  `secret-room.ts` or `secrets.ts` are allowed. The gate admits `.gitmodules` and the
  `.claude/skills` and `.codex/skills` trees at the checkout root.
  Other `.claude` and `.codex` content stays refused, as do agent instruction files (`AGENTS.md`,
  `CLAUDE.md`, `CLAUDE.local.md`, `GEMINI.md`, in this case only, so `docs/roles/claude.md` is allowed) and secret names inside those trees. Tracked
  symbolic links and gitlinks are admitted as they are; a gitlink's directory is not inspected.
  No command runs before admission passes. `check` warns of a forbidden path on the local delivered branch.
- Each command then runs in list order with `sh -c` in that worktree, in its own process group,
  with the runner's environment. Delivery Kit sets no variables of its own; a command reads the
  commit from the worktree (`git rev-parse HEAD`).
- Step `N` writes its standard output and error to `N.log` in the attempt's `gate-logs`
  directory ([State](state.md)).
- The first command that exits nonzero, ends by a signal or runs past four hours fails the gate.
  A command that times out or is stopped by the runner's shutdown gets `SIGTERM` to its process
  group, then `SIGKILL` 30 s later if any process in it remains, within the 150 s that `runner stop`
  waits. The same happens when the runner is gone without a shutdown, as after `SIGKILL`: a guard in the
  command's process group sees it end. The report names the 1-based step and the command, cut to 120 characters, such as
  `step 2 (make test) exited 2`. No later command runs.
- Delivery Kit does not check how busy the machine is. A command that refuses to start for that
  reason fails the gate like any other: make it wait, or retry with `delivery ship`.
- A passing gate compares Git status and the contents of the files it reports with the
  pre-gate fingerprint. A change discards the result.

The runner removes the worktree once the delivery no longer needs it. Build outputs stay in it;
GitHub Actions builds the deployment artifact.

## Test overrides

One environment variable is a test-only override for the contract harness, never configuration.
`runner run` honours it. An invalid value stops the command.

- `DELIVERY_KIT_TEST_CLOCK` names a JSON file `{epoch, realStartMs, speed, maxRealSleep?}`.
  Virtual time is `epoch` plus the sum of a `clock-offsets` file beside it (one number per line)
  plus the elapsed wall time times `speed`; both files are re-read on every reading. A runner sleep
  lasts until virtual time has advanced by its full interval. With `maxRealSleep` (seconds), each
  real wait is at most that long and the clock is re-read after it, so a stepped clock ends the
  sleep promptly.
