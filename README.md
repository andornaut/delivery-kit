# delivery-kit

[![CI](https://github.com/andornaut/delivery-kit/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/andornaut/delivery-kit/actions/workflows/ci.yml)
[![Latest release](https://img.shields.io/github/v/release/andornaut/delivery-kit)](https://github.com/andornaut/delivery-kit/releases/latest)
[![MIT License](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Delivery Kit runs scheduled and ad hoc trunk-based Git delivery for one or
more apps. It gates an exact commit in an isolated container, pushes it by
fast-forward and records hosted CI and deployment outcomes. The supplied
GitHub Actions workflow deploys admitted Cloudflare releases.

DK15 configures delivery through `delivery-workspace.json`. The runner keeps its
departure schedule and resource sampling local and sends typed delivery events
as Coordination Kit messages when the workspace installs Coordination Kit 20.

## Documentation

- [Get started](docs/guides/single-app.md) to install Delivery Kit and configure independent delivery.
- [Runner reference](docs/reference/runner.md) covers departures, gates and supervision.
- [Documentation index](docs/README.md) covers installation, operation and reference contracts.

## Licence

[MIT](LICENSE). The licence does not cover consumer art assets or game values.
