# Configuration

DK15 reads `delivery-workspace.json` at the workspace root and
`delivery-kit.json` in each app repository. Configuration contains paths and
settings. Use existing local Git and GitHub authentication for credentials.

## Workspace configuration

```json
{
  "schema": 1,
  "timezone": "UTC",
  "appStateRoot": "var",
  "notify": ["games-workspace"],
  "apps": {
    "example": { "name": "Example app", "path": "../example", "notify": ["example/tech"] }
  }
}
```

Use an IANA timezone and a non-empty map of unique app IDs and repository paths.
Set `path` to `"."` for the workspace checkout or use a relative path to an app
under the workspace. In a shared checkout layout, use a direct sibling path such
as `../example`. Keep sibling repositories under the workspace's parent.
Use canonical paths to existing checkouts and avoid symlinks that escape the
allowed layout. Absolute paths and duplicate repository targets are invalid.

The bus path is `<workspace>/<appStateRoot>/apps/<id>/bus/`.
The default state root is `.delivery-kit`. Use `"appStateRoot": "var"` to retain
an existing canonical `var/apps/<id>/bus/`. Keep the state root local to the
workspace and the mutable state out of Git.

The optional top-level `notify` array lists Coordination Kit addresses, `APP`
or `APP/ROLE`, that receive every app's delivery messages. The optional
`apps.<id>.notify` array lists addresses that receive that app's messages.
Each address is a lowercase letter or digit followed by up to 63 lowercase
letters, digits or hyphens, with an optional `/ROLE` of the same form.
Duplicates within a list are invalid. Both default to no recipients.

An app's recipients are the top-level addresses, then its own, once each. The
app ID is not added: Coordination Kit delivers `--to APP` to every role of the
app, so name a role such as `example/tech` to reach one. An app with no
recipients logs its events and sends nothing. With `coordination-kit.json`
present, `check` reports `/apps/<id>/notify: no notify recipients; events are
logged only`.

`coordination-kit.json` can sit beside `delivery-workspace.json`. Each tool
owns its configuration. When it is present and the workspace installs
Coordination Kit 20, the runner sends
[delivery messages](runner.md#delivery-messages) through that CLI. Match app
IDs in both tools. See the [DK15 upgrade](../guides/upgrading.md#upgrading-to-150).

## Standalone delivery workspace

For an app at the workspace root, set its path to `"."` and omit
`appStateRoot` for the default. See [Single-app setup](../guides/single-app.md).

## Optional coordinated adapter

This section name is retained for DK13 links. DK15 uses the
[workspace configuration](#workspace-configuration) directly. Message delivery
is described in [Review and messages](review.md).

### App mode

Each configured app has its own delivery settings, bus and singleton locks.
Use `check` to validate all apps or `check APP` to check one.

## App `delivery-kit.json`

Each app uses schema 1. See the [solo example](https://github.com/andornaut/delivery-kit/blob/main/examples/solo/delivery-kit.json)
or the [coordinated delivery example](https://github.com/andornaut/delivery-kit/blob/main/examples/delivery-kit.json).

- `git`: `main`, `remote` and `github` (the GitHub `owner/name`). Cloudflare delivery requires
  `git.main` to be `main`. `check` and deliveries that need a deployment reject other
  branches before a gate starts.
- `schedule`: `minutes`, a non-empty list of unique two-digit minute strings such as `"00"`, the
  minutes past each hour of scheduled deliveries, and `timezone`, which defaults to the workspace
  timezone. The key `departures`, renamed to `minutes` in Delivery Kit 15, is rejected with a
  pointer to `schedule.minutes`.
- `gate`: `image`, `install` and ordered `steps` (`name`, `run`). The image needs `sh`, `git`,
  `tar`, `ls` and `tail`. After a passing install, the optional-package check needs `node` if
  the supported npm lock lists optional packages. The install must leave every optional package
  expected for the container's platform and npm's effective omit, including flags in `install`
  ([gate container](runner.md#gate-container)). An empty `install` skips
  the install step. A command that assigns a secret-like variable inline (for example `TOKEN=x npm ci`)
  is rejected. Each step needs a unique name (a letter or digit, then up to 63 letters, digits,
  `_`, `.` or `-`). Steps run in list order and the first failure stops the gate. Cloudflare
  deliveries omit the exact step name `build` because GitHub builds the deployment artifact.
  They require at least one remaining local check. With deployment disabled, an empty list
  gates with no steps. For a new Cloudflare app, start with a type check and a small
  startup smoke suite in `gate.steps`. The coordinated example expects the app to supply the
  `typecheck` and `test:smoke` npm scripts. Use equivalent commands for other stacks
  and keep full lint, tests and the protected build in hosted CI. The resident loads
  this configuration at startup. Apply an updated array at an idle, drained runner
  replacement boundary and verify `config_status` reports `loaded`.
- `resources`: `cpus` (integer 1 to 4), `memoryMiB` (integer 6 to 8192) and `loadLimit` (a
  number 0 to 30). Gate containers receive `--memory <memoryMiB>m`, in MiB. CPU and
  memory limits cap execution; only the one-minute load controls admission. A delivery starts only below
  `loadLimit`. At or above it, the delivery re-checks the one-minute load every 60 seconds and
  starts once the load is below the limit, up to 15 minutes from the scheduled minute or the start
  of a requested delivery. If the load still meets or exceeds the limit at the deadline, the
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
  This shortcut applies independently of `skipPattern` ([Deliveries](runner.md#deliveries)).
- `reports`: `scheduledTicks` (a boolean) records a `scheduled-delivery-status` event at each
  scheduled minute. The display name comes from `apps.<id>.name`. The removed `project`,
  `recipient` and `workerParents` keys are rejected as unknown. Configure workspace-wide
  and per-app recipients with `notify` in `delivery-workspace.json`.

### Games Workspace profile

Set `"profile": "standard-ci"` in a schema 1 app config to supply these defaults:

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
  "profile": "standard-ci",
  "ci": { "pollSeconds": 90 }
}
```

Explicit fields override defaults and follow the usual validation rules. A
`requiredNames` override replaces the entire list. Without a profile, both
sections and all their fields are required.
