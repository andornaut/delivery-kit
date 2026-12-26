# Configuration

Each delivery project has one `delivery-kit.json`, in its checkout: the `path` that Coordination Kit
`session list` reports for the project ([Commands](commands.md)). In a single-project root the checkout is
the root, so the file is `<root>/delivery-kit.json`. Commit it with the project. Delivery Kit has no
root or workspace configuration; its state lives in `<root>/.delivery-kit/` ([State](state.md)).
Configuration contains paths and settings. Use existing local Git and GitHub authentication for
credentials. The project runner loads this file and the checkout's [Git settings](#git-settings) once,
when the root runner starts; [replace the runner](../guides/operations.md#replace-the-runner) to
apply a change.

## Project `delivery-kit.json`

See the [basic
example](https://github.com/andornaut/delivery-kit/blob/main/examples/basic/delivery-kit.json) or
the [Cloudflare
example](https://github.com/andornaut/delivery-kit/tree/main/examples/cloudflare-delivery), which
has the configuration and its caller workflow ([Set up Cloudflare
delivery](../guides/cloudflare.md)).

The file names no project. Its project is the one that Coordination Kit `session list` reports with the
directory holding the file as its `path`; each project path holds at most one project, and `check`
reports projects that share a path. A `delivery-kit.json` outside every listed project path belongs to no
project and is ignored.

- `schema` (required): `1`.
- `enabled` (optional, default `true`): initializes the desired control record on first claim.
  Set to `false` to start paused. The project runner still observes CI and deployment, and
  `delivery resume PROJECT` can enable it without a runner replacement. Existing desired control
  survives restarts and takes precedence over this default.
- `cron` (optional): one standard 5-field cron expression of scheduled deliveries in the system time
  zone, such as `"0 * * * *"` for minute 00 of each hour. The fields are minute (0 to 59), hour (0
  to 23), day of month (1 to 31), month (1 to 12) and day of week (0 to 7, where 0 and 7 are
  Sunday). Each field takes numbers, `*`, ranges `a-b`, lists `a,b` and `/` steps on `*` or a range,
  such as `*/15` or `9-17/2`; names such as `JAN` or `MON`, `@` nicknames and a seconds field are
  rejected, as is an expression that matches no date. When both day fields are restricted, a day
  matches if either matches. As in Vixie cron and cronie, a day field that starts with `*` (such as
  `*/2`) is unrestricted for this rule, so `0 0 */2 * 1` runs on odd days of the month that are
  Mondays. A local time that a daylight saving change skips does not run, and a matching minute of a
  repeated hour runs once. Projects of one root with schedules must not share a minute of the week on
  any date, including initially paused projects; `check` reports the first shared minute. Omit `cron`
  for one-off-only delivery via `delivery ship PROJECT`; the runner still observes CI and deployment.
- `gate` (required): a non-empty list of shell commands, such as `["make lint", "make test"]`. Each runs in
  list order with `sh -c` on the host in a detached worktree of the exact commit, after source
  admission, and the first failure stops the gate ([Gate](runner.md#gate)). Delivery Kit runs no
  container: build the commands from the project's existing targets, which provide any isolation
  (for example a Make target that runs the project's own container). A command that assigns a
  secret-like variable inline (for example `TOKEN=x npm ci`) is rejected. Keep full lint, tests
  and the protected build in hosted CI when the local gate is a subset.
- `loadLimit` (optional): a number above 0, with no maximum, that controls admission. A delivery
  starts only while the one-minute load average is below it, waiting up to 15 minutes before it
  reports `load_blocked` ([Deliveries](runner.md#deliveries), step 4). Without it, the limit is
  twice the machine's CPU count (`os.availableParallelism()`), read when the runner loads the
  configuration. `status` reports the effective limit and whether it is `configured` or the
  `default`.
- `ci` (optional): `pollSeconds` (1 to 3600, default 60) and `timeoutSeconds` (1 to 86400,
  default 1800) of the CI watch, which waits for every push workflow run on the pushed commit
  ([Deliveries](runner.md#deliveries)). No check names are configured.
- `deploy` (optional): without it, Delivery Kit does not deploy; a delivery pushes and watches CI
  only. `mode` is `cloudflare`, the
  [protected GitHub delivery workflow](cloudflare-delivery.md) on the delivered branch. The
  optional `skipPattern` is a regular expression over the paths changed in the pushed range (the
  previous remote head of the delivered branch to the pushed SHA, both sides of a rename). A push
  whose every changed path matches it skips deployment; an unknown range always deploys.
  Independently of `skipPattern`, a range that changes only `docs/` paths skips the gate and
  deployment when no deployment is pending ([Deliveries](runner.md#deliveries)).

Any other key is unknown, and `check` reports it as a problem.

Message recipients are `--notify` options of `runner run` and `runner start`
([Message recipients](commands.md#message-recipients)).

### Git settings

Delivery Kit reads the remote, the delivered branch and the GitHub repository from the project
checkout:

- The remote is the checkout's only remote (`git remote`).
- The delivered branch is the branch the remote's HEAD names
  (`refs/remotes/<remote>/HEAD`). Hosted Cloudflare delivery verifies pushes against the GitHub
  repository's default branch, so the two must name the same branch.
- The GitHub `owner/name` comes from the remote's configured URL (`remote.<remote>.url`, before
  any `insteadOf` rewrite): `git@github.com:OWNER/NAME`, `ssh://git@github.com/OWNER/NAME` or
  `https://github.com/OWNER/NAME`, each with an optional `.git` suffix.

`check` reports each problem, and the project runner does not start while one remains:

- `<checkout>: has no Git remote; delivery needs exactly one remote`, or
  `has Git remotes A, B; ...` for several. Remove the extra remotes.
- `<checkout>: remote <remote> has no HEAD; run git remote set-head <remote> --auto`.
- `<checkout>: remote <remote> URL is not a GitHub repository; use ...`. The message never
  includes the URL, which can hold credentials.
