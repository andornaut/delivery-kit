# Contract coverage

Every case under `cases/` runs against the built bundle.

Fixture defaults: the fake `gh` reports the default required check (`Test`) completed and successful unless a case scripts it, because a departure deploys only after CI passes. The workspace root holds `delivery-workspace.json`; a fixture app lives beside it under the `var` state root, or at the root with the default `.delivery-kit` state root. The adapter installs the built bundle as the game's pinned package and replays `runner.log` as resident output. The fake `docker` allows only the gate logs to be copied out of a gate container. No fixture installs Coordination Kit.

The runner writes its event log for external consumers and never starts Coordination Kit. The event cases check `runner.started`, a resident that runs scheduled slots without invoking a Coordination Kit package or PATH entry, rotation after a consumer cursor reaches the end of a log over 1 MiB, torn-line repair, historical JSONL and startup refusal with an unmigrated 6.0 outbox. Cases write the consumer cursor themselves.

Decisions the cases assert:

- CI poll interval: `ci.pollSeconds` must be at least 1; cases poll every second under the test clock.
- Resource caps: `resources.maxWorkers` is an unknown key.
- Invalid configuration: `check-config` exits 1 (`EXIT_INVALID`); usage errors exit 2.
- Control attribution: `control` without `--requester` exits 2 and writes nothing.
- Event consumption: unconsumed events, rotated logs awaiting a consumer and an absent cursor never hold back `drained` or `runner stop`; `status` reports consumer progress as `events.drained` and has no Coordination Kit fields.
- Delivery workspaces: the default and `var` state roots both deliver at the configured slot, and sibling apps keep distinct control, request receipts and events for identical request IDs.
- Runner lifecycle: `runner start` spawns one detached runner and reports its PID, a second start exits 1 and starts nothing, `runner stop` signals the runner once it is idle and drained and reports both locks free, and a stop with no runner reports method `none`; desired control is unchanged. The timeout and recycled PID refusal are unit cases.
- Refused runner start: `run` exits 3 (`EXIT_REFUSED`) while another runner holds `runner.lock` or `loop.lock`, or when the 6.0 outbox is present. `runner start` exits 1 for an unmigrated outbox.
- CI decision: only the runs named in `ci.requiredNames` decide a watch.
- Gated departures: one `gate_passed` (gate, ok) for the pushed SHA before `push`. Failed full gates and installs check their blocked event, with no push or deploy.
- Docs-only departures: departure "a range under docs/ pushes without a gate container, watches CI and never deploys" expects one push, no gate container, no deployment and the completion inputs: `gate_skipped` (gate, skipped), `push` (ok), `deploy_skipped` (skipped) and `ci_success` (ok), with no `gate_passed` or `complete` line.
- Legacy deployment records: departure "a retained %s local upload record fails closed and stays for the operator to clear" seeds a sealed or worktree pending record from an earlier release and expects one `deploy_failure` (deploy, failed) that tells the operator to clear it, the record and its inputs unchanged, no deployment and no GitHub observation.

fsync calls themselves are not observable from outside the process without syscall tracing (the offline image has no `strace`). The durable-write cases assert the observable half of the durable primitive: replacement by rename (a new inode) and no leftover temporary files.
