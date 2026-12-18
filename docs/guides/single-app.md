# Get started

Delivery Kit addresses an app by its Coordination Kit app ID and takes the app's checkout from
Coordination Kit `role list`. Every setup therefore needs a Coordination Kit root of a
[supported release](#install-and-pin), where Delivery Kit is installed and keeps its state in
`.delivery-kit/`.

- [A lone repository](#a-lone-repository) becomes a one-app Coordination Kit root.
- [An existing Coordination Kit workspace](#an-existing-coordination-kit-workspace) adds delivery
  for one of its apps.

Install Delivery Kit at the root and add each app's
[delivery configuration](../reference/configuration.md). Set the app ID, gate commands, required CI
checks, deployment mode and `cron` schedule for the actual project. The cron schedule uses the
system time zone.
The display name comes from Coordination Kit (`apps.<id>.name`, the app ID by default). The
remote, delivered branch and GitHub repository come from the app checkout, which needs exactly one
remote with a GitHub URL and a remote HEAD (`git remote set-head origin --auto`); see
[Git settings](../reference/configuration.md#git-settings). The examples run the installed CLI from the Coordination Kit
root.

## Install and pin

The root runner uses the Delivery Kit installed at the Coordination Kit root; apps do not pin
it. Pin the release as a devDependency in the root and commit the manifest and lockfile. For
[Delivery Kit 18.0.1](https://github.com/andornaut/delivery-kit/releases/tag/v18.0.1), use
Node.js 24.24.0 or later and install the release asset.

```bash
npm install --save-dev https://github.com/andornaut/delivery-kit/releases/download/v18.0.1/delivery-kit-18.0.1.tgz
```

Delivery Kit requires Coordination Kit `>=20.3.0 <21.0.0` at the same root, installed in
`node_modules/@andornaut/coordination-kit/`, to list the apps and send delivery messages.
Commands that read the apps exit 1 with any other version.

### Install without npm

From the Coordination Kit root, use Node.js 24.24.0 or later and keep `node_modules/` ignored.
This example installs the
[Delivery Kit 18.0.1 archive](https://github.com/andornaut/delivery-kit/releases/tag/v18.0.1) and
replaces any existing package directory; stop the root runner first when one is running
([Upgrade](#upgrade)). Retain the version, SHA-256 and source commit as the install pin.

```bash
(
  set -eu
  dk_version=18.0.1
  dk_tmp=$(mktemp -d)
  trap 'rm -r -- "$dk_tmp"' EXIT
  dk_archive="$dk_tmp/delivery-kit-$dk_version.tgz"
  dk_package=node_modules/@andornaut/delivery-kit

  dk_base="https://github.com/andornaut/delivery-kit/releases/download/v$dk_version"
  for dk_asset in "delivery-kit-$dk_version.tgz" SOURCE_COMMIT SHA256SUMS; do
    curl --fail --silent --show-error --location \
      --output "$dk_tmp/$dk_asset" "$dk_base/$dk_asset"
  done
  (cd "$dk_tmp" && sha256sum --check SHA256SUMS)
  test "$(tar -xOf "$dk_archive" package/SOURCE_COMMIT)" = "$(cat "$dk_tmp/SOURCE_COMMIT")"
  tar -xzf "$dk_archive" -C "$dk_tmp"
  mkdir -p "$(dirname "$dk_package")"
  rm -rf -- "$dk_package"
  mv "$dk_tmp/package" "$dk_package"
  node "$dk_package/dist/cli.js" --version
)
```

### Upgrade

Upgrade a root in a quiet window. Keep each app's bus and control state in place.

1. Stop the root runner with the installed release: `stop` waits until every app is idle.
2. Change the root's pin and lockfile and run `npm ci`, or repeat the
   [install without npm](#install-without-npm) with the new version. Upgrade Coordination Kit in
   the same step when the new release requires it, and apply any configuration changes its
   release notes list.
3. Run `check`, then `start` with the same `--notify` addresses.
4. Verify exactly one holder of each root lock with `status` (`runner.runner_lock_held`,
   `runner.loop_lock_held`, `runner.identity_status` `current`) and each app's locks in `apps`,
   then observe the next scheduled delivery.

## A lone repository

[Install and pin Delivery Kit](#install-and-pin), or use the
[verified archive without npm](#install-without-npm), and install the supported Coordination Kit
in the same checkout. Run `coordination-kit init` there: the
checkout becomes a one-app root, and its root is the checkout. Commit `<root>/delivery-kit.json`
with the same app ID:

```json
{
  "schema": 1,
  "app": "example",
  "cron": "0 * * * *",
  "gate": ["make lint", "make test"],
  "ci": { "requiredNames": ["Test"] },
  "deploy": { "mode": "none" }
}
```

Use the app's own commands in `gate` and its hosted check names in `ci.requiredNames`.
`loadLimit`, `ci.pollSeconds` and `ci.timeoutSeconds` default when omitted (see the
[solo example](https://github.com/andornaut/delivery-kit/blob/main/examples/solo/delivery-kit.json)).
Add `.delivery-kit/` (or `/.*-kit/` for every kit's state) to `.gitignore`; the root runner and
the app's bus live there.

## An existing Coordination Kit workspace

Each app that `role list` reports with a path can have delivery. Commit `delivery-kit.json` in
that app's checkout with `app` set to its Coordination Kit app ID and a `cron` schedule that
shares no minute with another app of the root. Install Delivery Kit and the supported
Coordination Kit at the Coordination Kit root and ignore `.delivery-kit/` there; Delivery Kit
writes nothing into the app checkout except gate and Git metadata. One root runner runs every
delivery app; restart it to add the new app. Each app runner sends each delivery event to its app's default role. Add other recipients, such as the
workspace coordinator, with `--notify` on `start`:

```sh
node node_modules/@andornaut/delivery-kit/dist/cli.js start --notify games-workspace
```

A recipient can be a bare app ID or, for one specific role, `APP/ROLE`. See
[Message recipients](../reference/commands.md#message-recipients).

## Validate the configuration

From the Coordination Kit root, use the same validation command for every setup:

```sh
node node_modules/@andornaut/delivery-kit/dist/cli.js check example
```

Without the app ID, `check` validates every delivery app of the root and reports scheduled
minutes of the week that apps share. Review the [runner commands](../reference/commands.md) before starting
delivery.

## Start

Start the root runner from the Coordination Kit root:

```sh
node node_modules/@andornaut/delivery-kit/dist/cli.js start
```

The runner enables each new app the first time it claims it and delivers at the minutes its cron
expression names. Run `pause APP --reason TEXT` to stop delivering an app, before `start` to keep a new
app from delivering at all, and `resume APP` to deliver again.
