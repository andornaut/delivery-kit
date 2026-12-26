# Delivery Kit

[![CI](https://github.com/andornaut/delivery-kit/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/andornaut/delivery-kit/actions/workflows/ci.yml)
[![Latest release](https://img.shields.io/github/v/release/andornaut/delivery-kit)](https://github.com/andornaut/delivery-kit/releases/latest)
[![MIT licence](https://img.shields.io/github/license/andornaut/delivery-kit)](LICENSE)

Delivery Kit runs scheduled and one-off trunk-based Git delivery for the projects of a Coordination
Kit root: it gates an exact commit with the project's own commands, pushes it by fast-forward and
records hosted CI and deployment outcomes.

## Choose the kits

| You want                                                         | Install                                                                                                                           |
| ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| One project whose agents track work, messages and decisions      | [Coordination Kit](https://github.com/andornaut/coordination-kit)                                                                 |
| Several projects run together, with their agent sessions in tmux | [Coordination Kit](https://github.com/andornaut/coordination-kit) and [Workspace Kit](https://github.com/andornaut/workspace-kit) |
| Scheduled, checked delivery as well                              | add **[Delivery Kit](https://github.com/andornaut/delivery-kit)** to either                                                       |

## Get started

Delivery Kit is an optional add-on to a project with Coordination Kit or to a workspace. Install it
at the Coordination Kit root, commit a `delivery-kit.json` in the checkout of each project to deliver and
start the [root runner](docs/reference/runner.md).
[Getting started](docs/guides/getting-started.md) walks through each step, and
[Remove Delivery Kit](docs/guides/operations.md#remove-delivery-kit) takes it out again.

To have an agent add Delivery Kit, give it this README. To have it set up a workspace first, use the
[workspace-kit-setup
skill](https://github.com/andornaut/workspace-kit/blob/main/skills/workspace-kit-setup/SKILL.md).

## Documentation

| Section                               | Covers                                                             |
| ------------------------------------- | ------------------------------------------------------------------ |
| [Guides](docs/guides/README.md)       | Getting started, day-to-day operation and development              |
| [Reference](docs/reference/README.md) | Commands, configuration, the runner, state and Cloudflare delivery |
| [Design](docs/design/README.md)       | The delivery model, its Coordination Kit boundary and packaging    |

The [documentation map](docs/README.md) links every page. The
[summaries](https://github.com/andornaut/delivery-kit/blob/main/docs/summaries/README.md) hold the decisions
behind the current behaviour, their reasons and the known gaps, by topic.

## Contribute

See the [development guide](docs/guides/development.md) for the container checks, CI and the release procedure.

## Licence

[MIT](LICENSE). The licence covers Delivery Kit, not the assets or values of the projects that use it.
