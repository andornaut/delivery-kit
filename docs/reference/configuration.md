# Configuration

Each delivery app has one `delivery-kit.json`, in its checkout: the `path` that Coordination Kit
`role list` reports for the app ([Commands](commands.md)). In a single-app root the checkout is
the root, so the file is `<root>/delivery-kit.json`. Commit it with the app. Delivery Kit has no
root or workspace configuration; its state lives in `<root>/.delivery-kit/` ([State](state.md)).
Configuration contains paths and settings. Use existing local Git and GitHub authentication for
credentials.

## App `delivery-kit.json`

Each app uses schema 1. See the [solo example](https://github.com/andornaut/delivery-kit/blob/main/examples/solo/delivery-kit.json)
or the [coordinated delivery example](https://github.com/andornaut/delivery-kit/blob/main/examples/delivery-kit.json).

- `app`: the app's Coordination Kit app ID, a lowercase letter or digit followed by up to 63
  lowercase letters, digits or hyphens. It must equal the app ID that `role list` reports for the
  checkout.
- `name`: the app's display name, used in event details. Coordination Kit does not supply one.
- `git`: `main`, `remote` and `github` (the GitHub `owner/name`). Cloudflare delivery requires
  `git.main` to be `main`. `check` and deliveries that need a deployment reject other
  branches before a gate starts.
- `schedule`: `minutes`, a non-empty list of unique two-digit minute strings such as `"00"`, the
  minutes past each hour of scheduled deliveries in the system time zone. Apps of one root must
  not share a minute; `check` reports a shared one. The key `departures`, renamed to `minutes` in
  Delivery Kit 15, is rejected with a pointer to `schedule.minutes`, and the key `timezone`,
  removed in Delivery Kit 15, is rejected as removed.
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
  and keep full lint, tests and the protected build in hosted CI. The app runner loads
  this configuration when the root runner starts. Apply an updated array at an idle, drained
  runner replacement boundary and verify `config_status` reports `loaded`.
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
  scheduled minute. The removed `project`, `recipient` and `workerParents` keys are rejected as
  unknown. Give other message recipients with `--notify` on `run` or `start`
  ([Message recipients](commands.md#message-recipients)).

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
