# Architecture

Delivery Kit delivers the apps of a Coordination Kit root from their local delivered branches.
Coordination Kit defines the [root, apps and roles](https://github.com/andornaut/coordination-kit/blob/main/docs/README.md);
Delivery Kit adds scheduled, gated delivery for each app whose checkout holds a
`delivery-kit.json`.

## Concepts

| Concept          | Meaning                                                                                                                                                                       |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Delivery app     | A Coordination Kit app whose checkout, as `session list` reports it, holds [`delivery-kit.json`](../reference/configuration.md).                                              |
| Root runner      | The one resident process per root. It holds the root lock and hosts one app runner per delivery app ([Runner](../reference/runner.md)).                                       |
| App runner       | One app's delivery loop, per-minute observer, CI watches and outbox, with its own bus, locks and `cron` schedule.                                                             |
| Bus              | An app's state directory, `<root>/.delivery-kit/apps/<id>/bus/` ([State](../reference/state.md)).                                                                             |
| Delivery         | One scheduled or requested attempt to gate, push and observe the delivered branch's local HEAD ([Deliveries](../reference/runner.md#deliveries)).                             |
| Gate             | The app's own commands, run on the host in a detached worktree of the exact commit after source admission ([Gate](../reference/runner.md#gate)).                              |
| Delivery control | The desired `enabled` or `paused` state of an app and the runner's observed state ([State](../reference/state.md#desired-and-observed-delivery-control)).                     |
| Delivery event   | A typed record of one step or outcome, logged; final results and failures are also Coordination Kit messages ([Delivery messages](../reference/runner.md#delivery-messages)). |

## Delivery flow

1. The app maintainer merges reviewed work into the app's local delivered branch and never
   pushes.
2. At a scheduled minute, or for a `delivery ship` request, the app runner gates the exact local HEAD.
3. A passing commit is pushed by fast-forward. A commit whose gate fails is recorded and not gated
   again while the [record](../reference/state.md#retention) exists; the next commit fixes forward.
4. The runner watches every push workflow run of the pushed commit and, for Cloudflare apps,
   observes the [protected GitHub deployment](../reference/cloudflare-delivery.md), which builds
   and deploys the admitted commit in GitHub Actions.
5. The final result goes through the app's outbox to its default role, and a failure also to any
   `--notify` recipients.

## Coordination Kit boundary

Delivery Kit never imports Coordination Kit. It runs the root's installed Coordination Kit CLI as
a child process:

| Call           | Use                                                              |
| -------------- | ---------------------------------------------------------------- |
| `session list` | Resolve the root, each app ID and its checkout.                  |
| `msg send`     | Send final results and failures as messages from `delivery-kit`. |

Coordination Kit owns the [registry](https://github.com/andornaut/coordination-kit/blob/main/docs/design/registry.md),
[messages and wakes](https://github.com/andornaut/coordination-kit/blob/main/docs/design/messages.md)
and the [work protocol](https://github.com/andornaut/coordination-kit/blob/main/docs/design/work-protocol.md).
Trusted local access to the app checkout and the root, not the registry, authorizes Delivery Kit
operations.

## Design areas

The [design index](README.md) lists each area with its rules and rationale.
