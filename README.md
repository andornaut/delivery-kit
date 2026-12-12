# delivery-kit

[![CI](https://github.com/andornaut/delivery-kit/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/andornaut/delivery-kit/actions/workflows/ci.yml)
[![Latest release](https://img.shields.io/github/v/release/andornaut/delivery-kit)](https://github.com/andornaut/delivery-kit/releases/latest)
[![MIT License](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Delivery Kit runs scheduled and ad hoc trunk-based Git delivery. A full departure gates the
app's local `main` HEAD in an isolated container and pushes that exact commit. GitHub Actions
builds and deploys admitted Cloudflare releases. Delivery Kit observes the exact CI and deployment
outcomes. Eligible
[docs-only ranges](docs/reference/runner.md#departures) push and watch CI without gating or deploying.

## Documentation

- [Single-app setup](docs/guides/single-app.md)
- [Install and pin](docs/guides/upgrading.md#install-and-pin)
- [Commands](docs/reference/commands.md)
- [Configuration](docs/reference/configuration.md)
- [Development and releases](docs/guides/developing.md)
- [Documentation index](docs/README.md)

## Licence

[MIT](LICENSE). The licence does not cover consumer art assets or game values.
