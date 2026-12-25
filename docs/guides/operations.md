# Operations

Run these commands from the Coordination Kit root, with the account that has access to the
repositories, the bus and the existing Git and GitHub authentication.
[Commands](../reference/commands.md) defines their syntax, output and exit codes. The examples
write `delivery-kit` for `node node_modules/@andornaut/delivery-kit/dist/cli.js`.

## Read the state

`delivery-kit status [APP...]` prints the root runner and each app's report without changing
anything: for each app its state, last pushed commit, CI, deployment and how long it has
been pending, next delivery, blockers and problems. A line is added only for an exception: a
runner identity that is not current, one lock of a pair held without the other, a runner that runs
another build than the installed one, a changed configuration, an invalid control record, an
unreadable outbox or parked messages. It exits 1 when a source of the report could not be read.
`--format json` prints the full report as one JSON line, with these fields:

| Field                                                     | Shows                                                                                                         |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `runner.identityStatus`, `runnerLockHeld`, `loopLockHeld` | Whether exactly one current root runner holds the root locks                                                  |
| `apps[].control`                                          | Desired and observed delivery control ([State](../reference/state.md#desired-and-observed-delivery-control))  |
| `apps[].delivery`                                         | CI and deployment for the last push ([Recent delivery status](../reference/runner.md#recent-delivery-status)) |
| `apps[].nextDelivery`                                     | The next scheduled delivery, or null when none is due                                                         |
| `apps[].idle`, `idleBlockers`                             | Whether `runner stop` can proceed, and what holds it ([App status](../reference/commands.md#app-status))      |
| `apps[].problems`                                         | Configuration [problems](../reference/commands.md#problems)                                                   |
| `apps[].configStatus`                                     | Whether the loaded `delivery-kit.json` still matches the file                                                 |
| `apps[].outboxPending`, `outboxParked`                    | Delivery messages waiting to be sent, and messages Coordination Kit refused                                   |

## See whether a commit has shipped

```sh
delivery-kit delivery show APP --commit REV
```

Prints whether the commit is unmerged, merged, pushed or deployed, with the CI and deployment of the
push that shipped it ([Command semantics](../reference/commands.md#command-semantics)). Any crew can
run it.

## Work in the checkout during a delivery

Crews can commit and merge at any time, also at an app's scheduled minute. The runner never changes
the checked-out files or the local branch: it takes the delivered branch's HEAD and gates that exact
commit in a separate worktree ([Deliveries](../reference/runner.md#deliveries)). A later commit goes
with the next delivery. Everything on the local delivered branch can ship, so merge only finished
work there.

## Pause and resume

```sh
delivery-kit delivery pause APP --reason 'Hold for the release review'
delivery-kit delivery resume APP
```

`delivery pause` stops admission of new scheduled and requested deliveries; an admitted gate, CI watch or
deployment finishes. `delivery resume` admits deliveries again. Set `enabled: false` in
`delivery-kit.json` to initialize missing control paused, or run `delivery pause` before the first
runner start. Explicit control changes survive restarts.

## Request a one-off delivery

```sh
delivery-kit delivery ship APP --key release-2026-12-18
```

The runner delivers the delivered branch's current local HEAD with the same gate, push and CI
rules as a scheduled delivery. A HEAD that is already pushed or failed its gate is refused.
Reusing a key returns the existing receipt
([Delivery request receipts](../reference/state.md#delivery-request-receipts)).

## Replace the runner

Replace the root runner in a quiet window to apply a changed `delivery-kit.json`, to add or
remove an app, or to change the installed release. The runner reads `crew list` and each app's
configuration once, at startup. Each app's bus and control state stay in place.

1. `delivery-kit runner stop` waits until every app is idle (`--timeout 15m` by default), then
   stops the root runner. When it fails, stderr gives the cause, such as the blockers of a
   runner that did not become idle.
2. To change the release, change the root's pin and lockfile and run `npm ci`, or repeat the
   [install without npm](getting-started.md#install-without-npm) with the new version. Change
   Coordination Kit in the same step when the release requires another [Coordination Kit
   release](getting-started.md#prerequisites), and apply any configuration changes its release
   notes list.
3. `delivery-kit check`, then `delivery-kit runner start` with the same `--notify` addresses.
4. Verify with `status` that the runner and each app are `running`, with no exception line
   ([Read the state](#read-the-state)). Observe the next scheduled delivery where configured.

## Remove an app

The runner keeps delivering an app with the configuration it loaded until it is replaced, even after
the app's `delivery-kit.json` is deleted.

1. `delivery-kit delivery pause APP --reason 'Leaving Delivery Kit'`, while the file still exists:
   the delivery commands refuse an app without it.
2. `delivery-kit runner stop`, which waits until every app is idle.
3. Delete `delivery-kit.json` from the app's checkout and commit.
4. `delivery-kit runner start` with the same `--notify` addresses, if other delivery apps remain.
   `status` no longer lists the app.

The app's state stays in `<root>/.delivery-kit/apps/APP/`. Its paused control applies again if the app
returns, until `delivery resume APP`. The root's owner can delete that directory once the app is gone
for good.

## Remove Delivery Kit

1. `delivery-kit runner stop`.
2. Delete `delivery-kit.json` from each app's checkout, with any call of the
   [protected delivery workflow](../reference/cloudflare-delivery.md), and commit.
3. In a workspace with Workspace Kit, delete `delivery` from `workspace-kit.json`.
4. Remove the package and its pin from the root, such as with `npm uninstall @andornaut/delivery-kit`,
   and any line about Delivery Kit from the agents' instructions.
5. Delete `<root>/.delivery-kit/`. This removes every record Delivery Kit keeps
   ([State](../reference/state.md)): delivery control with its pauses, request receipts, the push,
   CI, deployment and gate failure records that `delivery show` reads, a pending deployment,
   unsent and parked messages, and the logs.

## Respond to a blocked delivery

Delivery fixes forward: a commit whose gate or CI fails is not delivered again, so the next
commit carries the fix.
[Delivery messages](../reference/runner.md#delivery-messages) lists every event. A
[repeated `blocked-*` failure](../reference/runner.md#repeated-failures) wakes nobody: read
`runner.log` to see whether it goes on.

| Event                           | Meaning                                                            | Action                                                                |
| ------------------------------- | ------------------------------------------------------------------ | --------------------------------------------------------------------- |
| `blocked-full-gate`             | A gate command failed; the SHA is not gated again for 30 days      | Commit a fix to the delivered branch                                  |
| `blocked-gate`                  | The gate could not run, or source admission refused a tracked path | Fix the named cause; a refused path needs a new commit                |
| `blocked-push`                  | The remote branch's head is not an ancestor of the local HEAD      | Merge the remote branch into the local delivered branch               |
| `blocked-main`, `blocked-fetch` | The local branch or the remote branch could not be read            | Repair the checkout or remote access; the next delivery retries       |
| `blocked-load`                  | The load stayed at or above `loadLimit` for 15 minutes             | None; the next delivery tries again                                   |
| `ci_failure`                    | A push run or job failed                                           | Commit a fix, or once GitHub reruns pass, run `delivery recheck APP`  |
| `ci_timeout`, `ci_auth_failed`  | The CI result is unknown, or GitHub refused authentication         | Repair authentication if needed; the next delivery restarts the watch |
| `deploy_failure`                | The hosted deployment failed                                       | Rerun it in GitHub Actions, or deliver a new commit                   |

See [Deliveries](../reference/runner.md#deliveries) for the full rules.

## Retry a parked message

The runner parks a message that Coordination Kit refuses permanently, such as one to an
unregistered recipient, and never retries it
([Delivery messages](../reference/runner.md#delivery-messages)).
After fixing the cause, in the app's bus (`<root>/.delivery-kit/apps/APP/bus/`):

1. Move `outbox/parked/KEY.txt` or `KEY.fyi` back to `outbox/`.
2. Remove `outbox/parked/KEY.cause`.

The runner sends it at its next start or when the send loop next wakes.
