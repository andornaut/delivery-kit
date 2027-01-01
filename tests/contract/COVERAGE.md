# Contract coverage

Every case under `cases/` runs against the built bundle. A behaviour that unit tests cover without crossing a process boundary is tested there and not repeated here.

Fixture defaults:

- The fake `gh` reports one push run (`Test`) of the pushed commit completed and successful unless a case scripts it, because a delivery deploys only after CI passes.
- Every command runs in the folder of a workspace with `TZ=America/Toronto` and a [fake Coordination Kit CLI](lib/fake-coordination-kit.mjs) at `node_modules/@andornaut/coordination-kit/dist/cli.js`. The fake answers `--version --format json`, refuses the removed `--version --json` and `--default-crew` and every call without `--format json`, answers `session list` with the fixture project and its checkout, records each call's argv, body and agent session variables and stores each key once. It can fail sends with exit 1 or hang sends.
- The fixture project's checkout holds `delivery-kit.json` and has one remote, `origin`, whose URL names a GitHub repository and whose HEAD is `main`. Cases that push make Git reach `origin` at a scratch bare repository through `url.<bare>.insteadOf`. The workspace runner keeps its state in the workspace's `.delivery-kit/` and the project's bus in `.delivery-kit/projects/<id>/bus`.
- The adapter runs the built bundle, passes the fixture project as `PROJECT` only to the project commands, and replays the project's `runner.log` as resident output; cases read events from the lines that end in an event type, with their level, short commit and text. A line in any other form than the log's fails the case. Full SHAs, keys and tokens come from state files and messages.
- Gate commands run with the real `sh` in the gate worktree; the default gate is `echo check` and `echo test`. A runner is armed once its `started` line appears, which the delivery loop logs after its first clock reading and after the observer has begun its first sleep.

The message cases check:

- One `started` line with the next delivery, the deployment route and the recipients of failures, and the version, CLI digest and token in `runner.json` and `runner.lock`.
- Sends of a failure (`gate_failed`) to the project and `--notify` recipients, one key per recipient, and no second send when `--notify` names the project itself.
- A single version check and no session environment.
- Retries after failed sends without duplicate messages.
- Resumption of messages left in the outbox by an earlier runner.
- `runner start` passing the absolute workspace and `--notify` values to the detached runner.
- A `runner stop` that does not wait for a hung send.

Decisions the cases assert:

- CI poll interval: the CI cases poll every second, the minimum of `ci.pollSeconds`, under the test clock. The limits are unit cases.
- Invalid configuration: `runner run` exits 1 (`EXIT_INVALID`) for a `gate` that is not an array and an unknown key before any gate; usage errors exit 2.
- CLI conventions: `--version --format json` prints schema `1`, the package version and the SHA-256 digest of `dist/cli.js` as `distSha256`. `check` reads the checkout's Git settings and lists tracked paths on the local delivered branch with `git ls-tree`. It makes no `gh` call and uses only the version and `session list` commands of Coordination Kit. Several named projects and the `project-unknown` refusal are unit cases.
- Control: `delivery pause` without `--reason` exits 2; `delivery resume` prints the desired record.
- Message delivery: pending messages never hold back `idle` or `runner stop`; `status` reports them as `outboxPending`.
- Projects: a project without `deploy` pushes, watches CI and then reports `deploy_skipped`. A project delivers at the configured minute, with its bus in `<workspace>/.delivery-kit/projects/<id>/bus`. `check` prints the absolute `config` path and `status` the absolute `config`, `repo` and `state` paths. The workspace runner writes nothing into the project checkout.
- One-off projects: a project without `cron` and with `enabled: false` starts paused and holds a `delivery ship` request until `delivery resume`. A replacement runner keeps the resumed state.
- Workspace projects: a running runner stops delivering a project that the workspace no longer lists. One workspace runner hosts every delivery project: `check` reports the first scheduled minute of the week two projects share as a `schedule-shared` problem, a listed project without `delivery-kit.json` is ignored, and a project with an invalid configuration is logged and reported in `status` with a `config-invalid` problem while the other project runs. An argument to `runner run` exits 2; the other usage errors are unit cases.
- Runner lifecycle: `runner start` spawns one detached workspace runner as `runner run --workspace DIR` and reports its PID with `started: true`, a second start reports the same PID with `started: false`, `runner stop --timeout 120s` signals the workspace runner once every project is idle and reports `stopped: true`, and a stop with no runner reports a null PID; neither command changes desired control, and the runner creates a missing record as enabled. The timeout, a lock holder without a current identity, other `--notify` addresses, a runner that exits during startup, the systemd unit and the runner protocol are unit cases.
- Journal: a runner whose stderr is the stream in `JOURNAL_STREAM` logs there with priorities and project names, from `started` to `stopping: SIGTERM` and `stopped`, and writes no `runner.log`. Each level, a redirected child and the file log are unit cases.
- Refused runner start: `runner run` is refused with `runner-active` while another workspace runner holds the workspace `runner.lock`, and exits 1 with the cause when no project can start because another runner holds the project's `runner.lock`.
- CI decision: a failed run of any push workflow of the exact commit fails the watch.
- CI recheck: after a failed watch and a passing rerun, `delivery recheck` exits 0 once the running runner records success, `ci/<sha>.status` reads `success` and `ci_success` is reported; a second recheck is refused with `ci-not-failed`. A recheck that still fails, a commit that is no longer the last push and other recorded results are unit cases.
- Gated deliveries: each gate command runs in order before one `gate_passed` for the pushed SHA and the `push`. A failed command reports `gate_failed` naming its step and command, records `gate-failed/<sha>`, keeps one log per step and runs no later command, push or deploy.
- Hosted deployment: a passing gate pushes `main` and the exact admission ref in one atomic push, then records the observed deployment job in `deploy/<sha>.completed`; a push whose paths all match `skipPattern` carries no admission ref and reports `deploy_skipped`. A restart resumes a pending or prepared deployment without a second push, and leaves a prepared one pending while the admission ref names another commit.
- CI watch: a runner stopped during a watch frees `runner.lock` and leaves `ci/<sha>.status` at `running` for the next runner.
- Status: a running project reports `running`, and the workspace runner `current` with its PID and never its token.

fsync calls themselves are not observable from outside the process without syscall tracing. The durable-write case asserts the observable half of the durable primitive: replacement by rename (a new inode) and no leftover temporary files.
