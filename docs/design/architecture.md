# Architecture

Delivery Kit delivers the projects of a workspace from their local delivered branches. Coordination Kit
defines the
[workspace, projects and roles](https://github.com/andornaut/coordination-kit/blob/main/docs/README.md);
Delivery Kit adds scheduled, gated delivery for each project whose checkout holds a `delivery-kit.json`.

## Concepts

| Concept          | Meaning                                                                                                                                                                       |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Delivery project | A Coordination Kit project whose checkout, as `session list` reports it, holds [`delivery-kit.json`](../reference/configuration.md).                                          |
| Workspace runner | The one resident process per workspace. It holds the workspace lock and hosts one project runner per delivery project ([Runner](../reference/runner.md)).                     |
| Project runner   | One project's delivery loop, per-minute observer, CI watches and outbox, with its own bus, locks and `cron` schedule.                                                         |
| Bus              | A project's state directory, `<workspace>/.delivery-kit/projects/<id>/bus/` ([State](../reference/state.md)).                                                                 |
| Delivery         | One scheduled or requested attempt to gate, push and observe the delivered branch's local HEAD ([Deliveries](../reference/runner.md#deliveries)).                             |
| Gate             | The project's own commands, run on the host in a detached worktree of the exact commit after source admission ([Gate](../reference/runner.md#gate)).                          |
| Delivery control | The desired `enabled` or `paused` state of a project and the runner's observed state ([State](../reference/state.md#desired-and-observed-delivery-control)).                  |
| Delivery event   | A typed record of one step or outcome, logged; final results and failures are also Coordination Kit messages ([Delivery messages](../reference/runner.md#delivery-messages)). |

## Delivery flow

1. The project maintainer merges reviewed work into the project's local delivered branch and never
   pushes.
2. At a scheduled minute, or for a `delivery ship` request, the project runner gates the exact local HEAD.
3. A passing commit is pushed by fast-forward. A commit whose gate fails is recorded, and
   no schedule gates it again while the [record](../reference/state.md#retention) exists; the next
   commit fixes forward, or `delivery ship` retries the same one.
4. For the pushed commit, the runner watches the newest run of each push workflow on the delivered
   branch, excluding the hosted delivery workflow. For Cloudflare projects, it separately observes
   the [protected GitHub deployment](../reference/cloudflare-delivery.md), which builds
   and deploys the admitted commit in GitHub Actions.
5. The final result goes through the project's outbox to its default role, and a failure also to any
   `--notify` recipients.

## Coordination Kit boundary

Delivery Kit never imports Coordination Kit. It runs the workspace's installed Coordination Kit CLI as
a child process:

| Call                 | Use                                                              |
| -------------------- | ---------------------------------------------------------------- |
| `session list`       | Find the workspace, its projects and their checkouts.            |
| `completion suggest` | Complete projects and addresses at a Tab.                        |
| `msg send`           | Send final results and failures as messages from `delivery-kit`. |

Coordination Kit owns the [registry](https://github.com/andornaut/coordination-kit/blob/main/docs/design/registry.md),
[messages and wakes](https://github.com/andornaut/coordination-kit/blob/main/docs/design/messages.md)
and the [work protocol](https://github.com/andornaut/coordination-kit/blob/main/docs/design/work-protocol.md).
Trusted local access to the project checkout and the workspace, not the registry, authorizes Delivery Kit
operations.

## Design areas

The [design index](README.md) lists each area with its rules and rationale.
