# Single-app setup

Delivery Kit addresses an app by its Coordination Kit app ID and takes the app's checkout from
Coordination Kit `role list`. Every setup therefore needs a Coordination Kit 20 root.

- [A lone repository](#a-lone-repository) becomes a one-app Coordination Kit workspace.
- [An existing Coordination Kit workspace](#an-existing-coordination-kit-workspace) adds delivery
  for one of its apps.
- [A shared repository](#shared-repository) keeps Delivery Kit files out of the checkout.

Pin Delivery Kit and add its [delivery configuration](../reference/configuration.md). Set the
app ID and name, timezone, gate commands, Git branch and remote, required CI checks and
deployment mode for the actual project. The examples run the installed CLI from the
Coordination Kit root.

## A lone repository

[Install and pin Delivery Kit](upgrading.md#install-and-pin), or use the
[verified archive without npm](upgrading.md#install-delivery-kit-without-npm), and install
Coordination Kit 20 in the same checkout. Run `coordination-kit init` there to make the checkout
a one-app workspace, then commit `delivery-kit.json` with the same app ID:

```json
{
  "schema": 1,
  "app": "example",
  "name": "Example",
  "schedule": { "minutes": ["00"], "timezone": "America/Toronto" }
}
```

Fill in the remaining required sections (see the
[solo example](https://github.com/andornaut/delivery-kit/blob/main/examples/solo/delivery-kit.json)).
Add `.delivery-kit/` to `.gitignore`; the bus lives there. Set `reports.scheduledTicks` to
control scheduled delivery status events.

## An existing Coordination Kit workspace

Each app that `role list` reports with a path can have delivery. Commit `delivery-kit.json` in
that app's checkout with `app` set to its Coordination Kit app ID, ignore `.delivery-kit/` there,
and run one resident per app. Install Delivery Kit and Coordination Kit 20 at the Coordination
Kit root. The runner sends each delivery event to the app's default role. Add other recipients,
such as the workspace coordinator, with `--notify` on `start`:

```sh
node node_modules/@andornaut/delivery-kit/dist/cli.js start example --notify games-workspace
```

A recipient can be a bare app ID or, for one specific role, `APP/ROLE`. See
[Message recipients](../reference/commands.md#message-recipients).

## Shared repository

For a repository whose other maintainers do not want Delivery Kit files, leave
`delivery-kit.json` out of the checkout. Delivery Kit then reads it from an external project root
keyed by the repository's Git common directory, and keeps the bus there. Run `check` once to
print the expected path in its error, then create the file there:

```sh
node node_modules/@andornaut/delivery-kit/dist/cli.js check example
```

Install Delivery Kit and Coordination Kit at a Coordination Kit root outside the repository. See
[Shared repository](../reference/configuration.md#shared-repository).

## Validate the configuration

From the Coordination Kit root, use the same validation command for every setup:

```sh
node node_modules/@andornaut/delivery-kit/dist/cli.js check example
```

Review the [runner commands](../reference/commands.md) before enabling a delivery schedule.
