# Contract coverage

Every case under `cases/` runs against the built bundle. A behaviour that unit tests cover without crossing a process boundary is tested there and not repeated here.

Fixture defaults:

- The fake `gh` reports one push run (`Test`) of the pushed commit completed and successful unless a case scripts it, because a delivery deploys only after CI passes.
- Every command runs from a Coordination Kit root with `TZ=America/Toronto` and a fake Coordination Kit 30 CLI module at `node_modules/@andornaut/coordination-kit/dist/cli.js`. The fake answers `--version --format json`, refuses the removed `--version --json` and `--default-crew`, answers `crew list` with the fixture app, its display name and its checkout, records each call's argv, body and agent session variables and stores each key once. It can fail sends with exit 1 or hang sends.
- The fixture app's checkout holds `delivery-kit.json` and has one remote, `origin`, whose URL names a GitHub repository and whose HEAD is `main`. Cases that push make Git reach `origin` at a scratch bare repository through `url.<bare>.insteadOf`. The root runner keeps its state in the root's `.delivery-kit/` and the app's bus in `.delivery-kit/apps/<id>/bus`.
- The adapter runs the built bundle, passes the fixture app as `APP` only to the app commands, and replays the app's `runner.log` as resident output; cases read events from its `bus: event` lines.
- Gate commands run with the real `sh` in the gate worktree; the default gate is `echo check` and `echo test`. A runner is armed once its `bus: scheduled` or `bus: one-off only` line appears, which the departure loop logs after its first clock reading and after the observer has begun its first sleep.

The message cases check:

- `runner.started`, logged and not sent.

- Sends of a failure (`blocked-full-gate`) to the app and `--notify` recipients, one key per recipient, and no second send when `--notify` names the app itself.
- A single version check and no session environment.
- Retries after failed sends without duplicate messages.
- Resumption of messages left in the outbox by an earlier runner.
- `runner start` passing the absolute root and `--notify` values to the detached runner.
- A `runner stop` that does not wait for a hung send.

Decisions the cases assert:

- CI poll interval: `ci.pollSeconds` must be at least 1; cases poll every second under the test clock.
- Invalid configuration: `runner run` exits 1 (`EXIT_INVALID`) for a `gate` that is not an array and an unknown key before any gate; usage errors exit 2.
- Load limit: `check` and `status` report the effective load limit and its source: twice the CPU count (`DELIVERY_KIT_TEST_CPUS`) as `default` without `loadLimit`, an explicit value above the default as `configured`, and null for both with a `loadLimit` of 0.
- CLI conventions: `--version --format json` prints `{"schema":1,"distSha256","version"}` with the sha256 of the built `dist/cli.js`; `check` calls no Git command beyond the checkout's Git settings, no `gh` and no Coordination Kit command beyond the version and `crew list`. Several named apps and the `app-unknown` refusal are unit cases.
- Control: `delivery pause` without `--reason` exits 2; `delivery resume` prints the desired record.
- Message delivery: pending messages never hold back `idle` or `runner stop`; `status` reports them as `outboxPending`.
- Apps: an app without `deploy` pushes, watches CI and then reports `deploy_skipped`. An app delivers at the configured minute, with the Coordination Kit display name in its event details and its bus in `<root>/.delivery-kit/apps/<id>/bus`, `check` prints the absolute `config` and `status` the absolute `config`, `repo` and `state` paths. The root runner starts and stops without writing into the app checkout beyond its `delivery-kit.json`. One root runner hosts every delivery app: `check` reports the first scheduled minute of the week two apps share as a `schedule-shared` problem, a listed app without `delivery-kit.json` is ignored, and an app with an invalid configuration is logged and reported in `status` with a `config-invalid` problem while the other app runs. An argument to `runner run` exits 2; the other usage errors are unit cases.
- Runner lifecycle: `runner start` spawns one detached root runner as `runner run --root ROOT` and reports its PID with `started: true`, a second start is refused with `runner-active` and starts nothing, `runner stop --timeout 120s` signals the root runner once every app is idle and reports both locks free, and a stop with no runner reports method `none`; neither command changes desired control, and the runner creates a missing record as enabled. The timeout, the recycled PID refusal and a runner that exits during startup are unit cases.
- Refused runner start: `runner run` is refused with `runner-active` while another root runner holds the root `runner.lock`, and with `app-runners-active` when no app can start because another runner holds the app's `runner.lock` or `loop.lock`.
- CI decision: a failed run of any push workflow of the exact commit fails the watch.
- CI recheck: after a failed watch and a passing rerun, `delivery recheck` exits 0 once the running runner records success, `ci/<sha>.status` reads `success` and `ci_success` is reported; a second recheck is refused with `ci-not-failed`. A recheck that still fails, a commit that is no longer the last push and other recorded results are unit cases.
- Gated deliveries: each gate command runs in order before one `gate_passed` for the pushed SHA and the `push`. A failed command reports `blocked-full-gate` naming its step and command, records `gate-failed/<sha>`, keeps one log per step and runs no later command, push or deploy.
- Hosted deployment: a passing gate pushes `main` and the exact admission ref in one atomic push, then records the observed deployment job in `deploy/<sha>.completed`; a push whose paths all match `skipPattern` carries no admission ref and reports `deploy_skipped`. A restart resumes a pending or prepared deployment without a second push, and leaves a prepared one pending while the admission ref names another commit.
- CI watch: a runner stopped during a watch frees `runner.lock` and `loop.lock` and leaves `ci/<sha>.status` at `running` for the next runner.
- Status: a running app reports `running` and `current` with the runner's PID and never its token.

fsync calls themselves are not observable from outside the process without syscall tracing. The durable-write cases assert the observable half of the durable primitive: replacement by rename (a new inode) and no leftover temporary files.
