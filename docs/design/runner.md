# Runner

One root runner per Coordination Kit root (`src/runner/root.ts`) hosts one app runner per
delivery app in its process (`src/runner/run.ts`). The root locks admit one root runner; each
app runner holds its own bus locks, so a failure in one app leaves the others running. Each app
runner runs its delivery loop, per-minute observer and CI watches in-process,
so no timer outlives the process and a missed scheduled minute is never replayed. Events go
through a durable outbox with a background send loop, so deliveries and drain never wait for
Coordination Kit.

`src/lib/coordination.ts` reads the root and the app checkouts through Coordination Kit
`role list`, and `src/lib/app.ts` selects the delivery apps and locates their configuration and
bus. `src/lib/project-config.ts` validates each app's `delivery-kit.json`.

The gate lives in `src/gate/gate.ts`, which runs the app's gate commands on the host, and
`src/gate/identity.ts`, which admits the exact-commit worktree before any command runs.
`src/state/events.ts` owns the event schema and message keys, `src/state/outbox.ts` the pending
and parked message files and `src/runner/messages.ts` sending, retries and parking.

Reference: [runner](../reference/runner.md), [configuration](../reference/configuration.md), [state](../reference/state.md).

## Source layout

In `src/runner/`, `root.ts` hosts the app runners, and `run.ts` holds each app runner's
lifecycle and wires the three parts together:

- `departure/` owns scheduled and requested delivery admission, the gate and the exact-SHA push.
- `post-push/` owns CI watches, deployment and their recovery.
- `observation/` owns the per-minute observer.

The parts share the runner context and session state. Command handlers call
the named operation they need. Unit tests live beside the implementation,
and the contract suite exercises the installed CLI.

## Work items

