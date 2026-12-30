# Delivery Kit

[![CI](https://github.com/andornaut/delivery-kit/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/andornaut/delivery-kit/actions/workflows/ci.yml)
[![Latest release](https://img.shields.io/github/v/release/andornaut/delivery-kit)](https://github.com/andornaut/delivery-kit/releases/latest)
[![MIT licence](https://img.shields.io/github/license/andornaut/delivery-kit)](LICENSE)

Delivery Kit runs scheduled and one-off Git deliveries in a Coordination Kit workspace. It checks the
exact commit with the project's own commands, pushes by fast-forward and records hosted CI and
deployment outcomes. In this [trunk-based workflow](docs/design/architecture.md#delivery-flow),
maintainers merge locally and leave pushes to the runner.

## When to use Delivery Kit

- You want each scheduled delivery to pass your project's checks before it reaches the remote.
- You need to know whether a commit passed CI and was deployed.
- You need to pause delivery during review or request a one-off delivery between scheduled runs.

See [Use cases](docs/guides/use-cases.md) for read-only terminal examples.

## Choose the kits

Use [Coordination Kit](https://github.com/andornaut/coordination-kit#readme) to assign a change to one
agent and ask another to review it. After you merge, use Delivery Kit to deliver the change and
check whether it went live.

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
