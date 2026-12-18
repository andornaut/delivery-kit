# Upgrading

Installation, the upgrade steps for Delivery Kit 15, 16 and 17, and state that earlier releases
leave behind.

## Install and pin

The root runner uses the Delivery Kit installed at the Coordination Kit root; apps do not pin
it. Pin the release as a devDependency in the root and commit the manifest and lockfile. For [Delivery Kit 17.0.0](https://github.com/andornaut/delivery-kit/releases/tag/v17.0.0),
use Node.js 24.24.0 or later and install the release asset.

```bash
npm install --save-dev https://github.com/andornaut/delivery-kit/releases/download/v17.0.0/delivery-kit-17.0.0.tgz
```

Delivery Kit 17 requires Coordination Kit `>=20.3.0 <21.0.0` at the same root, installed in
`node_modules/@andornaut/coordination-kit/`, to list the apps and send delivery messages.
Commands that read the apps exit 1 with any other version.

### Upgrade order

Upgrade a root in a quiet window. Keep each app's bus and control state in place.

1. Stop the root runner with the installed release: `stop` waits until every app is idle.
2. Change the root's pin and lockfile and run `npm ci`, or repeat the
   [install without npm](#install-delivery-kit-without-npm) with the new version. Upgrade
   Coordination Kit in the same step when the new release requires it.
3. Apply the steps of each release section below that the upgrade passes, oldest first.
4. Run `check`, then `start` with the same `--notify` addresses.
5. Verify exactly one holder of each root lock with `status` (`runner.runner_lock_held`,
   `runner.loop_lock_held`, `runner.identity_status` `current`) and each app's locks in `apps`,
   then observe the next scheduled delivery.

### Install Delivery Kit without npm

From the Coordination Kit root, use Node.js 24.24.0 or later and keep `node_modules/` ignored. This example installs the [Delivery Kit 17.0.0 archive](https://github.com/andornaut/delivery-kit/releases/tag/v17.0.0)
and replaces any existing package directory; stop the root runner first when one is running
([Upgrade order](#upgrade-order)). Retain the version, SHA-256 and source commit as the install
pin.

```bash
(
  set -eu
  dk_version=17.0.0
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

Continue with [single-app setup](single-app.md#a-lone-repository) and
run the configuration check before starting the root runner.

## Upgrading to 17.0

Delivery Kit 17 takes the app's display name and Git settings from their sources, schedules
deliveries with a cron expression, runs the gate as the app's own commands on the host, replaces
the CI profile with built-in defaults and sends no scheduled ticks. It raises the Coordination Kit
minimum to 20.3, the first release whose `role list` reports each app's display name
([Install and pin](#install-and-pin)). It writes no migration.

- **Display name:** event details use the name Coordination Kit reports for the app
  (`apps.<id>.name` in `coordination-kit.json`, the app ID by default). `delivery-kit.json`
  `name` fails `check` with a pointer to Coordination Kit.
- **Git settings:** the remote is the checkout's only remote, the delivered branch is the branch
  its remote HEAD names and the GitHub repository comes from the remote's URL
  ([Git settings](../reference/configuration.md#git-settings)). `delivery-kit.json` `git`
  fails `check` as removed.
- **Schedule:** top-level `cron`, one 5-field cron expression in the system time zone, replaces
  `schedule` and its `minutes`; `schedule` fails `check` with a pointer to `cron`. `check`
  reports apps of one root that share any minute of the week, and the runner log line
  `bus: scheduled ...` shows the expression.
- **Load limit:** top-level `loadLimit` (optional, default 30) replaces `resources`, which fails
  `check` with a pointer to `loadLimit`.
- **Profile:** `profile` fails `check` with a pointer to the built-in defaults: `ci.pollSeconds`
  (60), `ci.timeoutSeconds` (1800) and `loadLimit` (30) apply when omitted. `ci.requiredNames`
  and `gate` have no default, and the hosted Cloudflare workflow reads `ci.requiredNames` from the
  admitted commit.
- **Gate:** `gate` is a list of shell commands, each run in order with `sh -c` in a detached
  worktree of the exact commit after source admission
  ([Gate](../reference/runner.md#gate)). Delivery Kit runs no container: the gate image,
  `install`, step names, the npm cache volume, the optional-package check and the Cloudflare
  `build` step rule are gone, and the commands provide any isolation. The gate sets no
  environment variables (`WORKERS_CI_COMMIT_SHA` is gone); a command reads the commit with
  `git rev-parse HEAD`. A `gate` object fails `check` with a pointer to the list. A failed
  command reports `blocked-full-gate` naming its step and command; `blocked-install` is gone.
  The runner no longer writes `resources.log`; the `bus: scheduled` line in `runner.log` names
  the next scheduled delivery.
- **Scheduled ticks:** the `scheduled-delivery-status` event is gone, and `delivery-kit.json`
  `reports` fails `check` with a pointer to `status`, which reports the delivery state.

Follow the [upgrade order](#upgrade-order): stop with the installed Delivery Kit 16, and install
the supported Coordination Kit with Delivery Kit 17. Before `check`:

1. Set `apps.<id>.name` in `coordination-kit.json` for each app whose display name differs from
   its app ID.
2. In each app's `delivery-kit.json`, delete `name`, `git`, `reports` and `profile`, and list
   `ci.requiredNames` explicitly (the `standard-ci` profile supplied `AI attributions`,
   `Changes`, `Lint` and `Test`). Replace `schedule` with top-level `cron`: `"schedule": { "minutes": ["00"] }` becomes `"cron": "0 * * * *"`,
   `["10"]` becomes `"10 * * * *"` and `["20"]` becomes `"20 * * * *"`. List several minutes in
   one field, such as `"0,30 * * * *"`. Replace `resources` with top-level `loadLimit`, or omit
   it for the default 30. Replace the `gate` object with a list of commands built from the
   app's existing targets, such as `["make lint", "make test"]`. A complete 17.0 file:

   ```json
   {
     "schema": 1,
     "app": "catalog",
     "cron": "0 * * * *",
     "gate": ["make lint", "make test"],
     "loadLimit": 24,
     "ci": { "requiredNames": ["AI attributions", "Changes", "Lint", "Test"] },
     "deploy": { "mode": "cloudflare", "skipPattern": "\\.md$" }
   }
   ```

3. Make sure each app checkout has exactly one remote, with a GitHub URL, and a remote HEAD:
   `git remote set-head origin --auto` sets it from the remote. The delivered branch is the one
   it names; Cloudflare delivery requires `main`.

After `start`, optionally delete what the Delivery Kit 16 gate container left: each app's npm
cache volume, named `delivery-kit-npm-<app-id>` (for example
`docker volume rm delivery-kit-npm-catalog`), the former `gate.image` images that nothing else
uses, and any leftover container labelled `delivery-kit-gate=<app-id>`.

## Upgrading to 16.0

Delivery Kit 16 changes the exit-code contract and some runner state. It writes no migration.

- **Exit codes:** a runtime error exits 1 without a usage hint; it formerly exited 2 with one. An
  unknown command or `help` topic is named on stderr and exits 2. `start` exits 3 when another
  root runner holds the root's locks, like `run`; it formerly exited 1. Callers that check
  Delivery Kit exit codes, such as Workspace Kit, must treat exit 1 as a runtime error.
- **Status:** `status` drops `drained`, which always equalled `idle`, and reports the
  `--notify` addresses as `runner.notify`. Read `idle` instead. A missing control record reports
  `migration_required: false`.
- **Runner record:** the root runner and each app runner keep one `runner.json` record in place
  of `runner.json` and `runner.identity.json`; Delivery Kit 16 removes `runner.identity.json`
  when it writes the record. See [State](../reference/state.md).
- **Control record:** an app with `delivery-kit.json` and no control record gets one created as
  `enabled` when the runner first claims it, so it delivers on its schedule. An invalid or
  unreadable record still blocks delivery.
- **Push intent:** the app runner records its intent in `push-intent.json` before each push and
  reconciles it at the next delivery, so a push that landed but was not recorded keeps its event and CI watch.
- **Failed deliveries:** an unexpected error in one delivery sends a new `blocked-departure` event
  for the app,
  and the app runner keeps its schedule.
- **Forbidden paths:** a refusal names the path, reports `blocked-gate` and is recorded
  against that SHA, which is not
  gated again until `main` moves. The secret-name filter matches secret files, not ordinary
  names such as `secret-room.ts`. The source identity library throws
  `ForbiddenTrackedPath`, a `SourceIdentityError` with `path`. `.env` and `.env.*` stay refused, except `.env.example`.
- **Node.js:** the `engines` floor is the pinned Node.js, 24.24.0.

Steps:

1. Stop the root runner with the installed Delivery Kit 15: `stop`.
2. Pin Delivery Kit 16 at the Coordination Kit root and run `npm ci` with Node.js 24.24.0 or
   later.
3. Run `pause APP --reason TEXT` for each app with `delivery-kit.json` and no control record
   that must not deliver yet.
4. Update callers for the exit codes and `status` fields above, then run `check` and `start`
   with the same `--notify` addresses.

## Upgrading to 15.0

Delivery Kit 15:

- addresses each app by its Coordination Kit app ID and takes the app's checkout from
  `coordination-kit role list`;
- runs every delivery app of a Coordination Kit root in one root runner;
- keeps its state in `<root>/.delivery-kit/`;
- has no workspace configuration or time zone setting;
- sends each delivery event as a Coordination Kit message instead of appending it to
  `bus/events.jsonl`;
- uses one delivery vocabulary.

It requires Coordination Kit 20 (`>=20.0.0 <21.0.0`) installed at the Coordination Kit root's
`node_modules/@andornaut/coordination-kit/`. See [Commands](../reference/commands.md),
[State](../reference/state.md) and [Delivery messages](../reference/runner.md#delivery-messages).

Delivery Kit 15 writes no migration. Move each root by hand while its runners are stopped:

1. Drain each runner with the installed Delivery Kit 14: `runner stop --app ID`.
2. Install Coordination Kit 20 and Delivery Kit 15 at the Coordination Kit root and run
   `npm ci`. Remove each app checkout's Delivery Kit runner pin; the runner never reads it. An
   app that imports `@andornaut/delivery-kit/build/source-identity` keeps a library-only pin,
   preferably on the same release. Confirm `role list` reports each app ID with its checkout
   path.
3. In each app's `delivery-kit.json`, add `"app"` (the app ID) and `"name"` (the display name
   from `apps.<id>.name`), and remove `schedule.timezone` if present: scheduled minutes use the
   system time zone, and the key fails `check` as removed. Rename `schedule.departures` to
   `schedule.minutes`, for example `"schedule": { "minutes": ["00"] }`. The old key fails
   `check`. Give
   the apps of one root distinct minutes.
4. Move each app's Delivery Kit 14 bus from `var/apps/<id>/bus` under the root to
   `.delivery-kit/apps/<id>/bus`, and ignore `.delivery-kit/` (or `/.*-kit/`) in the root
   repository. Delivery Kit 15 uses the moved control, request receipts, outbox and runner
   records unchanged and ignores bus files it no longer uses.
5. Delete `delivery-workspace.json`; steps 3 and 4 replace its app map, `timezone` and
   `appStateRoot`. Each app runner messages its own app. Give other recipients, such as the
   coordinator, with `--notify ADDR` on `start`
   ([Message recipients](../reference/commands.md#message-recipients)).
6. Run `check`, update every caller to the commands below, then start the root runner with
   `start`. One root runner replaces the per-app runners. Verify the root `runner.log` lists the
   delivery apps, each app's `runner.log` reports `messaging on` with the expected recipients,
   and `status` reports each moved `state` path, `outbox_pending` returning to 0 and
   `outbox_parked` at 0.

### Command changes

App commands take the app as their `APP` positional; `start`, `stop` and `run` act on the root
runner and take none. Every command takes the Coordination Kit root from `--root`,
`COORDINATION_KIT_ROOT` or the working directory. `DELIVERY_KIT_ROOT` is not read. The removed
forms exit 2 with standard usage; there are no aliases.

| Delivery Kit 14                                                   | Delivery Kit 15              |
| ----------------------------------------------------------------- | ---------------------------- |
| `status --app ID`                                                 | `status APP`                 |
| `status` (sole app) and `apps`                                    | `status`                     |
| `check-config [--app ID]`                                         | `check [APP]`                |
| `request --app ID --id SAFE_ID`                                   | `deliver APP --key KEY`      |
| `control --app ID --state paused --reason TEXT --requester ROLE`  | `pause APP --reason TEXT`    |
| `control --app ID --state enabled --reason TEXT --requester ROLE` | `resume APP [--reason TEXT]` |
| `runner start --app ID`                                           | `start [--notify ADDR]...`   |
| `runner stop --app ID [--timeout SECONDS]`                        | `stop [--timeout SECONDS]`   |
| `run --app ID`                                                    | `run [--notify ADDR]...`     |
| `runner --help`, `help runner`                                    | `help start`, `help stop`    |

- `status` reports the root runner and every delivery app, each with its absolute `config`,
  `repo` and `state` paths. Read `name` from the app's `delivery-kit.json`.
- `deliver` keys are 1 to 256 characters from `A-Z`, `a-z`, `0-9`, `.`, `_`, `:` and `-`. Any
  former `SAFE_ID` is a valid key. The same key returns the same receipt.
- `pause` and `resume` take no requester. The control record stores `requester` as null; a
  record written by Delivery Kit 14 keeps its requester until the next `pause` or `resume`.
  `resume` records the reason `resumed` when `--reason` is omitted.
- `start` spawns the running CLI as `run --root ROOT` with the same `--notify` values.
- Every command that agents and kits parse prints one JSON line on stdout; see
  [command output](../reference/commands.md#output). `check` formerly printed
  `delivery-kit: configuration accepted (IDS)` and now prints
  `{"schema": 1, "apps", "ok", "problems"}`, also when a problem exits 1. Problems are still
  repeated on stderr. `--version --json` prints `{"version": VERSION}`; `--version`, `help` and
  `run` stay text.

### Renamed fields, messages and wording

| Where                              | Delivery Kit 14            | Delivery Kit 15                 |
| ---------------------------------- | -------------------------- | ------------------------------- |
| `delivery-kit.json`                | `schedule.departures`      | `schedule.minutes`              |
| `status` `idle_blockers`           | `active_departure`         | `active_delivery`               |
| `status` `idle_blockers`           | `request_<state>:ID`       | `request_<state>:KEY`           |
| Message `type`                     | `scheduled-status`         | `scheduled-delivery-status`     |
| Delivery request receipt           | `id`, `departure_exit`     | `key`, `delivery_exit`          |
| Delivery request receipt file      | `requests/<id>.json`       | `requests/<sha256 of key>.json` |
| Request receipt `completion`       | `departure flow only; ...` | `delivery flow only; ...`       |
| Gate attempt receipt `association` | `{slot}`, `{requestId}`    | `{scheduledAt}`, `{requestKey}` |
| `scheduled-delivery-status` detail | `scheduled slot: ...`      | `scheduled delivery: ...`       |

Delivery Kit 15 reads Delivery Kit 14 request receipts, named `<id>.json` with `id` and
`departure_exit`, as the receipts for keys equal to their IDs; see
[delivery request receipts](../reference/state.md#delivery-request-receipts). Message event
details and `runner.log` lines say delivery instead of departure and scheduled minute or
delivery instead of slot, for example `bus: delivery held: ...`, `bus delivers main SHA` and
`delivered exact pushed SHA`. Update any consumer that matches on the old message type, idle
blocker, receipt fields or wording. The bus file names `departure.lock` and `active-departure`
are unchanged.

### Event log

The runner leaves `events.jsonl`, `events.cursor`, `events.quarantine.jsonl`,
rotated `events.<epoch>.jsonl` files and `events.imported-<epoch>/` archives
untouched and ignores them. Ingest any events a consumer still needs before the
upgrade, then remove the files when that consumer no longer reads them.
`status` drops the `events` and `reporter_blockers` fields and adds `outbox_pending` and
`outbox_parked`; an unmigrated `bus/events` outbox is listed in `idle_blockers`
([Earlier releases](#earlier-releases)). Pending and parked messages never hold back drain or
`stop`. A message that Coordination Kit refuses for good is parked and never retried
automatically; [Delivery messages](../reference/runner.md#delivery-messages) describes how to
retry it after fixing the cause, such as a `--notify` address. The `delivery.deployment` value
`disabled` comes from `last-deploy-disabled.sha`, so a push recorded before the upgrade reports
null until the next push.

## Earlier releases

Upgrade a release before 14.0 to 14.0 first. The
[Delivery Kit 14.0.0 upgrading guide](https://github.com/andornaut/delivery-kit/blob/v14.0.0/docs/guides/upgrading.md)
keeps the steps for 14.0 and each earlier release, including the one-time
[coordinated migration](https://github.com/andornaut/delivery-kit/blob/v14.0.0/docs/guides/domain-agnostic-migration.md)
for 13.0 and the removed command forms.

The runner still detects two kinds of state that those releases left behind:

- **Unmigrated 6.0 event outbox:** a `bus/events` directory keeps the app runner from starting,
  and `status` lists `events_legacy_outbox` in `idle_blockers`. Import and drain it with Delivery
  Kit 6.1.2 and a Coordination Kit CLI in `>=2.0.1 <3.0.0`, as
  [Upgrading to 8.0](https://github.com/andornaut/delivery-kit/blob/v14.0.0/docs/guides/upgrading.md#upgrading-to-80)
  describes.
- **Local upload record:** a pending deployment that a release before 10.0 staged for local
  upload, in `deploy-pending` or `deploy/prepared.json`, is never deployed. The runner emits
  `deploy_failure` and keeps the record and its inputs until the operator clears it. Clear it
  before upgrading, or clear it and fix forward with a new merge on the delivered branch.
