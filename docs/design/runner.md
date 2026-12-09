# Runner

One resident runner per game runs from that game's own `node_modules`. It holds `runner.lock`
and `loop.lock`, so a second runner is refused. Runner state and gate worktrees live under its
bus directory. The departure loop, the per-minute observer (scheduled reviews, slot reports
and event ingests), the
resource sampler and the CI watches run in-process. Reviews and event ingest are child processes
of the coordinator-installed coordination-kit CLI with a typed result, a 45 s deadline and a
process-group kill; a failed call claims no delivery and never holds a departure. A missed slot
is never replayed. The runner is the only writer of its append-only event log; the CLI's ingest
cursor is the only state it reads back, so `status` reports drain without the store. Every start
appends `runner.started` with its identity token, and `status` derives observer adoption from
that line, the cursor and the last seen CLI, reading no store or work protocol.

A full departure gates local `main` HEAD in an isolated container, pushes that exact SHA without
force and watches CI. A deployable Cloudflare departure pushes a protected admission ref in the
same atomic operation. GitHub Actions builds and deploys the admitted SHA in its production
environment. The runner records the exact run and deployment outcome. An eligible
[docs-only range](../reference/runner.md#departures) pushes and watches CI without a gate or deployment.
Fixes go forward. A red gate records `gate-failed/<sha>` and the next departure waits for a
new commit. An install that exits 0 but
leaves out an optional package the commit's lock lists for the container's platform blocks the
gate as infrastructure, so the next departure retries it. One-minute load controls resource
admission. CPU and memory settings cap execution. The package check refuses a build
whose bundled coordination-kit is outside the supported range, and `status` reports the bundled
version; before each departure the runner compares the loaded package with the installed one
and finishes on the loaded code until an idle replacement. Desired delivery control is a persistent record that the runner observes.

Gate orchestration lives in `src/gate/gate.ts`. The workspace module stages and verifies
source and copies out the logs. The container module owns Docker invocation and diagnostics.
Status and observer adoption use `src/state/eventlog-read.ts` for cursor and log queries.
The event log writer owns append, recovery and rotation and reuses those queries.

Reference: [runner](../reference/runner.md), [configuration](../reference/configuration.md), [state](../reference/state.md).

## Source layout

In `src/runner/`, `run.ts` holds the resident lifecycle and wires the three
parts together:

- `departure/` owns slot and request admission, the gate and the exact-SHA push.
- `post-push/` owns CI watches, deployment and their recovery.
- `observation/` owns the review loop, slot reports and resource reporting.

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
