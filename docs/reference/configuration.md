# Configuration

Each app keeps `delivery-kit.json` in its repository. Select a standalone
workspace or a consumer-owned adapter at the workspace root. Delivery Kit
validates the full app configuration. Coordination Kit reads the reports
fields where an adapter integrates it.

Configuration never holds secret values. Use the operator's existing authentication and
credential references.

## Standalone delivery workspace

A standalone workspace can run Delivery Kit without a Coordination Kit
installation or configuration. Commit `delivery-workspace.json` at the root:

```json
{
  "schema": 1,
  "timezone": "UTC",
  "apps": {
    "example": { "name": "Example app", "path": "." }
  }
}
```

The workspace can contain one or several apps. Each app has a unique
repository path within the workspace and its own
`delivery-kit.json`. Run `delivery-kit --root WORKSPACE check-config --app example`
to validate the setup. The account running the CLI owns standalone operations.
Runner state goes under `.delivery-kit/apps/<id>/bus/`. The runner keeps its
event log locally and can stop once delivery work drains without an ingest
cursor. Keep an existing coordinated workspace on its coordinated
configuration during migration.

## Optional coordinated adapter

For a one-app checkout, use the [single-app setup guide](../guides/single-app.md).

A consumer can select its Node adapter with `delivery-adapter.json` at the
workspace root. Set `schema` to 1 and `path` to the adapter module relative to
that root. The module must resolve inside the workspace. A standalone file
and an adapter cannot select the same root.

The optional module at `node_modules/@andornaut/delivery-kit/adapters/coordination-kit.mjs`
uses the separately installed Coordination Kit. The workspace selects it explicitly.
Workspace Kit is optional.
The module supports Coordination Kit app workspaces and uses public registry,
reports and review contracts. The packaged adapter verifies the app's configured
bus owner and its active, unheld state.

Delivery Kit invokes the module with the running Node binary and
`--root WORKSPACE` before the adapter arguments. Commands print one JSON line
on success:

| Command                            | Schema 1 reply                                         |
| ---------------------------------- | ------------------------------------------------------ |
| `workspace --json`                 | `timezone`, `wakeMinutes`, `apps` keyed by app ID      |
| `authorize --app ID [--supervise]` | `appId` and the active configured `role`               |
| `check-config --app ID`            | `appId` and `problems`, an array of diagnostic strings |

Each app supplies `name`, `repo`, `configFile` and `busDir`. Paths are normalized
and absolute, with `configFile` at `delivery-kit.json` in the repository.
When the coordinated workspace configuration is still present, its apps,
paths and review schedule must match the adapter projection.

Ordinary mutations rely on trusted write access to the workspace. The configured
bus owner records operational responsibility. The adapter checks that the owner
is active and unheld before each mutation.
Runner startup and departure rechecks use the same contract, including the
existing `--supervise` argument. An adapter failure, malformed reply or
mismatched app blocks the mutation. The adapter forwards the existing
`--version --json`, `review deliver --app ID --slot ISO_MINUTE` and
`events ingest --app ID` subprocess contracts.

## Workspace configuration

These settings belong to Coordination Kit. The supplied adapter requires app mode.
Delivery Kit validates the adapter projection against any existing coordinated configuration.

Schema 1 requires `timezone` (an IANA zone), `wakeMinutes` (unique integers 0 to 59),
`kits` (a map of kit IDs to `{path}`), `sharedRoles` (role keys) and exactly one of
`apps` or `games`. Paths resolve relative to the workspace root. An empty `wakeMinutes`
schedules no review.

