# Migrate to domain-agnostic Delivery Kit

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
   profile at the same boundary as the config and state migration. Resolve
   `stateRoot` and `appStateDir` from the active configuration and use
   `apps/<id>/bus` beneath `stateRoot` for each app's bus. In Games Workspace,
   migrate the existing app state under `var/games` to the new `apps` layout
   only after the idle and drain checks above. Preserve the journal, control
   state and lock protections. Use only the canonical profile, app IDs and
   paths after the cutover. Keep a single runtime.
4. Before resuming departures, validate the installed versions, effective
   configuration, workflow ref and resolved bus paths. Compare the migrated
   state with the snapshot and verify the original ownership, schedules and
   controls. Start the existing runner for each app under its existing owner
   and confirm that it reads the migrated state before allowing delivery.
