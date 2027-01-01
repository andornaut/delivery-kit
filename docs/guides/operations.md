# Operations

Use the runner's account so you have access to its state, repositories and GitHub authentication.
Run the examples in the workspace or a project checkout with
[`delivery-kit` on `PATH`](getting-started.md#install-on-path). In the workspace you can also use
`node node_modules/@andornaut/delivery-kit/dist/cli.js` in place of `delivery-kit`.

## Read the state

Run `delivery-kit status` for the workspace or `delivery-kit status PROJECT` for one project.
This reads local records without changing them.

1. Check the `runner:` line. Look for a stopped runner, a stale identity or a different build
   from the one installed.
2. Find the project. Check for a pause, a changed configuration or a blocker. Look for the next
   delivery time or the reason the runner will skip the local HEAD.
3. Read `last push` for CI, deployment and how long a deployment has been pending.
   To investigate an earlier commit, [look it up by SHA](#see-whether-a-commit-has-shipped).

If the command exits 1, it couldn't read part of the report. Check the diagnostics for problems
such as an invalid control record or an unreadable outbox. [Parked messages](#retry-a-parked-message)
need attention even when the command succeeds.

Use `--format json` for scripts. Outside a workspace, with no project or workspace selected,
`status` lists all workspaces with delivery projects under `workspaces`.
Each [workspace report](../reference/commands.md#status) includes these fields.

| Field                                                 | Shows                                                                                                                     |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `workspace`                                           | The folder of the workspace                                                                                               |
| `runner.running`, `runner.identityStatus`             | Whether the workspace lock is held, and whether its holder is identified                                                  |
| `runner.pid`, `runner.version`                        | The process and version of the identified runner                                                                          |
| `runner.service`                                      | The systemd unit or launchd agent that runs the workspace runner, or null for a detached one                              |
| `runner.protocol`, `runner.problems`                  | Whether the running runner and the installed release [work together](../reference/runner.md#runner-protocol)              |
| `projects[].control`                                  | Desired and observed delivery control ([State](../reference/state.md#desired-and-observed-delivery-control))              |
| `projects[].delivery`                                 | CI and deployment for the last push ([Recent delivery status](../reference/runner.md#recent-delivery-status))             |
| `projects[].nextDelivery`                             | The next scheduled delivery, or null when none is due                                                                     |
| `projects[].headSkipped`                              | Why the local HEAD will not be delivered: `gate-failed` or `pushed`                                                       |
| `projects[].idle`, `projects[].idleBlockers`          | Whether `runner stop` can proceed, and what holds it ([Project status](../reference/commands.md#project-status))          |
| `projects[].interruptedPush`                          | A push that ended before its result was recorded. The next delivery finishes it; without a schedule, run `delivery ship`. |
| `projects[].pausedRequests`                           | Requests waiting for delivery to resume. They do not prevent an idle stop.                                                |
| `projects[].problems`                                 | Configuration [problems](../reference/commands.md#problems)                                                               |
| `projects[].configStatus`                             | Whether the loaded `delivery-kit.json` still matches the file                                                             |
| `projects[].outboxPending`, `projects[].outboxParked` | Delivery messages waiting to be sent, and messages Coordination Kit refused                                               |

## Read the log

A runner under a [systemd unit](../reference/runner.md#systemd-unit) logs to the systemd journal. In the
workspace's folder:

```sh
unit="$(systemd-escape --path --template=delivery-kit@.service "$PWD")"
journalctl --user -u "$unit" -f                             # follow
journalctl --user -u "$unit" --since today --grep '^demo: ' # one project
journalctl --user -u "$unit" -p info                        # without the routine
journalctl --user -u "$unit" -p warning                     # warnings and errors
```

journald limits the size of the journal by its own settings and removes the oldest entries. A runner that is
detached or under a [launchd agent](../reference/runner.md#launchd-agent) logs to files that are never
trimmed:

- `runner.log` in `<workspace>/.delivery-kit/` and in each project's bus. Each line has a time and a
  [level](../reference/runner.md#log), so `grep -v ' debug '` leaves out the routine.
- `runner.out` in `<workspace>/.delivery-kit/`, which shows why a runner did not start.

With either log, the output of a failed gate is in the `gate-logs` file that the log names
([State](../reference/state.md)).

## See whether a commit has shipped

```sh
delivery-kit delivery show PROJECT [REV]
```

Omit `REV` for the local tip of the delivered branch. To follow a specific commit, use its SHA
on that branch. Any session can [read the result](use-cases.md#see-whether-the-latest-commit-has-shipped).
A push can contain several commits, so its SHA may differ from the one you asked about.

## Work in the checkout during a delivery

You can commit and merge even during a delivery. The runner checks the
[captured commit](../reference/runner.md#deliveries) in a separate worktree and leaves your
checkout and local branch alone. Later commits wait for another delivery.
Merge only finished work into the delivered branch.

## Pause and resume

```sh
delivery-kit delivery pause PROJECT --reason 'Hold for the release review'
delivery-kit delivery resume PROJECT
```

Pause prevents new scheduled and requested deliveries. Work already underway finishes.
Resume lets the runner start deliveries again, including pending requests.

To start paused, run `delivery pause` before the first start or set `"enabled": false` in
`delivery-kit.json`. Once a control record exists, it takes precedence over `enabled` across restarts.

## Request a one-off delivery

```sh
delivery-kit delivery ship PROJECT
```

`delivery ship` requests the local HEAD of the delivered branch. The runner applies the same gate,
push and CI rules as for a scheduled delivery. Run the command again to join a request in progress
or retry one that ended without shipping the commit, including a failed gate
([Delivery request receipts](../reference/state.md#delivery-request-receipts)). If the branch moves
before delivery starts, the runner rejects the request and notifies the project. Request the new HEAD.

The command refuses an already pushed HEAD (`head-pushed`) unless a [push intent](../reference/runner.md#deliveries)
remains. For a project without a schedule, run `delivery ship PROJECT` to resolve an interrupted push.
If the runner reports an invalid or unreadable `push-intent.json`, first make sure that the file is readable. If its
content is invalid, check whether the last push reached the remote branch, then delete the file. The runner does not
report or watch the CI of a push whose record was deleted.

## Replace the runner

Replace the workspace runner in a quiet window to apply a changed `delivery-kit.json`, to add or
remove a project, or to change the installed release. The runner loads projects and configuration at
startup, so installing a new build leaves the current runner on its loaded build. If `status` reports
[`runner-incompatible`](../reference/runner.md#runner-protocol), `delivery ship`, `delivery pause`,
`delivery resume` and `delivery recheck` refuse to write until you replace the runner. `runner stop`
still works.

Each project's bus and control state stay in place. The steps are the same with a
[systemd unit](../reference/runner.md#systemd-unit) or a [launchd agent](../reference/runner.md#launchd-agent).

Before stopping, note any addresses after `notify` on the `runner:` line of `delivery-kit status`.
The next `runner start` replaces the list, even if you omit `--notify`.

1. `delivery-kit runner stop` waits until every project is idle (`--timeout 15m` by default), then
   stops the workspace runner. When it fails, stderr gives the cause, such as the blockers of a
   runner that did not become idle.
2. While the runner is stopped, commit any project configuration and workflow changes.
   To change the release, change the workspace's pin and lockfile and run `npm ci`, or repeat the
   [install without npm](getting-started.md#install-without-npm) with the new version. Change
   Coordination Kit in the same step when the release requires another [Coordination Kit
   release](getting-started.md#prerequisites), and apply any configuration changes its release
   notes list. If `status` says the installed service file differs, rewrite the
   [systemd unit](getting-started.md#run-under-systemd) or
   [launchd agent](getting-started.md#run-under-launchd). Stop before the guide's `runner start` line.
3. Run `delivery-kit check`, then `delivery-kit runner start` with `--notify ADDRESS` for each address you noted.
4. Verify with `status` that the runner and each project are `running`, with no exception line
   ([Read the state](#read-the-state)). Observe the next scheduled delivery where configured.

## Move the workspace

1. `delivery-kit runner stop`. Note the addresses after `notify` on the `runner:` line of `status` first.
2. `coordination-kit workspace move PATH` moves the workspace and has Delivery Kit [move its
   state](../reference/commands.md#move-the-state-of-a-workspace).
3. If it warns of a service for the old folder, run the commands that it names.
4. In `PATH`, `delivery-kit runner start` with the same `--notify` addresses, then `delivery-kit status`.

## Remove a project

The runner delivers no further commit of a project once its `delivery-kit.json` is deleted or the workspace no longer
lists it, as after a move to another workspace. Until the runner is replaced, it still watches the last push.

1. `delivery-kit delivery pause PROJECT --reason 'Leaving Delivery Kit'`, while the file still exists:
   the delivery commands refuse a project without it.
2. `delivery-kit runner stop`, which waits until every project is idle.
3. Delete `delivery-kit.json` from the project's checkout and commit.
4. `delivery-kit runner start` with the same `--notify` addresses, if other delivery projects remain.
   `status` no longer lists the project.

The project's state stays in `<workspace>/.delivery-kit/projects/PROJECT/`. Its paused control applies again
if the project returns, until `delivery resume PROJECT`. The workspace's owner can delete that directory once
the project is gone for good.

## Remove Delivery Kit

1. `delivery-kit runner stop`. With a [systemd unit](../reference/runner.md#systemd-unit), also run
   `systemctl --user disable` for the workspace's instance. With a
   [launchd agent](../reference/runner.md#launchd-agent), delete its file from `~/Library/LaunchAgents/`.
   After the last workspace of the user, delete `~/.config/systemd/user/delivery-kit@.service` and run
   `systemctl --user daemon-reload`.
2. Delete `delivery-kit.json` from each project's checkout, with any call of the
   [protected delivery workflow](../reference/cloudflare-delivery.md), and commit.
3. Delete `launch.delivery` from `coordination-kit.json`, if it is there.
4. Remove the package and its pin from the workspace, such as with `npm uninstall @andornaut/delivery-kit`,
   and any line about Delivery Kit from the agents' instructions.
5. Delete `<workspace>/.delivery-kit/`. This removes every record Delivery Kit keeps
   ([State](../reference/state.md)): delivery control with its pauses, request receipts, the push,
   CI, deployment and gate failure records that `delivery show` reads, a pending deployment,
   unsent and parked messages, and the logs.

## Respond to a blocked delivery

First check whether the push reached GitHub. If the commit caused the failure, merge a fix.

- **Before the push**, use `delivery ship PROJECT` to retry a failed gate on the same HEAD.
- **After the push**, rerun failed CI jobs on GitHub. Once they pass, use `delivery recheck PROJECT`
  to update the result for the last push.

The first line of each message is the project ID and one of the texts below, with the
short commit SHA for `COMMIT`; the next line has the details. A [repeated
failure](../reference/runner.md#repeated-failures) wakes nobody: [read the log](#read-the-log) to see
whether it goes on.

| Message                                                            | Meaning                                                                                                   | Action                                                                                                |
| ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| the gate failed; nothing was pushed.                               | Scheduled deliveries skip the SHA while its [gate failure record](../reference/state.md#retention) exists | Commit a fix to the delivered branch, or run `delivery ship PROJECT` when the commit is not the cause |
| the gate could not run or finish; nothing was pushed.              | The gate could not run, source admission refused a tracked path, or no deployment could be prepared       | Fix the named cause; a refused path needs a new commit                                                |
| the push did not succeed.                                          | The remote branch's head is not an ancestor of the local HEAD, or the push failed or timed out            | Merge the remote branch into the local delivered branch, or repair push access                        |
| the delivery stopped: the local branch could not be read.          | The local delivered branch is missing or Git failed                                                       | Repair the checkout; the next delivery retries                                                        |
| the delivery stopped: the remote branch could not be read.         | The remote is unreachable or refused access                                                               | Repair remote access if it persists; the next delivery retries                                        |
| the delivery stopped on an unexpected error.                       | An error that Delivery Kit does not expect, named in the message                                          | Fix the named cause if it recurs; the next delivery retries                                           |
| the request for COMMIT was dropped because the branch moved.       | A commit was merged after `delivery ship` captured its HEAD                                               | Run `delivery ship PROJECT` again for the new commit                                                  |
| CI failed for COMMIT.                                              | A push run or job failed                                                                                  | Commit a fix, or once GitHub reruns pass, run `delivery recheck PROJECT`                              |
| the CI result of COMMIT is unknown: the watch timed out.           | The runs did not finish within `ci.timeoutSeconds`                                                        | None; the next delivery restarts the watch                                                            |
| the CI result of COMMIT is unknown: GitHub refused authentication. | `gh` is not logged in for the runner                                                                      | Repair authentication; the next delivery restarts the watch                                           |
| the deployment of COMMIT failed.                                   | The hosted deployment failed, or could not be staged                                                      | Rerun it in GitHub Actions, or deliver a new commit                                                   |

After a timeout or authentication failure, a project without a schedule resumes the watch on the
next delivery request for a new HEAD. Restarting the runner alone does not resume it.

See [Deliveries](../reference/runner.md#deliveries) for the full rules, and
[Events](../reference/runner.md#events) for the event type behind each message.

## Retry a parked message

The runner parks a message that Coordination Kit refuses permanently, such as one to an
unregistered recipient, and never retries it
([Delivery messages](../reference/runner.md#delivery-messages)).
After fixing the cause, in the project's bus (`<workspace>/.delivery-kit/projects/PROJECT/bus/`):

1. Move `outbox/parked/KEY.txt` or `KEY.fyi` back to `outbox/`.
2. Remove `outbox/parked/KEY.cause`.

The runner sends it at its next start or when the send loop next wakes.