The canonical config selects ignored `.coordination-kit/` for registry and routing state.
An existing workspace with only `config.json` still uses `var/`. To move an existing
workspace, follow [the Coordination Kit 9 rollout](../guides/upgrading.md#move-the-workspace-reader-to-coordination-kit-9).

### App mode

Each `apps.<id>` entry has a display `name`, repository `path` and a non-empty list of
exact registry role keys in `roles`. A solo repo can set `path` to `"."`. Role keys such as
`operator` and `reports/operator` are used verbatim by the registry, the route and reports.

Set the app's `operations.<id>.busOwner` to the active role responsible
for delivery. Bind native conversations separately for native effects. See
[authorization](commands.md#app-mode-authorization) for command requirements.

Canonical app workspaces use `.coordination-kit/apps/<id>/bus/` by default. Set
`"appStateRoot": "var"` to keep an existing bus under `var/` during a layout migration.
Set `"appStateDir": "games"` when adopting app mode while keeping the `games/<id>/bus/`
subdirectory. These fields select the bus path independently of the registry and route.
See the [app-mode upgrade procedure](../guides/upgrading.md#opt-in-to-app-mode).

To try the [solo example](https://github.com/andornaut/delivery-kit/blob/main/examples/solo/config.json),
save its workspace config as `coordination-kit.json` and its `delivery-kit.json` alongside it.
Select an adapter as described in the [single-app setup guide](../guides/single-app.md).
Place the example route at `.coordination-kit/route.json` and ignore `/.coordination-kit/`.
Set the GitHub repository, CI check names and gate commands for your project. Create the
[registry binding](registry.md) and run `delivery-kit --root WORKSPACE check-config --app reports`.

### Legacy game mode

The [`games` configuration](https://github.com/andornaut/coordination-kit/blob/v16.0.0/examples/config.json)
requires a compatible consumer adapter. The supplied adapter accepts only `apps` workspaces.
Each `games.<id>` entry has `name`, `path` and unqualified `roles`.
The corresponding registry role keys are `<id>/<role>`, plus the shared role names.
`appStateDir` is an app-mode field. A `games` config always uses the
`games/<id>/bus/` subdirectory. It can set `"appStateRoot": "var"` as well.

## App `delivery-kit.json`

Each app uses schema 1. See the [solo example](https://github.com/andornaut/delivery-kit/blob/main/examples/solo/delivery-kit.json)
or the [game example](https://github.com/andornaut/delivery-kit/blob/main/examples/delivery-kit.json).

- `git`: `main`, `remote` and `github` (the GitHub `owner/name`). Cloudflare delivery requires
  `git.main` to be `main`. `check-config` and departures that need a deployment reject other
  branches before a gate starts.
- `schedule`: `departures`, a non-empty list of unique two-digit minute strings such as `"00"`, and
  `timezone`, which defaults to the workspace timezone.
- `gate`: `image`, `install` and ordered `steps` (`name`, `run`). The image needs `sh`, `git`,
  `tar`, `ls` and `tail`. After a passing install, the optional-package check needs `node` if
  the supported npm lock lists optional packages. The install must leave every optional package
  expected for the container's platform and npm's effective omit, including flags in `install`
  ([gate container](runner.md#gate-container)). An empty `install` skips
  the install step. A command that assigns a secret-like variable inline (for example `TOKEN=x npm ci`)
  is rejected. Each step needs a unique name (a letter or digit, then up to 63 letters, digits,
  `_`, `.` or `-`). Steps run in list order and the first failure stops the gate. Cloudflare
  departures omit the exact step name `build` because GitHub builds the deployment artifact.
  They require at least one remaining local check. With deployment disabled, an empty list
  gates with no steps. For a new Cloudflare app, start with a type check and a small
  startup smoke suite in `gate.steps`. The game example expects the app to supply the
  `typecheck` and `test:smoke` npm scripts. Use equivalent commands for other stacks
  and keep full lint, tests and the protected build in hosted CI. The resident loads
  this configuration at startup. Apply an updated array at an idle, drained runner
  replacement boundary and verify `config_status` reports `loaded`.
- `resources`: `cpus` (integer 1 to 4), `memoryMiB` (integer 6 to 8192) and `loadLimit` (a
  number 0 to 30). Gate containers receive `--memory <memoryMiB>m`, in MiB. CPU and
  memory limits cap execution; only the one-minute load controls admission. A departure starts only below
  `loadLimit`. At or above it, the departure re-checks the one-minute load every 60 seconds and
  starts once the load is below the limit, up to 15 minutes from the scheduled slot or the start
  of a requested departure. If the load still meets or exceeds the limit at the deadline, the
  attempt reports `blocked-load`. A `loadLimit` of 0 blocks every attempt that reaches the load check.
- `ci`: `requiredNames` (a non-empty list of unique check names that must exist and pass for
  the exact pushed commit), `pollSeconds` (1 to 3600) and `timeoutSeconds` (1 to 86400). With a
  path-filtered workflow, include its classification job (for example `changes`), since a
  skipped required run counts as passing.
- `deploy`: `mode` is `cloudflare` or `none`. Cloudflare uses the
  [protected GitHub delivery workflow](cloudflare-delivery.md) on `main`. The optional
  `skipPattern` is a regular expression over the paths changed in the pushed range (the previous remote `main` to the pushed SHA, both
  sides of a rename). A push whose every changed path matches it skips deployment. A range that
  changes only `docs/` paths skips the gate and deployment when there is no pending deployment.
  This shortcut applies independently of `skipPattern` ([Departures](runner.md#departures)).
- `reports` requires a `scheduledTicks` boolean, a `recipient` role key and a `workerParents`
  array of unique role keys. The recipient receives delivery reports and the scheduled reviews
  when the app hosts the route. Enabling `scheduledTicks` adds one `scheduled-status` event
  per departure slot. Reports use the app's `name` from the workspace configuration. The optional legacy
  `project` must match that name when supplied. Keep it while a current or rollback reader
  requires it. When the workspace registry exists, `check-config` resolves the recipient and each
  worker parent as registry roles. Every listed worker parent must have a canonical conversation
  UUID that no other listed parent shares.

### Games Workspace profile

Set `"profile": "games-workspace"` in a schema 1 app config to supply these defaults:

| Section     | Field            | Default                                      |
| ----------- | ---------------- | -------------------------------------------- |
| `ci`        | `requiredNames`  | `AI attributions`, `Changes`, `Lint`, `Test` |
| `ci`        | `pollSeconds`    | 60                                           |
| `ci`        | `timeoutSeconds` | 1800                                         |
| `resources` | `cpus`           | 4                                            |
| `resources` | `memoryMiB`      | 4096                                         |
| `resources` | `loadLimit`      | 30                                           |

Add the profile to an existing config and remove fields that match its defaults.
Omit either section when all its fields match. For example, to keep an explicit
90-second CI poll interval, retain these fields alongside the other required
app settings:

```json
{
  "profile": "games-workspace",
  "ci": { "pollSeconds": 90 }
}
```

Explicit fields override defaults and follow the usual validation rules. A
`requiredNames` override replaces the entire list. Without a profile, both
sections and all their fields are required.
