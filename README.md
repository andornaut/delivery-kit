# Delivery Kit

[![CI](https://github.com/andornaut/delivery-kit/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/andornaut/delivery-kit/actions/workflows/ci.yml)
[![Latest release](https://img.shields.io/github/v/release/andornaut/delivery-kit)](https://github.com/andornaut/delivery-kit/releases/latest)
[![MIT licence](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Delivery Kit runs scheduled and ad hoc trunk-based Git delivery for the apps of a Coordination
Kit root: it gates an exact commit with the app's own commands, pushes it by fast-forward and
records hosted CI and deployment outcomes.

## Stack

| Layer | Project                                                           | Builds on                                     | Provides                                                   |
| ----- | ----------------------------------------------------------------- | --------------------------------------------- | ---------------------------------------------------------- |
| 4     | [Games Workspace](https://github.com/andornaut/games-workspace)   | Workspace Kit, Delivery Kit, Coordination Kit | The games workspace: crews, shared policies and operations |
| 3     | [Workspace Kit](https://github.com/andornaut/workspace-kit)       | Delivery Kit, Coordination Kit                | Agent sessions in tmux, briefs and the runner lifecycle    |
| **2** | **[Delivery Kit](https://github.com/andornaut/delivery-kit)**     | **Coordination Kit**                          | **Scheduled, gated delivery of each app**                  |
| 1     | [Coordination Kit](https://github.com/andornaut/coordination-kit) | None                                          | Crews, registry, messages, wakes and work records          |

## Get started

Install Delivery Kit at a Coordination Kit root, commit a `delivery-kit.json` in each app's
checkout and start the [root runner](docs/reference/runner.md).
[Getting started](docs/guides/getting-started.md) walks through each step.

To have an agent do the setup, give it this README or install the [agent-kits skill](https://github.com/andornaut/dotfiles/blob/main/root/%24HOME/.agents/skills/agent-kits/SKILL.md), which chooses the kit.

## Documentation

| Section                               | Contents                                                           |
| ------------------------------------- | ------------------------------------------------------------------ |
| [Guides](docs/guides/README.md)       | Getting started, day-to-day operation, development and releases    |
| [Reference](docs/reference/README.md) | Commands, configuration, the runner, state and Cloudflare delivery |
| [Design](docs/design/README.md)       | The delivery model, its Coordination Kit boundary and packaging    |

The [documentation map](docs/README.md) lists every page.

## Contribute

See [Development](docs/guides/development.md) for local checks, CI and releases.

## Licence

[MIT](LICENSE). The licence covers Delivery Kit, not the assets or values of the projects that use it.
