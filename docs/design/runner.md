# Runner

One workspace runner per workspace (`src/runner/workspace.ts`) hosts one project runner per delivery project
in its process (`src/runner/run.ts`). The workspace `runner.lock` admits one workspace runner; each project
runner holds its own, so a failure in one project leaves the others running. Each project runner runs its
delivery loop, per-minute observer, daily record retention (`src/runner/retention.ts`) and CI watches
in-process, so no timer outlives the process and a missed scheduled minute is never replayed. A background
loop sends messages from a durable outbox. Deliveries and drain never wait for a message send.

`src/supervision/lifecycle.ts` starts and stops the workspace runner, detached or through the `RunnerService` of
`src/supervision/service.ts`. `systemd.ts` and `launchd.ts` beside it implement that service and print the file
that installs it, and `platform.ts` chooses between them.

`src/lib/coordination.ts` reads the workspace and the project checkouts through Coordination Kit
`session list`, and `src/lib/project.ts` selects the delivery projects and locates their configuration and
bus. `src/lib/project-config.ts` validates each project's `delivery-kit.json`. The runner loads the
configuration at startup but checks project membership again before each gate and push.

The gate lives in `src/gate/gate.ts`, which runs the project's gate commands on the host, and
`src/gate/identity.ts`, which admits the exact-commit worktree before any command runs.
`src/state/events.ts` owns the event schema and message keys, `src/state/outbox.ts` the pending
and parked message files and `src/runner/messages.ts` sending, retries and parking.

Decisions and known gaps: [runner schedule and lifecycle](https://github.com/andornaut/delivery-kit/blob/main/docs/summaries/runner-schedule-and-lifecycle.md),
[deliveries, CI and deployment](https://github.com/andornaut/delivery-kit/blob/main/docs/summaries/deliveries-ci-and-deployment.md).

Reference: [runner](../reference/runner.md), [configuration](../reference/configuration.md), [state](../reference/state.md).

## Source layout

In `src/runner/`, `workspace.ts` hosts the project runners, and `run.ts` holds each project runner's
lifecycle and wires the three parts together:

- `delivery/` owns scheduled and requested delivery admission, the gate and the exact-SHA push.
- `post-push/` owns CI watches and rechecks, deployment and their recovery.
- `observation/` owns the per-minute observer.

The parts share the runner context and session state. `hosted-workflow.ts` defines the caller
workflow path and the admission ref used for push and recovery. Command handlers call
the named operation they need. Unit tests live beside the implementation,
and the contract suite exercises the installed CLI.
