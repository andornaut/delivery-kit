# delivery-kit

[![CI](https://github.com/andornaut/delivery-kit/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/andornaut/delivery-kit/actions/workflows/ci.yml)
[![Latest release](https://img.shields.io/github/v/release/andornaut/delivery-kit)](https://github.com/andornaut/delivery-kit/releases/latest)
[![MIT License](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Delivery Kit runs scheduled and ad hoc trunk-based Git delivery for one or
several apps. Run it standalone or add the optional Coordination Kit adapter
for shared ownership, event ingestion and scheduled reviews.

The runner gates the configured local branch in an isolated container and
fast-forwards the remote to the exact checked commit. GitHub Actions builds
and deploys admitted Cloudflare releases. The runner records the exact CI and
deployment outcomes. Eligible [docs-only ranges](docs/reference/runner.md#departures)
push and watch CI without gating or deploying.

Apps supply their own build commands and can use any implementation language.
The Delivery Kit CLI requires Node.js. Hosted CI observation uses GitHub
Actions, and the supplied production deployment workflow targets Cloudflare.

## Documentation

- [Single-app setup](docs/guides/single-app.md)
- [Install and pin](docs/guides/upgrading.md#install-and-pin)
- [Commands](docs/reference/commands.md)
- [Configuration](docs/reference/configuration.md)
- [Development and releases](docs/guides/developing.md)
- [Documentation index](docs/README.md)

## Licence

[MIT](LICENSE). The licence does not cover consumer art assets or game values.
