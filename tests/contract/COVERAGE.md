# Contract coverage

Every case under `cases/` runs against the built bundle. A behaviour that unit tests cover without crossing a process boundary is tested there and not repeated here.

Fixture defaults:

- The fake `gh` reports one push run (`Test`) of the pushed commit completed and successful unless a case scripts it, because a delivery deploys only after CI passes.
- Every command runs from a Coordination Kit root with `TZ=America/Toronto` and a fake Coordination Kit 20.3 CLI module at `node_modules/@andornaut/coordination-kit/dist/cli.js`. The fake answers `--version --json`, answers `role list` with the fixture app, its display name and its checkout (or `config-missing`, exit 3, without `coordination-kit.json`), records each call's argv, body and agent session variables and stores each key once. It can fail sends with exit 1, refuse a recipient with exit 3 and a JSON error code, or hang sends.
- The fixture app's checkout holds `delivery-kit.json` and has one remote, `origin`, whose URL names a GitHub repository and whose HEAD is `main`. Cases that push make Git reach `origin` at a scratch bare repository through `url.<bare>.insteadOf`. The root runner keeps its state in the root's `.delivery-kit/` and the app's bus in `.delivery-kit/apps/<id>/bus`.
- The adapter runs the built bundle, passes the fixture app as `APP` only to the app commands, and replays the app's `runner.log` as resident output; cases read events from its `bus: event` lines.
- Gate commands run with the real `sh` in the gate worktree; the default gate is `echo check` and `echo test`. A runner is armed once its `bus: scheduled` line appears, which the departure loop logs after its first clock reading and after the observer has begun its first sleep.

The message cases check:

- `runner.started`.
- Sends of `runner.started` to the app and `--notify` recipients, with `--default-role` on each app address but not on a role address, one key per recipient, and no second send when `--notify` names the app itself.
- A single version check and no session environment.
- Retries after failed sends without duplicate messages.
- Resumption of messages left in the outbox by an earlier runner.
- `start` passing the absolute root and `--notify` values to the detached runner.
- A `stop` that does not wait for a hung send.

Decisions the cases assert:

- CI poll interval: `ci.pollSeconds` must be at least 1; cases poll every second under the test clock.
- Invalid configuration: `run` exits 1 (`EXIT_INVALID`) for a Delivery Kit 16 `gate` object and `resources.memoryMiB`, which name the command array and the removed container, before any gate; usage errors exit 2.
- Load limit: `check` and `status` report the effective load limit and its source: twice the CPU count (`DELIVERY_KIT_TEST_CPUS`) as `default` without `loadLimit`, an explicit value above the default as `configured`, and null for both with a `loadLimit` of 0.
- CLI conventions: `--version --json` prints `{"schema": 1, "version", "distSha256"}` with the sha256 of the built `dist/cli.js`; `status` and `check` report several named apps once each in app ID order and refuse an unlisted one with exit 3; `check` calls no Git command beyond the checkout's Git settings and no `gh`.
- Control: `pause` without `--reason` exits 2; `resume` records `requester: null`.
- Message delivery: pending messages never hold back `idle` or `stop`; `status` reports them as `outbox_pending`.
- Apps: an app without `deploy` pushes and watches CI and reports `deploy_disabled`. An app delivers at the configured minute, with the Coordination Kit display name in its event details and its bus in `<root>/.delivery-kit/apps/<id>/bus`, `check` prints the absolute `config` and `status` the absolute `config`, `repo` and `state` paths. The root runner starts and stops without writing into the app checkout beyond its `delivery-kit.json`. One root runner hosts every delivery app: `check` names the first scheduled minute of the week two apps share, a listed app without `delivery-kit.json` is ignored, and an app with an invalid configuration is logged and reported in `status` while the other app runs. A missing APP or an invalid key on `deliver`, APP on `start` or `stop`, and the removed `--repo`, `--state`, `--config` and `--coordination-root` options exit 2 and touch nothing.
- Runner lifecycle: `start` spawns one detached root runner as `run --root ROOT` and reports its PID with `started: true`, a second start exits 3 (`EXIT_REFUSED`) and starts nothing, `stop` signals the root runner once every app is idle and reports both locks free, and a stop with no runner reports method `none`; neither command changes desired control, and the runner creates a missing record as enabled. The timeout and recycled PID refusal are unit cases.
- Refused runner start: `run` exits 3 (`EXIT_REFUSED`) while another root runner holds the root `runner.lock`, and when no app can start because another runner holds the app's `runner.lock` or `loop.lock`. `start` exits 1 when the root runner exits during startup.
- CI decision: a failed run of any push workflow of the exact commit fails the watch.
- Gated deliveries: each gate command runs in order before one `gate_passed` (gate, ok) for the pushed SHA and the `push`. A failed command reports `blocked-full-gate` naming its step and command, records `gate-failed/<sha>`, keeps one log per step and runs no later command, push or deploy.

fsync calls themselves are not observable from outside the process without syscall tracing. The durable-write cases assert the observable half of the durable primitive: replacement by rename (a new inode) and no leftover temporary files.
