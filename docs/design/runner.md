# Runner

One root runner per Coordination Kit root (`src/runner/root.ts`) hosts one app runner per delivery
app in its process (`src/runner/run.ts`). The root `runner.lock` admits one root runner; each app
runner holds its own, so a failure in one app leaves the others running. Each app runner runs its
delivery loop, per-minute observer, daily record retention (`src/runner/retention.ts`) and CI
watches in-process, so no timer outlives the process and a missed scheduled minute is never
replayed. Events go through a durable outbox with a background send loop, so deliveries and drain
never wait for Coordination Kit.

`src/lib/coordination.ts` reads the root and the app checkouts through Coordination Kit
`session list`, and `src/lib/app.ts` selects the delivery apps and locates their configuration and
bus. `src/lib/project-config.ts` validates each app's `delivery-kit.json`.

The gate lives in `src/gate/gate.ts`, which runs the app's gate commands on the host, and
`src/gate/identity.ts`, which admits the exact-commit worktree before any command runs.
`src/state/events.ts` owns the event schema and message keys, `src/state/outbox.ts` the pending
and parked message files and `src/runner/messages.ts` sending, retries and parking.

Decisions and known gaps: [runner schedule and lifecycle](https://github.com/andornaut/delivery-kit/blob/main/docs/summaries/runner-schedule-and-lifecycle.md),
[deliveries, CI and deployment](https://github.com/andornaut/delivery-kit/blob/main/docs/summaries/deliveries-ci-and-deployment.md).

Reference: [runner](../reference/runner.md), [configuration](../reference/configuration.md), [state](../reference/state.md).

## Source layout

In `src/runner/`, `root.ts` hosts the app runners, and `run.ts` holds each app runner's
lifecycle and wires the three parts together:

- `delivery/` owns scheduled and requested delivery admission, the gate and the exact-SHA push.
- `post-push/` owns CI watches and rechecks, deployment and their recovery.
- `observation/` owns the per-minute observer.

The parts share the runner context and session state. Command handlers call
the named operation they need. Unit tests live beside the implementation,
and the contract suite exercises the installed CLI.
