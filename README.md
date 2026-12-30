# Delivery Kit

[![CI](https://github.com/andornaut/delivery-kit/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/andornaut/delivery-kit/actions/workflows/ci.yml)
[![Latest release](https://img.shields.io/github/v/release/andornaut/delivery-kit)](https://github.com/andornaut/delivery-kit/releases/latest)
[![MIT licence](https://img.shields.io/github/license/andornaut/delivery-kit)](LICENSE)

Delivery Kit runs scheduled and one-off Git deliveries in a Coordination Kit workspace. In this
[trunk-based workflow](docs/design/architecture.md#delivery-flow), maintainers merge locally and
leave pushes to the runner.

An agent normally operates Delivery Kit directly. The optional Bash examples in
[Use cases](docs/guides/use-cases.md) include both read-only checks and intentional delivery
actions. Scheduled deliveries do not require these manual steps.

## When to use Delivery Kit

- You want to run your project's checks on the exact commit before pushing it.
- You need to track hosted CI for a push and see whether a commit was deployed.
- You need to pause delivery during review or request a one-off delivery between scheduled runs.

## How scheduled deliveries batch commits

In the “delivery bus” metaphor, a scheduled delivery is a regular departure for one project's
delivered branch. Each project has its own optional schedule. There is no workspace-wide batch or
queue of work items.

For a [scheduled delivery](docs/reference/runner.md#deliveries), the runner captures the branch's
local HEAD and pushes it by fast-forward. One push can include all commits up to that HEAD that
are not yet on the remote branch. The runner does not replay missed slots.

A commit merged after capture normally waits for a later scheduled delivery. A one-off delivery
can include it sooner. A one-off request captures the exact local HEAD when made. The runner
rejects the request if the delivered branch moves before delivery starts.

Less frequent scheduled deliveries can group commits into fewer, larger pushes. This can reduce
GitHub API quota use, but savings are not guaranteed. The runner watches CI for every push.
Both CI polling and deployment observation use the GitHub API.

## Choose the kits

Use [Coordination Kit](https://github.com/andornaut/coordination-kit#readme) to assign a change to one
agent and ask another to review it. After you merge, use Delivery Kit to deliver the change and
inspect the recorded CI and deployment results for the last push or a specific commit. These
reports are not a complete history or a live service check.

| You want                                                                        | Install                                                           |
| ------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| One or more projects whose agents run in tmux, track work and exchange messages | [Coordination Kit](https://github.com/andornaut/coordination-kit) |
| Scheduled, checked delivery as well                                             | add **[Delivery Kit](https://github.com/andornaut/delivery-kit)** |

## Get started

[Install Delivery Kit](docs/guides/getting-started.md) in the workspace's folder. Commit a
[`delivery-kit.json`](docs/reference/configuration.md) in each project you want to deliver. Run
[`check`](docs/reference/commands.md#problems) before [starting the workspace runner](docs/guides/getting-started.md#start).
To uninstall it, see [Remove Delivery Kit](docs/guides/operations.md#remove-delivery-kit).

To have an agent add Delivery Kit, give it this README. To have it set up a workspace first, use the
[setup skill](https://github.com/andornaut/coordination-kit/blob/main/skills/coordination-kit/SKILL.md).

## Documentation

| Section                               | Covers                                                             |
| ------------------------------------- | ------------------------------------------------------------------ |
| [Guides](docs/guides/README.md)       | Getting started, use cases, day-to-day operation and development   |
| [Reference](docs/reference/README.md) | Commands, configuration, the runner, state and Cloudflare delivery |
| [Design](docs/design/README.md)       | The delivery model, its Coordination Kit boundary and packaging    |

The [documentation map](docs/README.md) links every page. The
[summaries](https://github.com/andornaut/delivery-kit/blob/main/docs/summaries/README.md) hold the decisions
behind the current behaviour, their reasons and the known gaps, by topic.

## Contribute

See the [development guide](docs/guides/development.md) for the container checks, CI and the release procedure.

## Licence

[MIT](LICENSE). The licence covers Delivery Kit, not the assets or values of the projects that use it.
