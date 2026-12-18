# delivery-kit

[![CI](https://github.com/andornaut/delivery-kit/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/andornaut/delivery-kit/actions/workflows/ci.yml)
[![Latest release](https://img.shields.io/github/v/release/andornaut/delivery-kit)](https://github.com/andornaut/delivery-kit/releases/latest)
[![MIT License](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Delivery Kit runs scheduled and ad hoc trunk-based Git delivery for the apps
of a Coordination Kit root. It gates an exact commit with the app's own commands, pushes it by
fast-forward and records hosted CI and deployment outcomes. The supplied
GitHub Actions workflow deploys admitted Cloudflare releases.

Delivery Kit addresses each app by its Coordination Kit app ID and reads the app's
`delivery-kit.json`. It requires a
[supported Coordination Kit release](docs/guides/single-app.md#install-and-pin), which supplies
the app's checkout and display name. One root runner per root runs every app that has a
`delivery-kit.json`, keeps state in `<root>/.delivery-kit/`, keeps each app's
delivery schedule local and sends typed delivery events
as Coordination Kit messages.

## Documentation

- [Get started](docs/guides/single-app.md) to install Delivery Kit and configure an app.
- [Runner reference](docs/reference/runner.md) covers deliveries, gates and supervision.
- [Documentation index](docs/README.md) covers installation, operation and reference contracts.

## Licence

[MIT](LICENSE). The licence covers Delivery Kit, not the assets or values of the projects that use it.
