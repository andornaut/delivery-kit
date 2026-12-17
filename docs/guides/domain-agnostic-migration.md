# Migrate to domain-agnostic Delivery Kit

This one-time cutover applies to the upgrade to Delivery Kit 13.0. Delivery Kit 15 moves each
bus again, to `<root>/.delivery-kit/apps/<id>/bus` ([Upgrading to 15.0](upgrading.md#upgrading-to-150)).

Make this a one-time cutover across all apps served by the live coordinator.
Tech owns each app's source configuration and package pins. The coordinator owns
the live configuration, state migration and runner activation.

1. Stage the changes together. Use the canonical `apps` map in
   `coordination-kit.json` and use the same canonical app IDs throughout the
   Delivery Kit configuration. Replace `games-workspace` with `standard-ci`
   while keeping the profile values unchanged. Pin the hosted workflow ref and
   package versions to the qualified combination for the cutover. The hosted
   workflow uses `app` as its internal checkout directory. Update any
   consumer-supplied paths that explicitly refer to the old checkout location.
2. At the agreed boundary, verify that all affected runners are idle and all
   in-flight deliveries and queues are drained before stopping the existing
   writers. Take and verify a restorable snapshot of the delivery state,
   coordination journal, controls and locks. Record the current runner
   ownership, schedules and pause settings so they can be checked after the move.
3. With writers stopped, activate the staged workflow ref, package pins and
   profile at the same boundary as the config and state migration. Remove
   `appStateDir` and use `apps/<id>/bus` under the configured `appStateRoot`,
   which defaults to `.coordination-kit`. In Games Workspace, move each
   complete `var/games/<id>` tree to `var/apps/<id>` and migrate
   `.coordination-kit/game-dev` to `.coordination-kit/reviews` as part of the Coordination Kit conversion.
   Refuse destination collisions. A same-filesystem rename preserves the
   device and inode bound into ingest cursors. Verify cursor bindings before
   re-enabling writers.
4. Convert configured roles and companion state with the Coordination Kit and
   Workspace Kit migrations. Keep each `<app-id>/<role>` key and app ID. In
   Games Workspace, the canonical coordinator key is `games-workspace`.
   Replace the former coordinator key in reports, worker parents, and operator
   bindings together. Preserve identities, outcomes and permissions.
   Convert old identity fields to `appId` in live and rotated event logs.
   Preserve event IDs and line order. Translate the ingest cursor's consumed
   byte offset to the same line boundary and verify its file identity after
   any rewrite. Preserve earlier outcomes through the offline migration.
5. Before resuming departures, validate the installed versions, effective
   configuration, workflow ref and resolved bus paths. Compare the migrated
   state with the snapshot and verify the original ownership, schedules and
   controls. Start the existing runner for each app under its existing owner
   and confirm that it reads the migrated state before allowing delivery.
