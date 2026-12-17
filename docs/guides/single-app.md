# Single-app setup

- [Delivery Kit alone](#delivery-kit-alone) for delivery from the app checkout.
- [One app with Coordination Kit](#one-app-with-coordination-kit) for delivery messages.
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

Set `reports.scheduledTicks` to control scheduled delivery status events. Ignore
the generated `.delivery-kit/` directory. For several apps, configure a
distinct ID and repository path per app and run one resident per app.

## One app with Coordination Kit

Keep `delivery-workspace.json` beside `coordination-kit.json` and install
Coordination Kit 20 in the same root. Configure the same app ID in both tools.
List the receiving roles under `apps.<id>.notify` in `delivery-workspace.json`,
such as `"notify": ["example/tech"]`. The runner sends each delivery event to
them as a Coordination Kit message. Without recipients it only logs events. See
[Delivery messages](../reference/runner.md#delivery-messages).

## Add delivery to an existing standalone Coordination Kit project

Keep the existing Coordination Kit project configuration and state. Add the
delivery workspace file with the app path set to `"."`. Reuse the project ID
and list the roles that receive delivery messages in the app's `notify`. The bus
is `.delivery-kit/apps/<id>/bus/`, or `var/apps/<id>/bus/` with
`"appStateRoot": "var"`. Move a bus kept elsewhere while its runner is stopped.
See the [offline migration](upgrading.md#upgrading-to-140) for existing runners.

## Validate the configuration

From the app checkout, use the same validation command for every setup:

```sh
node node_modules/@andornaut/delivery-kit/dist/cli.js --root "$PWD" check example
```

Review the [runner commands](../reference/commands.md) before enabling a
delivery schedule.
