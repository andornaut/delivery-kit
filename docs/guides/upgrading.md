# Upgrading

Installation, version-specific upgrade steps and removed command forms.

## Install and pin

The root runner uses the Delivery Kit installed at the Coordination Kit root; apps do not pin
it. Pin the release as a devDependency in the root and commit the manifest and lockfile. For [Delivery Kit 15.0.0](https://github.com/andornaut/delivery-kit/releases/tag/v15.0.0),
use Node.js 24.21.0 or later and install the release asset.

```bash
npm install --save-dev https://github.com/andornaut/delivery-kit/releases/download/v15.0.0/delivery-kit-15.0.0.tgz
```

Install Coordination Kit 20 at the same root. Delivery Kit 15 requires it to list the apps and
send delivery messages ([Upgrading to 15.0](#upgrading-to-150)).
For the 10.x bundle and historical ranges, see the [10.0 upgrade](#upgrading-to-100).

For a package upgrade, change the root's pin and lockfile, run `npm ci`, then replace the root
runner while every app is idle and drained. Keep each app's bus and control state in place.

### Install Delivery Kit without npm

From the Coordination Kit root, use Node.js 24.21.0 or later and keep `node_modules/` ignored. This example installs the [Delivery Kit 15.0.0 archive](https://github.com/andornaut/delivery-kit/releases/tag/v15.0.0)
into a fresh package directory. Retain the version, SHA-256 and source commit
as the install pin.

```bash
(
  set -eu
  dk_version=15.0.0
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
  mkdir -p "$(dirname "$dk_package")"
  mkdir "$dk_package"
  tar -xzf "$dk_archive" --strip-components=1 -C "$dk_package"
  node "$dk_package/dist/cli.js" --version
)
```

Continue with [single-app setup](single-app.md#a-lone-repository) and
run the configuration check before starting the root runner.

## Upgrading to 15.0

Delivery Kit 15 addresses each app by its Coordination Kit app ID, runs every delivery app of a
Coordination Kit root in one root runner, keeps its state in `<root>/.delivery-kit/`, has no
workspace configuration or time zone setting, sends each delivery event as a Coordination Kit
message instead of appending it to `bus/events.jsonl`, and uses one delivery vocabulary. It
requires Coordination Kit 20 (`>=20.0.0 <21.0.0`) installed at the Coordination Kit root's
`node_modules/@andornaut/coordination-kit/`, and takes each app's checkout from
`coordination-kit role list`. See [Commands](../reference/commands.md),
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
   `check` with `/schedule/departures: renamed to schedule.minutes in Delivery Kit 15`. Give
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
`status` drops the `events` and `reporter_blockers` fields, and adds `outbox_pending` and
`outbox_parked`. An unmigrated legacy `bus/events` outbox, which keeps its app runner from
starting, is listed in `idle_blockers` instead. Pending and parked messages never hold back drain
or `stop`. A message Coordination Kit refuses for good (exit 2 or 3, such as
`recipient-unregistered`) is parked in `bus/outbox/parked/` and never retried automatically. Fix
the cause, such as a `--notify` address, then move its body back into `outbox/` to retry; see
[Delivery messages](../reference/runner.md#delivery-messages). The
`delivery.deployment` value `disabled` now comes from
`last-deploy-disabled.sha`, so a push recorded before the upgrade reports null
until the next push.

## Upgrading to 14.0

Use this offline procedure at an approved migration boundary after DK14
integration. Pin the published 14.0.0 archive for this step.

1. Inventory each resolved repository and bus path, app ID, desired control
   revision and requester, outstanding request and CI/deployment receipts,
   and the event files and consumer cursor. Record the existing schedule.
2. Drain affected runners using the currently installed version. Verify idle
   and drained status, stop them with `runner stop --app ID` and confirm both
   singleton locks are free. Fence external consumers during the configuration
   switch.
3. Add `delivery-workspace.json` alongside any Coordination Kit configuration.
   Preserve app IDs and the exact bus paths. Set `appStateRoot` to `"var"` for
   canonical `var/apps/<id>/bus/`. Leave the bus and its control, locks, receipts,
   logs and cursor in place. Replace the adapter selector with the delivery
   workspace file and move reporting recipient and worker-parent settings
   into Coordination Kit. Keep `reports.scheduledTicks` in the app config and
   remove its old `project`, `recipient` and `workerParents` keys.
4. Validate the new config and installed source. Update callers to use
   `--app` for explicit selection, plain `status` for runner status and
   `run --app ID` for foreground execution. The former `--scope`,
   `--resources` and `runner run` forms are removed.
5. Start one resident per affected app under its existing control and schedule.
   Verify the selected source, current identity, both locks, unchanged control
   revision and the matching bus. Resume external ingest separately and verify
   cursor continuity. Delivery Kit continues local sampling and scheduled
   departures. Coordination Kit handles reviews on demand.
6. Use `control --app ID --state STATE --reason TEXT --requester ROLE` for
   approved control changes. Use the resident's normal schedule or an approved
   `request --app ID --id SAFE_ID` for one-offs. Do not perform manual departures.

DK14 never starts Coordination Kit. `status` drops `coordination_kit`,
`coordinator_cli`, `observer_adoption` and `observer_adoption_reason`, and the
`runner.started` detail drops `coordinationKitVersion` and `distSha256`.
Unconsumed events no longer hold back drain or `runner stop`.

## Upgrading to 13.0

Coordinate the [one-time app layout and profile migration](domain-agnostic-migration.md)
with the installed Coordination Kit and hosted workflow pins.

## Upgrading to 12.0

Delivery Kit 12 removes the packaged selected-admission entry. Upgrade any
launcher that imports it before adopting the new archive. If a workspace
was enrolled, preserve its historical receipts and reader and complete the
offline retirement before switching to ordinary dispatch. The CLI and adapter
refuse a remaining Delivery Kit admission pin.

Ordinary app-mode delivery supports stable Coordination Kit 13 and 14.
Qualify the exact launcher and companion packages together before replacing
an idle, drained runner.

## Upgrading to 11.0

Before adopting Delivery Kit 11 in a coordinated workspace, qualify the
[consumer adapter](https://github.com/andornaut/delivery-kit/blob/v11.0.0/docs/reference/configuration.md#optional-coordinated-adapter)
with its independent Coordination Kit pin. Preserve the existing bus paths,
review schedule and receipts. The prior runner can use its original configuration
and pin for rollback. A standalone workspace uses `delivery-workspace.json`.

Delivery Kit 11 removes systemd user-unit generation and control. If a resident
is managed by an existing unit, drain and retire that unit before installing the
new pin. Use `runner start --app APP_ID` from the authorized operator environment
to launch a detached resident and verify its identity and locks with `status`.

Update any imports of `@andornaut/delivery-kit/source-identity` to
`@andornaut/delivery-kit/build/source-identity` before upgrading. The canonical
path is also available in Delivery Kit 10.

Replace Delivery Kit `--game ID` arguments with `--app ID`. Read `appId`
from runner start and stop replies. The Coordination Kit subprocess still
uses the selector supported by the installed Coordination Kit version.

## Upgrading to 10.0

Delivery Kit 10.0 deploys with the Cloudflare CLI `cf` 1.0.0 instead of Wrangler. The
[protected workflow](../reference/cloudflare-delivery.md) validates and deploys the Cloudflare
Build Output v1 that the game's `build_command` writes. Delivery Kit 10.0 bundles Coordination
Kit 11.0.0, which renames `deploy.mode` `wrangler` to `cloudflare` with no alias, and accepts
installed coordinator CLIs below 12.0.0. The runner no longer uploads locally. It refuses a
legacy pending deploy record, in gate worktree or sealed payload form, with a `deploy_failure`
event and leaves the record and its inputs in place. The `deploy_retry` event type is removed,
and the gate copies out only its logs.

Each game Tech adopts in this order:

1. On the 9.x runner, drain or clear any legacy pending deploy record: let its retry complete
   or supersede it with a gated departure. Confirm that `status --app APP_ID` lists no
   `deploy_retry_pending` idle blocker.
2. In one commit, pin Delivery Kit 10.0.0 and set `deploy.mode` to `cloudflare` in
   `delivery-kit.json`. The bundled Coordination Kit 11 rejects `wrangler`, so neither change
   works alone. Run `npm ci` and replace the runner at its idle, drained boundary.
3. Adopt the Cloudflare build:
   - Build with `@cloudflare/vite-plugin` so that `build_command` writes a Build Output.
   - Move the `wrangler.jsonc` settings into a repository-root `cloudflare.config.ts`:
     `accountId`, the Worker name, `compatibilityDate`, `domains`, `workersDev`, `previewUrls`,
     `observability` and, for a Worker game, the `ASSETS` binding.
   - Pin `cf` 1.0.0 and the plugin to exact versions. Add `.cloudflare/` to `.gitignore`. Use
     `cf dev` for local preview.
   - Pin `.github/workflows/delivery-artifact.yml` to the 10.0.0 workflow commit. Set
     `worker_name`, set `build_output` when the build writes the Build Output somewhere other
     than `.cloudflare/output/v1`, and remove `output_directory` and `wrangler_config`.
4. Verify the first hosted delivery for the exact main SHA, including Build Output validation,
   the dry run, the production job and the receipt. Then delete `wrangler.jsonc` and the
   `wrangler` devDependency in a follow-up commit.

A game can keep its caller pinned to the 9.x workflow commit until its Cloudflare build is
ready, because the runner matches the hosted workflow only by job names.

game-coordinator moves its Coordination Kit pin to 11.0.0 only after every runner runs Delivery
Kit 10. A 9.x runner reports an 11.x CLI out of range and defers reviews and event delivery.

## Pending local deployments from 8.x

Delivery Kit 10.0 refuses legacy pending records. Complete or supersede them on a 9.x runner
before upgrading to 10.0.

On 9.x, replace the runner at its existing idle, drained boundary. Leave any legacy
pending record and its gate worktree in place. The 9.x runner can complete
that retry without restaging the inputs. Delivery Kit 8.10 records a
prepared digest before push and a pending record after push.

Finish or supersede any new-format prepared or pending deployment through
the qualified runner before installing an older reader. Do not edit the
binding or recreate the payload from a later build.

## Upgrade to CI-built deployments

GitHub Actions builds and deploys the exact admitted main commit for every
Cloudflare delivery. Follow the [protected workflow contract](../reference/cloudflare-delivery.md)
and upgrade producer-first:

1. Add the shared workflow caller to each app at
   `.github/workflows/delivery-artifact.yml`. Pin the reusable workflow to
   the same verified Delivery Kit release source. Keep the app's build
   command, Build Output and deploy configuration in app source. Map only
   the named `CLOUDFLARE_API_TOKEN` secret explicitly in the caller.
2. Protect `refs/tags/delivery-kit-admitted/*` so that only the delivery
   identity can create admission refs. Protect the production environment
   for main and keep Cloudflare credentials in its environment secrets.
   The existing runner authentication needs permission to fast-forward main,
   create the admission ref in the same push and read the workflow jobs.
3. Qualify the workflow and exact required check identities before upgrading
   a runner. A push from an older runner has no admission ref and the new
   workflow leaves it alone. A Cloudflare departure from the new runner needs
   the admitted workflow, expected checks and production settings.
4. Install the verified package at the coordinator and at each app's
   normal idle singleton cutover. Preserve controls, locks, pending records
   and schedules. Check the first ordinary departure for the exact main SHA,
   admission ref, GitHub build, production job and receipt.

Local gates run their configured pre-push checks. Keep production compilation
in the gate step named `build` so that a Cloudflare departure can omit it. The
host retains gate logs and deployment receipts. A schema-2 pending record
requires a hosted-capable runner.

## Opt in to app mode

A workspace can keep its legacy `games` map and existing operation rules. To adopt
`apps` in place, use an app-compatible Delivery Kit release and Coordination Kit 7.8.0
or later within the supported range. Qualify the exact pins and supervisor in an isolated
copy before the workspace owner changes the live configuration.

1. Adopt the compatible Coordination Kit reader first, with the legacy configuration.
   Verify the existing runner can ingest events and deliver the scheduled review.
2. In the staged `config.json`, replace `games` with `apps`, expand each role to its exact
   current registry key, set `"appStateDir": "games"` and declare explicit grants for the
   active owners. Keep app IDs, repository paths, registry bindings and `busOwner` keys,
   report recipients, route, schedules and store authority. The existing
   `var/games/<id>/bus/` and `var/game-dev/` stay in place with controls, requests,
   locks, CI watches, deploy receipts, event logs and cursors.
3. Qualify the exact app pins and authentic resident environment using the staged layout.
   Check that both selectors resolve the original bus, a caller without authority leaves
   state untouched, the registered owner can start through the intended supervisor, and
   review and ingest accept the app wire and existing legacy records. Verify slot and event
   deduplication, control state and departure continuity.
4. At the agreed idle, drained boundary, stop the old runner with its existing configuration.
   Adopt the qualified configuration and pins, then start one runner per app. Check singleton
   identity, control, event drain and observer adoption. Verify a genuine scheduled review and
   departure on the existing cadence.

For rollback, stop the app-mode runner while idle and drained, restore the previous
`games` config, Delivery Kit pins and supervisor settings as qualified. Preserve controls,
cursor positions and all runtime files in place. Keep the compatible Coordination Kit reader
while surviving logs or receipts can contain `appId`. Restore an older reader only after
qualifying it against every surviving record it can read, including unrotated and rotated
logs. Draining the cursor alone leaves those records in place. Check reader and resident
startup on the rollback pins before the cutover.

## Move the workspace reader to Coordination Kit 10

Delivery Kit 8.9 bundles Coordination Kit 10.1.0 and accepts installed
Coordination Kit below 11.0.0. Coordination Kit 10 changes only filesystem
compaction and its policy events. The review brief, event ingest,
`review deliver` results and reservation file format are unchanged.

1. Keep the current Coordination Kit reader installed while replacing each
   Delivery Kit resident at its idle, drained singleton boundary. Verify the
   exact pin, effective controls, event ingestion and scheduled review route.
2. After every resident runs Delivery Kit 8.9, follow the
   [Coordination Kit 10 upgrade notes](https://github.com/andornaut/coordination-kit/blob/v10.1.0/docs/guides/upgrading.md#coordination-kit-100)
   to move the workspace reader to 10.1.0. An older resident reports a 10.x
   CLI out of range and defers reviews and event delivery.
3. Verify the first genuine scheduled review and the next ordinary departure
   for each app.

## Move the workspace reader to Coordination Kit 9

Delivery Kit 8.8 bundles Coordination Kit 9.0.0 and uses its `--app` subprocess
contract with installed Coordination Kit 7.8.0 or later within the supported
range. It retains `--game` for older supported readers in legacy workspaces.

1. Keep the current Coordination Kit reader installed while replacing each
   Delivery Kit resident at its idle, drained singleton boundary. Verify the
   exact pin, effective controls, event ingestion and scheduled review route.
2. After all readers and writers qualify, follow the
   [Coordination Kit 9 migration](https://github.com/andornaut/coordination-kit/blob/v9.0.0/docs/guides/upgrading.md).
   Keep `appStateRoot: "var"` to retain existing per-app bus paths. Set
   `appStateDir: "games"` if switching to an `apps` map while retaining
   `var/games/<id>/bus/`. Preserve the original role bindings, owner grants,
   route, schedules, controls, event history and cursors.
3. Verify the first genuine scheduled review and the next ordinary departure
   for each app. Check cursor continuity, deduplication and exact-SHA delivery
   evidence where applicable.

## Move the workspace reader to Coordination Kit 8

Delivery Kit 8.7 bundles Coordination Kit 8.0.0 and accepts the existing
7.8.0 reader through the same review and event contracts. Delivery Kit 8.6.0
and older residents defer review and event delivery with a Coordination Kit
8 CLI. Replace those residents while the workspace still runs its qualified
7.x reader.

1. With the old reader still installed, verify each app's exact new package
   and resident identity at its idle, drained singleton boundary. Confirm
   event ingestion and the configured review route.
2. Once all resident readers and writers are compatible, switch the workspace
   CLI and file-store authority under the Coordination Kit cutover procedure.
   Preserve the registry, route, schedules, delivery controls and bus paths.
3. Verify the first genuine scheduled review and the next ordinary departure
   for each app. Check exact-SHA gate, push, CI, deploy and COMPLETE evidence
   where applicable, as well as event cursor continuity and deduplication.

## Upgrading to 8.5

8.5 keeps the bundled Coordination Kit at 3.4.4 and accepts coordinator CLIs in
`>=3.0.0 <8.0.0`. For a gate with an install command and a supported npm lock containing
optional packages, the image now needs `node` to verify the expected packages after install.
A missing expected package blocks the gate as infrastructure, so a later departure can retry the
same commit. See [Gate container](../reference/runner.md#gate-container) for platform and omit handling.

## Upgrading to 8.4

8.4 accepts coordinator CLIs in `>=3.0.0 <8.0.0` and keeps the bundled
coordination-kit pin. For the 7.0 cutover, first replace each idle, drained
runner with 8.4 while the coordinator CLI is still on 6.x. Verify the runner
pin, observer status, event ingest and a scheduled review. Then move the
coordinator CLI to 7.0 and verify those seams again.

## Upgrading to 8.3

8.3 accepts coordinator CLIs in `>=3.0.0 <7.0.0` and retains the bundled
validator pin. For a 6.0 cutover, first replace each idle, drained runner with
8.3 while the coordinator CLI is still on 5.x. Verify the new runner pin,
observer status, event ingest and a scheduled review. Then move the coordinator
CLI to 6.0 and verify those seams again.

## Upgrading to 8.2

8.2 accepts coordinator CLIs in `>=3.0.0 <6.0.0` and retains the bundled
validator pin. For a 5.0 cutover, first qualify and replace each idle, drained
runner on the current 4.x coordinator CLI. Verify the new runner pin, observer
status, event ingest and a scheduled review before moving the coordinator CLI
to 5.0. Then verify those seams again on the current checkpoint. Upgrade all
readers and writers before selecting a later checkpoint that requires 5.0.

## Upgrading to 8.1

Delivery Kit 8.1 accepts an omitted `reports.project` and uses the coordinator game name
for event text. A supplied field must still equal that name. Install the new package and
qualify each reader before dropping the old field. Keep the field while any deployed or
rollback reader still requires it. To roll back to a pin that requires it, first restore
the equal field in the game configuration.

The coordinator CLI range stays `>=3.0.0 <5.0.0`. Existing cadence, controls and schema-1
events persist across the idle and drained runner replacement.

## Upgrading to 8.0

8.0 accepts coordinator CLIs in `>=3.0.0 <5.0.0`. For the 4.x cutover, qualify and replace
each idle, drained game runner on the current 3.4.4 coordinator first. Confirm each runner
reports the expected pin and supports its coordinator CLI. Then upgrade the coordinator to 4.0.2
and verify both schema-1 runner seams at the existing scheduled boundaries. Keep the existing
game configuration fields during the transition.

Removed command names now print standard CLI usage and exit 2. Removed options fail normal
argument validation. Update callers using the [removed command forms](#removed-command-forms).

Before starting 8.0, check `status --game GAME_ID` for the `events_legacy_outbox` reporter
blocker. If present, use Delivery Kit 6.1.2 with a coordinator CLI in `>=2.0.1 <3.0.0` to import
and drain the outbox. Follow the [6.1.2 upgrade procedure](https://github.com/andornaut/delivery-kit/blob/v6.1.2/docs/upgrading.md#upgrading-to-61)
during an idle replacement window. The bridge imports the unsent records, preserves the
original outbox at `bus/events.imported-<epoch>/` and carries forward the completion state.
With 6.1.2 still running, confirm `coordinator_cli.supported` and `events.drained` are both
`true` and `events_legacy_outbox` is absent. Then proceed with the idle, drained replacement
and the compatible 3.x coordinator CLI.

8.0 refuses to start while `bus/events` exists, before repairing the JSONL tail or writing
runner state. It continues to read schema-1 event logs, including records imported by earlier
releases, and uses the existing ingest cursor.

## Upgrading to 7.1

Install Coordination Kit 3.1.0 at the coordinator before replacing runners with Delivery Kit
7.1.0. It retains capture events without a standalone notice, reports actionable failures,
and sends one routine COMPLETE for a successful departure. Pin the new package and replace
each runner while idle and drained. The event schema, cursor, controls and schedule stay the
same. See [capture evidence](../reference/runner.md#message-body).

## Upgrading to 7.0

7.0.0 reads no coordination-kit work protocol state. It accepts results only from a coordinator
CLI inside `>=3.0.0 <4.0.0` and derives `observer_adoption` from the runner's own
`runner.started` record ([Observer adoption](../reference/runner.md#observer-adoption)). The event log schema,
cursor, rotation, the 6.0 outbox import and the COMPLETE rules are unchanged, so a 6.0 runner can
also move straight to 7.0.

Swap the root and the runners in one window, after the games' departures and outside a wake
minute:

1. Each game pins delivery-kit 7.0.0, commits the lockfile integrity and runs `npm ci`; the
   running 6.1 runner keeps its loaded code and logs a pin mismatch:

   ```json
   "devDependencies": {
     "@andornaut/delivery-kit": "https://github.com/andornaut/delivery-kit/releases/download/v7.0.0/delivery-kit-7.0.0.tgz"
   }
   ```

2. Each game runs `runner stop --game GAME_ID` from its new install. It waits until the 6.1
   runner is idle and drained, which the 2.x root can still ingest, then stops it through its
   active unit or by `SIGTERM`.
3. game-coordinator pins coordination-kit 3.x at the root and runs `npm ci`.
4. Each game runs `runner start --game GAME_ID`.
5. Confirm with `status --game GAME_ID` that `coordinator_cli.supported` is `true`, that
   `events.drained` becomes `true` once the first ingest runs, and that `observer_adoption` is
   `current`.

A 6.1 runner on a 3.0 root, and a 7.0 runner on a 2.x root, still start, depart and append
events, but defer every review and event ingest with `cli-version` until the other side is
swapped. Events stay in `events.jsonl` and are ingested once both match.

- Commands: `runner stop --game ID [--timeout SECONDS]` waits until the runner is idle and
  drained, then stops it through its active unit or by `SIGTERM`; `runner start --game ID`
  starts one runner through the unit, or detached without one
  ([Supervision](../reference/runner.md#supervision)). Both read only the bus status files, so they also stop
  and start a 6.1 runner.
- Status: `observer_adoption` is `current` when the latest `runner.started` carries the running
  token, the cursor shows that line ingested and the last seen coordinator CLI is in range;
  `stale` when that token differs; otherwise `unknown`. `observer_adoption_reason` is null only
  for `current` and is one of `runner_not_current`, `log_unreadable`, `no_runner_started`,
  `token_differs`, `cli_unseen`, `cli_out_of_range` or `not_ingested`. The 6.x reasons
  `protocol_inactive`, `protocol_unavailable`, `registry_unavailable`, `adoption_absent` and
  `adoption_unreadable` are gone, and registry `operations.<game>.lastAdoption` and owner
  attestation are no longer read.
- Events: the runner no longer emits `resident-identity-changed`. `runner.started`, appended on
  every start with the identity token, replaces it. A `resident-identity-changed` event from a
  6.0 outbox still imports with kind `runner` and a null status.
  A passed gate appends `gate_passed` (kind `gate`, status `ok`) before the push, so a gated
  departure completes, as from 6.1.2.
- Pins: delivery-kit 7.0.0 bundles coordination-kit 3.0.0 (`COORDINATION_KIT_RANGE`
  `>=2.0.1 <4.0.0`); the bundle uses only `build/registry`, `build/review` and `build/shared`,
  which 3.0 keeps, so a later bundle move to 3.x is a pin change only.
- Rollback: restore the coordination-kit 2.x pin at the root and the delivery-kit 6.1.2 pins in
  the games together, run `npm ci` in each, and replace the runners while idle (`runner stop`
  from the 7.0 install before its `npm ci`, then start the 6.1 runner as before). The event log
  formats are the same, so the 6.1 runners continue from the same `events.jsonl` and cursor.

## Upgrading to 6.1

6.1.0 replaces the in-process event outbox with a per-game append-only event log,
`bus/events.jsonl`, that the runner alone writes, and asks the coordinator CLI to
`events ingest` it instead of `events flush` ([Event log](../reference/runner.md#message-body)). The runner no
longer tracks `<sha>.state` or emits `complete`: COMPLETE is a coordination-kit projection.
Commands, options and exit codes are unchanged.

1. game-coordinator installs coordination-kit 2.0.1 or later (inside `>=2.0.1 <3.0.0`) and runs
   `npm ci` before any 6.1 runner starts. A 6.1 runner on an older root, 2.0.0 included, still
   starts, departs and appends events, but defers every review and event ingest with
   `cli-version`.
2. Each game pins delivery-kit 6.1.2, commits the lockfile integrity, runs `npm ci` and replaces
   its runner while idle, after its own departure and outside a wake minute:

   ```json
   "devDependencies": {
     "@andornaut/delivery-kit": "https://github.com/andornaut/delivery-kit/releases/download/v6.1.2/delivery-kit-6.1.2.tgz"
   }
   ```

   At that first start, before its loop, the runner imports the unsent `bus/events/*.json`
   outbox files into `events.jsonl` in creation order and renames `bus/events` to
   `bus/events.imported-<epoch>`; the `<sha>.state` files stay there. A last push that has not
   completed gets a `push` line, so its COMPLETE still forms. The import repeats safely if
   interrupted.

3. Confirm with `status --game GAME_ID` that `coordinator_cli.supported` is `true`, that
   `reporter_blockers` holds no `events_legacy_outbox`, and that `events.drained` becomes `true`
   once the first ingest runs.

- Output: a `nothing-due` review now logs `bus: scheduled review SLOT: skipped nothing-due:
DETAIL`, one line per due slot on every runner, where 6.0 printed nothing. The ingest logs
  `bus: event ingest deferred|failed`; the `held` line is gone. Each
  appended event's `detail` keeps the text the 6.0 outbox delivered.
- Status: `status --game` adds `events {file, size, cursorOffset, rotated, torn, drained}`;
  `reporter_blockers` replaces `unsent_events:N` and `event_flush_running` with the event log
  blockers in [Command semantics](../reference/commands.md#command-semantics).
- State: the bus gains `events.jsonl`, `events.cursor`, `events.quarantine.jsonl`,
  `events.<epoch>.jsonl`, `events.imported-<epoch>/` and `last-complete.sha`
  ([State](../reference/state.md)).
- Events: a push under `deploy.mode` `none` now appends `deploy_disabled`. From 6.1.2, a passed
  gate appends `gate_passed` (kind `gate`, status `ok`) before the push, so a gated departure
  completes; 6.1.0 and 6.1.1 complete only docs-only pushes. A coordinator CLI from 2.1.2 stores
  `gate_passed` without a role message; 2.0.1 to 2.1.1 deliver it as one.
- Pins: delivery-kit 6.1.2 bundles coordination-kit 2.1.2 for its utilities
  (`COORDINATION_KIT_RANGE` `>=2.0.0 <3.0.0`); the coordinator CLI range is `>=2.0.1 <3.0.0`,
  because a 2.0.0 ingest quarantines the runner's lines with a null `status`.
- Rollback: run `coordination-kit events ingest --game GAME_ID` once with the 2.0 CLI to drain
  `events.jsonl`, confirm `events.drained`, then restore the 6.0.0 pin and lockfile, run `npm ci`
  and start the 6.0 runner while idle. The 2.0 CLI keeps `events flush` working on the 6.0
  outbox, so the root keeps coordination-kit 2.0.

## Upgrading to 6.0

6.0.0 stops bundling scheduled review delivery and event delivery. The runner spawns the
coordinator root's `coordination-kit review deliver` and `events flush` instead
([Coordinator CLI seam](https://github.com/andornaut/delivery-kit/blob/v6.0.0/docs/runner.md#coordinator-cli-seam)). State formats do not change, events are
still recorded in-process, and delivery-kit's commands, options and exit codes are unchanged.

1. game-coordinator installs coordination-kit 1.2.0 or later (inside `>=1.2.0 <2.0.0`) before any
   6.0 runner starts, then runs `npm ci`:

   ```json
   "devDependencies": {
     "@andornaut/coordination-kit": "https://github.com/andornaut/coordination-kit/releases/download/v1.2.0/coordination-kit-1.2.0.tgz"
   }
   ```

   A 6.0 runner on a root without it still starts and departs, but defers every review and event
   flush with `cli-unavailable` or `cli-version`.

2. Each game pins delivery-kit 6.0.0, commits the lockfile integrity, runs `npm ci` and replaces
   its runner while idle, after its own departure and outside a wake minute:

   ```json
   "devDependencies": {
     "@andornaut/delivery-kit": "https://github.com/andornaut/delivery-kit/releases/download/v6.0.0/delivery-kit-6.0.0.tgz"
   }
   ```

3. Confirm with `status --game GAME_ID` that `coordinator_cli.supported` is `true` once the first
   seam result arrives, and that `runner.log` shows the next slot's review line.

- Pins: delivery-kit 6.0.0 bundles coordination-kit 1.2.0 for its utilities
  (`COORDINATION_KIT_RANGE` `>=1.0.1 <2.0.0`), the same release the coordinator root installs; the
  coordinator CLI range is separate.
- Output: a delivered review reads `bus: scheduled review SLOT: DETAIL`, where `DETAIL` is the
  CLI's free text, not a JSON object. A deferral reads `bus: review deferred: REASON: DETAIL`, a skip other than `nothing-due`
  reads `bus: scheduled review SLOT: skipped REASON: DETAIL`, and the event flush logs
  `bus: event flush deferred|held|failed`. Update any parser that read JSON after the slot.
- Status: `status --game` adds `coordinator_cli`; every other field is unchanged.
- The state directory gains `bus/seam.json`, written only by the runner.
- Rollback: restore the 5.0.2 pin and lockfile in the game, run `npm ci` and replace the runner
  while idle. A 5.0.2 runner delivers with its bundled coordination-kit and ignores the root's
  install, so the root may keep coordination-kit 1.2.

## Upgrading to 5.0

5.0.0 moves the coordination commands, libraries and docs to `@andornaut/coordination-kit` and
keeps the game operations: `run`, `runner unit`, `status`, `control`, `check-config` and
`request`. State does not move: both kits read and write the `var/` layout and byte formats of
4.7.0.

- Pins: a game pins only delivery-kit, which bundles coordination-kit; delivery-kit 5 bundles
  coordination-kit 1.x; 5.0.2 supports `>=1.0.1 <2.0.0` ([Runner record](../reference/runner.md#runner-record)).
  game-coordinator pins coordination-kit directly for the roles' CLI and the channel MCP server,
  beside its delivery-kit pin for `check-config` and `status`. The two installs exchange data only
  through the on-disk formats, which stay compatible within coordination-kit 1.x. Pin each release
  asset as a devDependency, commit the lockfile integrity, run `npm ci`, then replace the runner
  while idle:

  ```json
  "devDependencies": {
    "@andornaut/delivery-kit": "https://github.com/andornaut/delivery-kit/releases/download/v5.0.2/delivery-kit-5.0.2.tgz"
  }
  ```

  game-coordinator adds:

  ```json
  "devDependencies": {
    "@andornaut/coordination-kit": "https://github.com/andornaut/coordination-kit/releases/download/v1.0.2/coordination-kit-1.0.2.tgz"
  }
  ```

  From 5.0.0 to 5.0.1, a game only reinstalls delivery-kit 5.0.1, which bundles
  coordination-kit 1.0.1. game-coordinator's coordination-kit pin may stay on any 1.0.x release:
  1.0.1 changes only tests and docs, so its runtime, CLI, exports and formats match 1.0.0.

- Commands: each moved command keeps its options, JSON output and exit codes under
  `coordination-kit`. delivery-kit 5 refuses the old form with exit 2 and a one-line hint naming
  the new one. Update scripts and agent instructions:

  | delivery-kit 4.x command                           | coordination-kit 1.x command            |
  | -------------------------------------------------- | --------------------------------------- |
  | `delivery-kit inbox snapshot`                      | `coordination-kit inbox snapshot`       |
  | `delivery-kit inbox ack`                           | `coordination-kit inbox ack`            |
  | `delivery-kit message send`                        | `coordination-kit message send`         |
  | `delivery-kit message dispatch`                    | `coordination-kit message dispatch`     |
  | `delivery-kit message status`                      | `coordination-kit message status`       |
  | `delivery-kit message reconcile`                   | `coordination-kit message reconcile`    |
  | `delivery-kit message retire-spool`                | `coordination-kit message retire-spool` |
  | `delivery-kit ledger intake`                       | `coordination-kit ledger intake`        |
  | `delivery-kit ledger apply`                        | `coordination-kit ledger apply`         |
  | `delivery-kit ledger show`                         | `coordination-kit ledger show`          |
  | `delivery-kit ledger report`                       | `coordination-kit ledger report`        |
  | `delivery-kit ledger history`                      | `coordination-kit ledger history`       |
  | `delivery-kit ledger coverage`                     | `coordination-kit ledger coverage`      |
  | `delivery-kit ledger reconcile`                    | `coordination-kit ledger reconcile`     |
  | `delivery-kit ledger boundary`                     | `coordination-kit ledger boundary`      |
  | `delivery-kit harness doctor`                      | `coordination-kit harness doctor`       |
  | `delivery-kit harness ready`                       | `coordination-kit harness ready`        |
  | `delivery-kit harness select`                      | `coordination-kit harness select`       |
  | `delivery-kit claude ready`                        | `coordination-kit claude ready`         |
  | `delivery-kit claude channel`                      | `coordination-kit claude channel`       |
  | `delivery-kit codex ready`                         | `coordination-kit codex ready`          |
  | `delivery-kit protocol VERB` (every protocol verb) | `coordination-kit protocol VERB`        |

- Channel MCP configuration: run `coordination-kit ... claude channel` in place of
  `delivery-kit ... claude channel`. The server still identifies itself as
  `delivery-kit-channel`, so an existing server key needs no change.
- Root: delivery-kit resolves `--root`, then `DELIVERY_KIT_ROOT`. coordination-kit also accepts
  both and prefers a nonempty `COORDINATION_KIT_ROOT`.
- Library imports: delivery-kit no longer exports `/build/registry`, `/build/transport`,
  `/build/accounting` or `/build/protocol`, nor their unprefixed aliases `/registry`,
  `/transport`, `/accounting` and `/protocol`, under `@andornaut/delivery-kit`. Import the same
  symbols from `@andornaut/coordination-kit/build/registry`, `/build/transport`,
  `/build/accounting` and `/build/protocol`; coordination-kit has no unprefixed aliases.
  `@andornaut/delivery-kit/build/source-identity` and its alias are unchanged.

## Upgrading to 4.7

`run --game` now exits 3, not 1, when another runner holds `runner.lock` or `loop.lock`.
Invalid configuration still exits 1. Scripts that treat 1 as "already running" must check 3.

## Upgrading to 4.0

Version 4.0 requires an explicit `resources.memoryMiB` in every game configuration, including
configurations created with 3.x. The value must be an integer from 6 through 8192 because
[Docker requires at least 6 MiB](https://docs.docker.com/engine/containers/resource_constraints/#limit-a-containers-access-to-memory).
Missing or invalid values fail configuration validation before a gate container starts.
There is no default or automatic configuration rewrite. The 3.x validators reject the new field,
so the owning Tech must coordinate the configuration and package pin changes in a controlled
idle adoption. Do not edit the live configuration early. Preserve delivery controls, locks,
reports and departure cadence during adoption.

## Upgrading to 3.0

3.0.0 removes duties and the route's `monitor` field. A game's scheduled review goes to the role
its `delivery-kit.json` names as `reports.recipient`, the same role that receives its events.
A 2.x reader cannot use a schema 2 route or resolve a duty after the edits, so every pin (each
game and game-coordinator) moves to 3.0.0 in the same idle replacement window.

- `var/registry.json`: remove `duties` from every role, and replace each duty name with the role
  key that held it, in `operations.<game>.busOwner` and anywhere else a role is named. A role that
  still has `duties` fails validation with this edit. The registry schema stays 1.
- `var/route.json`: remove `monitor` and set `schema` to 2. The host game's `reports.recipient`
  receives the review. A schema 1 route defers every review and is reported by `check-config`.
- Each `delivery-kit.json`: `reports.recipient` and `reports.workerParents` name registered role
  keys (for example `game-coordinator`), never a duty.
- Channel MCP configuration: replace `--monitor UUID` with `--conversation UUID`, or omit it to
  serve the selected games' `reports.recipient`. The example server key is `delivery-kit-channel`.
- Scripts and instructions: `inbox snapshot` and `inbox ack` replace `monitor snapshot` and
  `monitor ack`, with the same options. Role arguments (`--requester`, `--role`, `--recipient`,
  `--parent`) take role keys, not duties.
- Output: runner lines read `bus: scheduled review SLOT:` and `bus: review deferred:`; slot and
  health fields are `review_status`, `review_reason` and `recipient_session_status`, slot receipts
  carry `recipient`, and the health event kind is `review-stuck`. Claude review briefs are spooled
  with kind `review`; an entry a 2.x runner spooled is still delivered. Inbox state changes
  serialize on `unblock/inbox.lock`.
- Registry module: `AmbiguousRole` is removed, `resolveRole` accepts only registered role keys, and
  `Layout.monitorDir` is `Layout.reviewDir`.

## Removed command forms

From 8.0, removed commands exit 2 with standard usage. An unknown option on a supported
command exits 2 with a diagnostic. Commands that share the game argument parser also print
command usage.

| Removed form                                                                       | Removed in | Replacement or migration                                                     |
| ---------------------------------------------------------------------------------- | ---------- | ---------------------------------------------------------------------------- |
| `channel ...`                                                                      | 2.0.0      | `coordination-kit claude channel ...`                                        |
| `monitor-snapshot ...`                                                             | 2.0.0      | `coordination-kit inbox snapshot ...`                                        |
| `monitor-ack ...`                                                                  | 2.0.0      | `coordination-kit inbox ack ...`                                             |
| `resource-report --game ID`                                                        | 2.0.0      | `status --game ID --resources`                                               |
| `status --harness claude`                                                          | 2.0.0      | `coordination-kit claude ready`                                              |
| `status --harness codex`                                                           | 2.0.0      | `coordination-kit codex ready`                                               |
| `request --game ID --request-id ID`                                                | 2.0.0      | `request --game ID --id ID`                                                  |
| `migrate ...`, `migrate --remove-legacy`                                           | 2.0.0      | removed; upgrade 0.9.x through 1.0.3                                         |
| `monitor snapshot ...`                                                             | 3.0.0      | `coordination-kit inbox snapshot ...`                                        |
| `monitor ack ...`                                                                  | 3.0.0      | `coordination-kit inbox ack ...`                                             |
| `claude channel --monitor UUID`                                                    | 3.0.0      | `coordination-kit claude channel --conversation UUID`                        |
| `inbox`, `message`, `ledger`, `harness`, `protocol`, `claude` and `codex` commands | 5.0.0      | `coordination-kit GROUP VERB ...` (see [Upgrading to 5.0](#upgrading-to-50)) |

For supported forms, see the [current Coordination Kit commands](https://github.com/andornaut/coordination-kit/blob/main/docs/reference/commands.md).
