# delivery-kit

[![CI](https://github.com/andornaut/delivery-kit/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/andornaut/delivery-kit/actions/workflows/ci.yml)
[![Latest release](https://img.shields.io/github/v/release/andornaut/delivery-kit)](https://github.com/andornaut/delivery-kit/releases/latest)
[![MIT License](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Delivery Kit runs scheduled and ad hoc trunk-based Git delivery for one or
more apps. It gates an exact commit in an isolated container, pushes it by
fast-forward and records hosted CI and deployment outcomes. The supplied
GitHub Actions workflow deploys admitted Cloudflare releases.

## Documentation

- [Standalone setup](docs/guides/single-app.md#delivery-kit-alone) runs delivery from the app checkout.
- [Coordinated setup](docs/guides/single-app.md#one-app-with-coordination-kit) adds the optional Coordination Kit adapter.
- [Install and pin](docs/guides/upgrading.md#install-and-pin) covers npm and standalone archives.
- [Runner reference](docs/reference/runner.md) covers departures, gates and supervision.
- [Documentation index](docs/README.md) covers installation, operation and reference contracts.

## Licence

[MIT](LICENSE). The licence does not cover consumer art assets or game values.
