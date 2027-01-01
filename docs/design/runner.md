# Runner

One process runs all delivery projects in a workspace. The workspace lock (`runner.lock`)
prevents a second process from starting. Each project has its own lock and can stop without
stopping the others.

The delivery loop, CI watches, minute observer and daily [retention](../reference/state.md#retention)
run in that process. When it stops, the timers stop too. A restart skips missed delivery times.
A separate loop sends messages from a durable outbox so that deliveries and shutdown never wait
for pending messages.

Decisions and known gaps: [runner schedule and lifecycle](https://github.com/andornaut/delivery-kit/blob/main/docs/summaries/runner-schedule-and-lifecycle.md),
[deliveries, CI and deployment](https://github.com/andornaut/delivery-kit/blob/main/docs/summaries/deliveries-ci-and-deployment.md).

Reference: [runner](../reference/runner.md), [configuration](../reference/configuration.md), [state](../reference/state.md).

## Source layout

In `src/runner/`, `workspace.ts` starts the project runners. For each project, `run.ts`
coordinates `retention.ts` and three groups of modules.

- `delivery/` decides when a delivery can start, runs the gate and pushes the selected SHA.
- `post-push/` watches CI, rechecks results, tracks deployment and recovers interrupted work.
- `observation/` runs a pass every minute, which observes a pending deployment, handles a CI recheck
  request and starts the daily retention.

The parts share the runner context and session state. `hosted-workflow.ts` defines the caller
workflow path and the admission ref used for push and recovery.
Unit tests sit beside the implementation. The contract suite exercises the built CLI.

| Task                      | Source under `src/`                                                                                                                                                                                                     |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Start and stop the runner | `supervision/lifecycle.ts` runs it detached or through `RunnerService` in `supervision/service.ts`. In the same directory, `platform.ts` selects `systemd.ts` or `launchd.ts` to manage the service and print its file. |
| Find projects             | `lib/coordination.ts` calls `session list`. `lib/project.ts` selects delivery projects and locates each configuration and bus.                                                                                          |
| Read configuration        | `lib/project-config.ts` validates `delivery-kit.json` at startup. The runner rechecks membership before each gate and push.                                                                                             |
| Check a commit            | `gate/identity.ts` verifies the worktree before `gate/gate.ts` runs the project's commands on the host.                                                                                                                 |
| Report results            | `state/events.ts` defines events and message keys. `state/outbox.ts` stores pending and parked messages. `runner/messages.ts` sends, retries and parks them.                                                            |
