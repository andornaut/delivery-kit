# Single-app setup

Use the app's primary Git checkout as the Delivery Kit workspace root. Pin
Delivery Kit in the app and add its [delivery configuration](../reference/configuration.md).
Set the app name, gate commands, Git branch and remote, required CI checks,
and deployment mode for the actual project. Use the app's installed CLI for
the examples.

## Delivery Kit alone

Commit `delivery-workspace.json` with the app at `.`:

```json
{
  "schema": 1,
  "timezone": "America/Toronto",
  "apps": {
    "example": { "name": "Example", "path": "." }
  }
}
```

Set `reports.project` to the app name if supplied, `reports.scheduledTicks`
to `false`, and `reports.workerParents` to `[]`. Use an operator label for
`reports.recipient`. The account running Delivery Kit owns operations.
Ignore the generated `.delivery-kit/` directory. A standalone root must be
free of `coordination-kit.json`, legacy `config.json`, and
`delivery-adapter.json`.

## One app with Coordination Kit

Install Coordination Kit separately. Use its app workspace configuration
with the app at `.`, bind the operator's actual conversation in the registry,
and assign that role as the app's `busOwner`. Set `reports.recipient` to the bound
role. With older Coordination Kit releases, follow their observer authorization
requirements for review and event delivery.

Delivery Kit 11.1 ships an optional [coordinated adapter](../reference/configuration.md#optional-coordinated-adapter).
Select it in `delivery-adapter.json`. Install Coordination Kit separately in the same
workspace. The contract harness qualifies the adapter with Coordination Kit 12.6.0.

For an app without an npm manifest, use
[Coordination Kit's archive installer](https://github.com/andornaut/coordination-kit/blob/v12.7.0/docs/guides/getting-started.md#install-pinned-archives-in-a-checkout).
Pin both kits in the workspace's `tool-pins.json` and run the installer from that
workspace. After changing a pin, rerun the installer and replace the runner at
an idle, drained boundary. The runner checks the selected archive before
admitting new departures.

```json
{
  "schema": 1,
  "path": "node_modules/@andornaut/delivery-kit/adapters/coordination-kit.mjs"
}
```

The [pinned single-app example](https://github.com/andornaut/game-coordinator/blob/82e1ca7601648a43b902c2952be26080a6eff053/docs/guides/single-app.md#coordination-kit-and-delivery-kit-in-one-checkout)
shows the workspace config and registry steps. Commit the selector and keep
local registry and runtime files out of Git.

Set `wakeMinutes` to `[]` to keep automatic reviews disabled while the
runner still ingests events. To enable runner-triggered reviews, configure
the Coordination Kit route and review minutes. An existing workspace needs
a planned transfer of delivery authority before changing its selection or
bus paths.

## Validate the configuration

From the app checkout, use the same validation command for either setup:

```sh
node node_modules/@andornaut/delivery-kit/dist/cli.js --root "$PWD" check-config --app example
```

Review the [runner commands](../reference/commands.md) before enabling a
departure schedule.