| ID      | Title                                                                              | Link                                                                                   |
| ------- | ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| dk-0006 | Arm the contract runner before its review slot                                     | [dk-0006.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0006.md) |
| dk-0013 | Wake the review observer at the start of each minute                               | [dk-0013.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0013.md) |
| dk-0016 | Supervise the runner with a generated systemd user unit                            | [dk-0016.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0016.md) |
| dk-0017 | Report resident identity changes                                                   | [dk-0017.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0017.md) |
| dk-0022 | Call the coordinator-installed coordination-kit CLI for reviews and event delivery | [dk-0022.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0022.md) |
| dk-0025 | Record runner events in a per-game append-only log                                 | [dk-0025.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0025.md) |
| dk-0026 | Derive observer adoption from the runner's own start record                        | [dk-0026.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0026.md) |
| dk-0027 | Report the slot's own departure correctly in scheduled-slot status                 | [dk-0027.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0027.md) |
| dk-0028 | Stop and start a game's runner with one command                                    | [dk-0028.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0028.md) |
| dk-0031 | Bind the stock gate to the verified source identity                                | [dk-0031.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0031.md) |
| dk-0034 | Log a gate_passed event so every passed departure completes                        | [dk-0034.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0034.md) |
| dk-0035 | Word the slot report so an idle check does not read as a departure                 | [dk-0035.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0035.md) |
| dk-0036 | Expose the verified SHA captured for a departure                                   | [dk-0036.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0036.md) |
| dk-0038 | Fix departure, retry and verification review findings                              | [dk-0038.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0038.md) |
| dk-0040 | Qualify Coordination Kit 4.x at the runner seam                                    | [dk-0040.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0040.md) |
| dk-0042 | Qualify Coordination Kit 5.x at the runner seam                                    | [dk-0042.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0042.md) |
| dk-0043 | Qualify Coordination Kit 6.x at the runner seam                                    | [dk-0043.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0043.md) |
| dk-0044 | Refactor for structure, encapsulation and simplicity                               | [dk-0044.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0044.md) |
| dk-0045 | Finish the refactor follow-ups                                                     | [dk-0045.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0045.md) |
| dk-0048 | Qualify Coordination Kit 7.x at the runner seam                                    | [dk-0048.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0048.md) |
| dk-0049 | Block a gate whose install skipped a locked optional package                       | [dk-0049.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0049.md) |
| dk-0053 | Improve Delivery Kit runtime performance                                           | [dk-0053.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0053.md) |
| dk-0054 | Make Delivery Kit app neutral                                                      | [dk-0054.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0054.md) |
| dk-0055 | Align Delivery Kit CLI ergonomics with Coordination Kit                            | [dk-0055.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0055.md) |
| dk-0056 | Organize Delivery Kit around cohesive module boundaries                            | [dk-0056.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0056.md) |
| dk-0065 | Separate gate responsibilities and event log readers                               | [dk-0065.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0065.md) |
| dk-0066 | Associate runner scratch with its gate attempt                                     | [dk-0066.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0066.md) |
| dk-0070 | Seal gated deployment payloads for restart-safe retries                            | [dk-0070.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0070.md) |
| dk-0071 | Deploy the canonical CI build                                                      | [dk-0071.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0071.md) |
| dk-0072 | Accept inherited group sharing in gate directories                                 | [dk-0072.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0072.md) |
| dk-0073 | Gate the hosted build on eligibility                                               | [dk-0073.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0073.md) |
| dk-0074 | Share hosted admission and provision capped builds                                 | [dk-0074.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0074.md) |
| dk-0075 | Bind the production credential in hosted delivery                                  | [dk-0075.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0075.md) |
| dk-0076 | Maintain hosted delivery workflow dependencies                                     | [dk-0076.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0076.md) |
| dk-0077 | Patch the protected Wrangler dependency                                            | [dk-0077.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0077.md) |
| dk-0078 | Keep syntax hints out of runner failures                                           | [dk-0078.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0078.md) |
| dk-0079 | Qualify hosted delivery before building                                            | [dk-0079.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0079.md) |
| dk-0080 | Deploy with the Cloudflare CLI                                                     | [dk-0080.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0080.md) |
| dk-0084 | Remove systemd runner supervision                                                  | [dk-0084.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0084.md) |
| dk-0088 | Improve task discovery in the Delivery Kit CLI                                     | [dk-0088.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0088.md) |
| dk-0089 | Default single-app status and add a foreground runner alias                        | [dk-0089.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0089.md) |
| dk-0091 | Use the authenticated operator for delivery control attribution                    | [dk-0091.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0091.md) |
| dk-0107 | Bound the remote-head preflight lookup                                             | [dk-0107.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0107.md) |
| dk-0108 | Qualify the selected resident lifecycle                                            | [dk-0108.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0108.md) |
| dk-0109 | Respect GitHub quota in hosted deployment observation                              | [dk-0109.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0109.md) |
| dk-0110 | Publish the hosted observer quota patch                                            | [dk-0110.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0110.md) |
| dk-0111 | Accept public coordinator addresses in the delivery adapter                        | [dk-0111.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0111.md) |
| dk-0112 | Use workspace access for routine delivery operations                               | [dk-0112.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0112.md) |
| dk-0113 | Retire selected Delivery Kit admission                                             | [dk-0113.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0113.md) |
| dk-0114 | Support same-checkout standalone Coordination Kit delivery                         | [dk-0114.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0114.md) |
| dk-0121 | Report runner failures and tighten the command surface                             | [dk-0121.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0121.md) |
| dk-0123 | Apply the Delivery Kit 17 review decisions                                         | [dk-0123.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0123.md) |
| dk-0124 | Take start's notify addresses only from the command line                           | [dk-0124.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0124.md) |
| dk-0125 | Wait for every push run to pass and admit skills and submodules                    | [dk-0125.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0125.md) |
| dk-0126 | Report a delivery superseded when a later push cancels its runs                    | [dk-0126.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0126.md) |
| dk-0128 | Default loadLimit to twice the CPU count with no maximum                           | [dk-0128.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0128.md) |
