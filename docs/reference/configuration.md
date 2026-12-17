# Configuration

Each delivery app has one `delivery-kit.json`, in its checkout: the `path` that Coordination Kit
`role list` reports for the app ([Commands](commands.md)). In a single-app root the checkout is
the root, so the file is `<root>/delivery-kit.json`. Commit it with the app. Delivery Kit has no
root or workspace configuration; its state lives in `<root>/.delivery-kit/` ([State](state.md)).
Configuration contains paths and settings. Use existing local Git and GitHub authentication for
credentials. The app runner loads this file and the checkout's [Git settings](#git-settings) once,
when the root runner starts. Apply a change at an idle runner replacement and verify that `status`
reports `config_status` `loaded`.

## App `delivery-kit.json`

Each app uses schema 1. See the [solo example](https://github.com/andornaut/delivery-kit/blob/main/examples/solo/delivery-kit.json)
or the [coordinated delivery example](https://github.com/andornaut/delivery-kit/blob/main/examples/delivery-kit.json).

- `app`: the app's Coordination Kit app ID, a lowercase letter or digit followed by up to 63
  lowercase letters, digits or hyphens. It must equal the app ID that `role list` reports for the
  checkout.
- `schedule`: `cron`, one standard 5-field cron expression of scheduled deliveries in the system
  time zone, such as `"0 * * * *"` for minute 00 of each hour. The fields are minute (0 to 59),
  hour (0 to 23), day of month (1 to 31), month (1 to 12) and day of week (0 to 7, where 0 and 7
  are Sunday). Each field takes numbers, `*`, ranges `a-b`, lists `a,b` and `/` steps on `*`
  or a range, such as `*/15` or `9-17/2`; names such as `JAN` or `MON`, `@` nicknames and a
  seconds field are rejected, as is an expression that matches no date. When both day fields are
  restricted (neither is `*`), a day matches if either matches. A local time that a daylight
  saving change skips does not run, and a matching minute of a repeated hour runs once. Apps of
  one root must not share a minute of the week on any date; `check` reports the first shared
  minute. The keys `minutes` and `departures` are rejected with a pointer to `schedule.cron`
  (`["00"]` becomes `"0 * * * *"`), and the key `timezone`, removed in Delivery Kit 15, is
  rejected as removed.
- `gate`: `image`, `install` and ordered `steps` (`name`, `run`). The image needs `sh`, `git`,
  `tar`, `ls` and `tail`. After a passing install, the optional-package check needs `node` if
  the supported npm lock lists optional packages. The install must leave every optional package
  expected for the container's platform and npm's effective omit, including flags in `install`
  ([gate container](runner.md#gate-container)). An empty `install` skips the install step. A
  command that assigns a secret-like variable inline (for example `TOKEN=x npm ci`) is rejected.
  Each step needs a unique name (a letter or digit, then up to 63 letters, digits, `_`, `.` or
  `-`). Steps run in list order and the first failure stops the gate. Cloudflare
  deliveries omit the exact step name `build` because GitHub builds the deployment artifact.
  They require at least one remaining local check. With deployment disabled, an empty list
  gates with no steps. For a new Cloudflare app, start with a type check and a small
  startup smoke suite in `gate.steps`. The coordinated example expects the app to supply the
  `typecheck` and `test:smoke` npm scripts. Use equivalent commands for other stacks
  and keep full lint, tests and the protected build in hosted CI.
- `resources`: `cpus` (integer 1 to 4) and `memoryMiB` (integer 6 to 8192) cap each gate
  container (`--cpus`, `--memory <memoryMiB>m`). `loadLimit` (a number 0 to 30) controls
  admission: a delivery starts only while the one-minute load average is below it, waiting up to
  15 minutes before it reports `blocked-load` ([Deliveries](runner.md#deliveries), step 4). A
  `loadLimit` of 0 blocks every delivery that reaches the load check.
- `ci`: `requiredNames` (a non-empty list of unique check names, each 1 to 128 characters without
  `|`, that must exist and pass for the exact pushed commit), `pollSeconds` (1 to 3600) and
  `timeoutSeconds` (1 to 86400). With a path-filtered workflow, include its classification job (for example `changes`), since a
  skipped required run counts as passing.
- `deploy`: `mode` is `cloudflare` or `none`. Cloudflare uses the
  [protected GitHub delivery workflow](cloudflare-delivery.md) on `main`. The optional
  `skipPattern` is a regular expression over the paths changed in the pushed range (the previous
  remote `main` to the pushed SHA, both sides of a rename). A push whose every changed path
  matches it skips deployment; an unknown range always deploys. Independently of `skipPattern`, a
  range that changes only `docs/` paths skips the gate and deployment when no deployment is
  pending ([Deliveries](runner.md#deliveries)).
- `reports`: `scheduledTicks` (a boolean) records a `scheduled-delivery-status` event at each
  scheduled minute. The removed `project`, `recipient` and `workerParents` keys are rejected as
  unknown. Give other message recipients with `--notify` on `run` or `start`
  ([Message recipients](commands.md#message-recipients)).

The keys `name` and `git`, removed in Delivery Kit 17, are rejected with a pointer to their
source. Event details use the display name that Coordination Kit `role list` reports for the app
(`apps.<id>.name` in `coordination-kit.json`, the app ID by default).

### Git settings

Delivery Kit reads the remote, the delivered branch and the GitHub repository from the app
checkout:

- The remote is the checkout's only remote (`git remote`).
- The delivered branch is the branch the remote's HEAD names
  (`refs/remotes/<remote>/HEAD`). Cloudflare delivery requires it to be `main`; `check` and
  deliveries that need a deployment reject other branches before a gate starts.
- The GitHub `owner/name` comes from the remote's configured URL (`remote.<remote>.url`, before
  any `insteadOf` rewrite): `git@github.com:OWNER/NAME`, `ssh://git@github.com/OWNER/NAME` or
  `https://github.com/OWNER/NAME`, each with an optional `.git` suffix.

`check` reports each problem, and the app runner does not start while one remains:

- `<checkout>: has no Git remote; delivery needs exactly one remote`, or
  `has Git remotes A, B; ...` for several. Remove the extra remotes.
- `<checkout>: remote <remote> has no HEAD; run git remote set-head <remote> --auto`.
- `<checkout>: remote <remote> URL is not a GitHub repository; use ...`. The message never
  includes the URL, which can hold credentials.
- `<checkout>: remote HEAD <branch>: hosted Cloudflare delivery requires refs/heads/main`.

### Standard CI profile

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
