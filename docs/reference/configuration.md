# Configuration

Commit one `delivery-kit.json` per project, in the checkout that Coordination Kit's
[`session list`](commands.md#workspace) reports as its `path`. In a single-project workspace,
that's `<workspace>/delivery-kit.json`. There is no workspace configuration file for Delivery Kit.
Its [state](state.md) is in `<workspace>/.delivery-kit/`.

Use existing local Git and GitHub authentication. Keep credentials out of the configuration.
[Replace the runner](../guides/operations.md#replace-the-runner) after changing the file or the
checkout's [Git settings](#git-settings). It reads both at startup.

## Project `delivery-kit.json`

See the [basic
example](https://github.com/andornaut/delivery-kit/blob/main/examples/basic/delivery-kit.json) or
the [Cloudflare
example](https://github.com/andornaut/delivery-kit/tree/main/examples/cloudflare-delivery), which
has the configuration and its caller workflow ([Set up Cloudflare
delivery](../guides/cloudflare.md)).

The checkout path identifies the project. `check` reports shared paths. Delivery Kit ignores
any `delivery-kit.json` outside the listed project roots.

- `schema` (required): `1`.
- `enabled` (optional, default `true`): set it to `false` to start with deliveries paused. It applies
  only when the runner first claims a project that has no
  [control record](state.md#desired-and-observed-delivery-control). From then on, `delivery pause` and
  `delivery resume` decide, also after a restart. The runner observes CI and deployment while paused.
- `cron` (optional) sets one 5-field schedule in the system time zone, such as `"0 * * * *"`
  for minute 00 of each hour. Omit it to deliver only on request with `delivery ship PROJECT`.
  The runner still observes CI and deployment.
  - **Fields.** Use minute (0 to 59), hour (0 to 23), day of month (1 to 31), month (1 to 12)
    and day of week (0 to 7, with 0 and 7 both Sunday).
  - **Syntax.** Use numbers, `*`, ranges `a-b`, lists `a,b` and `/` steps on `*` or a range
    (`*/15` or `9-17/2`). Names such as `JAN` or `MON`, `@` nicknames, a seconds field and
    expressions that match no date are invalid.
  - **Days.** When both day fields are restricted, either can match. As in Vixie cron and cronie,
    a field starting with `*` counts as unrestricted for this rule. For example, `0 0 */2 * 1`
    runs only on Mondays that fall on odd days of the month.
  - **Clock changes.** A skipped local time doesn't run. A repeated minute runs only once.
  - **Conflicts.** Two projects in a workspace must never share a scheduled minute on the same
    date, even if initially paused. `check` reports the first shared minute of the week.
- `gate` (required): a non-empty list of shell commands, such as `["make lint", "make test"]`. Each runs in
  list order with `sh -c` on the host in a detached worktree of the exact commit, after source
  admission, and the first failure stops the gate ([Gate](runner.md#gate)). Delivery Kit runs no
  container: build the commands from the project's existing targets, which provide any isolation
  (for example a Make target that runs the project's own container). A command that assigns a
  secret-like variable inline (for example `TOKEN=x npm ci`) is rejected. Keep full lint, tests
  and the protected build in hosted CI when the local gate is a subset.
- `ci` (optional): `pollSeconds` (1 to 3600, default 60) and `timeoutSeconds` (1 to 86400,
  default 1800) control the [CI watch](runner.md#deliveries). For the pushed commit, it tracks
  the newest run of each push workflow on the delivered branch, excluding the hosted delivery
  workflow. No check names are configured.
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
