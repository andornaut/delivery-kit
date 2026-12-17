# Contract coverage

Every case under `cases/` runs against the built bundle.

Fixture defaults: the fake `gh` reports the default required check (`Test`) completed and successful unless a case scripts it, because a delivery deploys only after CI passes. The workspace root holds `delivery-workspace.json`; a fixture app lives beside it under the `var` state root, or at the root with the default `.delivery-kit` state root. The adapter installs the built bundle as the game's pinned package and replays `runner.log` as resident output; cases read events from its `bus: event` lines. The fake `docker` allows only the gate logs to be copied out of a gate container. Only the message cases install Coordination Kit: a fake CLI module at the workspace's `node_modules/@andornaut/coordination-kit/dist/cli.js` that records each call's argv, body and agent session variables, stores each key once, and can fail sends with exit 1, refuse a recipient with exit 3 and a JSON error code, or hang sends.

The message cases check `runner.started`, sends to the app and `notify` recipients with `--default-role` on each app address but not on a role address, one key per recipient, no second send when `notify` names the app itself, a single version check, no session environment, retries after failed sends without duplicate messages, parking of a refused recipient's message after one send while the other recipient's message is delivered, with `status` counts, resumption of messages left in the outbox by an earlier runner, no sends without `coordination-kit.json` or with Coordination Kit 19, a `stop` that does not wait for a hung send, and startup refusal with an unmigrated 6.0 outbox.

Decisions the cases assert:

- CI poll interval: `ci.pollSeconds` must be at least 1; cases poll every second under the test clock.
- Resource caps: `resources.maxWorkers` is an unknown key.
- Invalid configuration: `check` exits 1 (`EXIT_INVALID`), including for the renamed `schedule.departures` key, which names `schedule.minutes`; usage errors exit 2.
- Control: `pause` without `--reason` and the removed `control` and `--requester` forms exit 2 and write nothing; `pause` and `resume` record `requester: null`.
- Message delivery: pending messages never hold back `drained` or `stop`; `status` reports them as `outbox_pending`, ignores earlier event files and has no `events` or Coordination Kit fields.
- Status of every app: `status` with no APP, run with only `DELIVERY_KIT_ROOT`, lists a two-app workspace sorted by app ID, each entry the `status APP` object plus absolute `path` and `bus`, and touches no fake tool or bus state.
- Delivery workspaces: the default and `var` state roots both deliver at the configured minute, and sibling apps keep distinct control, delivery receipts and runner logs for identical delivery keys; repeating a key returns the same receipt.
- Runner lifecycle: `start` spawns one detached runner and reports its PID, a second start exits 1 and starts nothing, `stop` signals the runner once it is idle and drained and reports both locks free, and a stop with no runner reports method `none`; desired control is unchanged. The timeout and recycled PID refusal are unit cases.
- Refused runner start: `run` exits 3 (`EXIT_REFUSED`) while another runner holds `runner.lock` or `loop.lock`, or when the 6.0 outbox is present. `start` exits 1 for an unmigrated outbox.
- CI decision: only the runs named in `ci.requiredNames` decide a watch.
- Gated deliveries: one `gate_passed` (gate, ok) for the pushed SHA before `push`. Failed full gates and installs check their blocked event, with no push or deploy.
- Docs-only deliveries: departure "a range under docs/ pushes without a gate container, watches CI and never deploys" expects one push, no gate container, no deployment and the completion inputs: `gate_skipped` (gate, skipped), `push` (ok), `deploy_skipped` (skipped) and `ci_success` (ok), with no `gate_passed` or `complete` line.
- Legacy deployment records: departure "a retained %s local upload record fails closed and stays for the operator to clear" seeds a sealed or worktree pending record from an earlier release and expects one `deploy_failure` (deploy, failed) that tells the operator to clear it, the record and its inputs unchanged, no deployment and no GitHub observation.

fsync calls themselves are not observable from outside the process without syscall tracing (the offline image has no `strace`). The durable-write cases assert the observable half of the durable primitive: replacement by rename (a new inode) and no leftover temporary files.
