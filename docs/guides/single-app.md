# Single-app setup

- [Delivery Kit alone](#delivery-kit-alone) for delivery from the app checkout.
- [One app with Coordination Kit](#one-app-with-coordination-kit) for role-based reporting and scheduled reviews.
- [An existing standalone Coordination Kit project](#add-delivery-to-an-existing-standalone-coordination-kit-project) to add delivery in the same checkout.

Use the app's primary Git checkout as the Delivery Kit workspace root. Pin
Delivery Kit in the app and add its [delivery configuration](../reference/configuration.md).
Set the app name, gate commands, Git branch and remote, required CI checks,
and deployment mode for the actual project. Use the app's installed CLI for
the examples.

## Delivery Kit alone

[Install and pin Delivery Kit](upgrading.md#install-and-pin), or use the
[verified archive without npm](upgrading.md#install-delivery-kit-without-npm).
Commit `delivery-workspace.json` with the app at `.`.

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
For several apps, add a distinct ID and repository path for each. Keep one
`delivery-kit.json` and one runner per app. Use `--app ID` to select an app.
Ignore the generated `.delivery-kit/` directory. A standalone root must be
free of `coordination-kit.json`, legacy `config.json`, and
`delivery-adapter.json`.

## One app with Coordination Kit

This example uses Coordination Kit 16.0.0 and Delivery Kit 12.2.0.
Install both packages in the same workspace using exact release archives.
[Pin Delivery Kit](upgrading.md#install-and-pin) and select its optional
[coordinated adapter](../reference/configuration.md#optional-coordinated-adapter).
Workspace Kit is optional.

For an app without an npm manifest, use
[Coordination Kit's archive installer](https://github.com/andornaut/coordination-kit/blob/v16.0.0/docs/guides/getting-started.md#install-pinned-archives-in-a-checkout).
Pin both kits in `tool-pins.json` and run the installer from that workspace.

Use Coordination Kit's [app workspace setup](https://github.com/andornaut/coordination-kit/blob/v16.0.0/docs/reference/configuration.md#start-an-app-workspace) with the app at `.`.
Follow the [registry seed procedure](https://github.com/andornaut/coordination-kit/blob/v16.0.0/docs/reference/configuration.md#registry-seed-example).
Bind the operator's conversation and set that role as `operations.<app>.busOwner`.
The configured owner must be active and unheld. Ordinary commands rely on
trusted workspace write access.
Coordination Kit uses native bindings when targeting a conversation.
See Coordination Kit's [store settings](https://github.com/andornaut/coordination-kit/blob/main/docs/reference/store.md#location-and-settings)
and [work-file reference](https://github.com/andornaut/coordination-kit/blob/main/docs/reference/work-files.md)
to configure work tracking.

Commit this `delivery-adapter.json` and keep registry and runtime files local.

```json
{
  "schema": 1,
  "path": "node_modules/@andornaut/delivery-kit/adapters/coordination-kit.mjs"
}
```

Add [`delivery-kit.json`](../reference/configuration.md#app-delivery-kitjson)
at the checkout root with the branch, remote, gate steps, schedule, CI checks
and deployment mode for your app. Set `reports.recipient` to the bound
operator role and leave `reports.workerParents` empty for a solo operator.
If supplied, `reports.project` must match the app name.

Set `wakeMinutes` to `[]` for event ingestion without automatic reviews.
To schedule reviews, configure a [Coordination Kit review route](https://github.com/andornaut/coordination-kit/blob/v16.0.0/docs/reference/review.md#review-route)
and set the review minutes.

For upgrades, follow the [runner replacement boundary](upgrading.md#install-and-pin).
Preserve existing bus paths and verify any planned transfer of delivery ownership
before changing the configured owner.

## Add delivery to an existing standalone Coordination Kit project

Use Coordination Kit 14.3.0 and Delivery Kit 12.1.0 or compatible later
versions. Keep the existing `project` configuration. Add the
coordinated adapter selector from the example above and `delivery-kit.json`
in the same checkout. The selector exposes the existing project ID as the
delivery app and keeps task IDs, the journal and unqualified role keys in
place. Set `operations.<project-id>.busOwner` to an active, unheld registered
role and use that role key in `reports.recipient`. Use the project ID for
`reports.project` if supplied.

The runner uses `.coordination-kit/apps/<project-id>/bus/` for delivery events.
Coordination Kit keeps review receipts in its own state directory and retains
the existing review route. The projected app uses UTC and has no automatic
Delivery Kit review slots. Adding the selector leaves runner startup explicit.

## Validate the configuration

From the app checkout, use the same validation command for either setup:

```sh
node node_modules/@andornaut/delivery-kit/dist/cli.js --root "$PWD" check-config --app example
```

Review the [runner commands](../reference/commands.md) before enabling a
departure schedule.
