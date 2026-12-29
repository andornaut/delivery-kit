# Getting started

Delivery Kit is an optional add-on to a workspace with Coordination Kit, of one project or several. It
delivers each project of the workspace that has a `delivery-kit.json` in its checkout; other projects need
nothing. The examples run the installed CLI in the workspace's folder. To take it out again, see
[Remove Delivery Kit](operations.md#remove-delivery-kit).

## Prerequisites

- A workspace with a Coordination Kit whose `--version --format json` reports `interface` 6, installed in
  `node_modules/@andornaut/coordination-kit/`. See
  [Coordination Kit getting started](https://github.com/andornaut/coordination-kit/blob/main/docs/guides/getting-started.md).
  Commands that read the projects refuse any other interface with `kit-unsupported`.
- Linux or macOS, with Node.js 26.15.1 or later and Git. On Linux, also `flock`.
- A project checkout with exactly one remote, whose URL is a GitHub repository, and a remote HEAD
  (`git remote set-head origin --auto`). See
  [Git settings](../reference/configuration.md#git-settings).
- Git push authentication for that remote in the account that starts the runner, and the GitHub
  CLI (`gh`) logged in to read CI and deployment runs.

## Install and pin

The workspace runner uses the Delivery Kit installed in the workspace; projects do not pin
it. Pin the release as a devDependency in the workspace and commit the manifest and lockfile. For
[Delivery Kit 0.37.1](https://github.com/andornaut/delivery-kit/releases/tag/v0.37.1), install
the release asset:

```bash
npm install --save-dev https://github.com/andornaut/delivery-kit/releases/download/v0.37.1/delivery-kit-0.37.1.tgz
```

### Install without npm

In the workspace's folder, keep `node_modules/` ignored. This example installs the
[Delivery Kit 0.37.1 archive](https://github.com/andornaut/delivery-kit/releases/tag/v0.37.1) and
replaces any existing package directory; stop the workspace runner first when one is running
([Replace the runner](operations.md#replace-the-runner)). Retain the version and the SHA-256 and
source commit it prints as the install pin.

```bash
(
  set -eu
  dk_version=0.37.1
  dk_tmp=$(mktemp -d)
  trap 'rm -r -- "$dk_tmp"' EXIT
  dk_archive="$dk_tmp/delivery-kit-$dk_version.tgz"
  dk_package=node_modules/@andornaut/delivery-kit

  dk_base="https://github.com/andornaut/delivery-kit/releases/download/v$dk_version"
  for dk_asset in "delivery-kit-$dk_version.tgz" SOURCE_COMMIT SHA256SUMS; do
    curl --fail --silent --show-error --location \
      --output "$dk_tmp/$dk_asset" "$dk_base/$dk_asset"
  done
  (cd "$dk_tmp" && sha256sum --check SHA256SUMS)
  test "$(tar -xOf "$dk_archive" package/SOURCE_COMMIT)" = "$(cat "$dk_tmp/SOURCE_COMMIT")"
  tar -xzf "$dk_archive" -C "$dk_tmp"
  mkdir -p "$(dirname "$dk_package")"
  rm -rf -- "$dk_package"
  mv "$dk_tmp/package" "$dk_package"
  cat "$dk_tmp/SHA256SUMS" "$dk_package/SOURCE_COMMIT"
  node "$dk_package/dist/cli.js" --version
)
```

### Install on PATH

To call the kit by name in any folder, also install the release globally, with the same archive URL:

```bash
npm install --global --ignore-scripts https://github.com/andornaut/delivery-kit/releases/download/v0.37.1/delivery-kit-0.37.1.tgz
cd /path/to/project && delivery-kit status
delivery-kit status --workspace /path/to/workspace
```

The command works on [the workspace that it finds](../reference/commands.md#workspace), or on the one that
`--workspace` names, and runs the version pinned there. A workspace without a pinned Delivery Kit uses the
global one. Coordination Kit must be installed in the workspace, and also on `PATH` to find the workspace from
another folder.

### Complete commands in bash

With the release [on `PATH`](#install-on-path), add this line to `~/.bashrc`:

```sh
eval "$(delivery-kit completion bash)"
```

With the `bash-completion` package, a file that bash loads at the first Tab does the same without a
delay at the start of each shell:

```sh
mkdir -p ~/.local/share/bash-completion/completions
delivery-kit completion bash > ~/.local/share/bash-completion/completions/delivery-kit
```

Tab then [completes](../reference/commands.md#completion) commands, options, projects and
message addresses, the last two with the `coordination-kit` on `PATH`.

## Configure a project

Write a [`delivery-kit.json`](../reference/configuration.md) in the project's checkout. Set the gate
commands, an optional `cron` schedule and, to deploy, `deploy` for the actual project. Coordination
Kit `session list` names the project by the checkout path. Add `.delivery-kit/` (or `/.*-kit/` for every
kit's state) to the workspace's `.gitignore`; the workspace runner and each project's bus live there
([State](../reference/state.md)).

### A workspace of one project

The project's checkout is the workspace, so its configuration is
`<workspace>/delivery-kit.json`:

```json
{
  "schema": 1,
  "cron": "0 * * * *",
  "gate": ["make lint", "make test"]
}
```

Use the project's own commands in `gate`. For the pushed commit, Delivery Kit watches the newest
run of each push workflow on the delivered branch, excluding the hosted delivery workflow.
Without `deploy`, nothing is deployed. `ci.pollSeconds` and
`ci.timeoutSeconds` default when omitted (see the [basic
example](https://github.com/andornaut/delivery-kit/blob/main/examples/basic/delivery-kit.json)).

### A workspace

Each project that `session list` reports with a path can have delivery. Write `delivery-kit.json` in
that project's checkout. Scheduled projects must have distinct scheduled minutes. Omit `cron` for
one-off-only delivery, or set `enabled: false` to initialize delivery paused. Delivery Kit writes
nothing into the project checkout except gate and Git metadata.

### Cloudflare deployment

[Set up Cloudflare delivery](cloudflare.md) lists the steps for a project that deploys to Cloudflare,
now or after its first delivery.

## Validate and commit the configuration

```sh
node node_modules/@andornaut/delivery-kit/dist/cli.js check
```

`check` validates every delivery project of the workspace and reports scheduled minutes of the week that
projects share ([Commands](../reference/commands.md)). It prints the count of problems, then one `error:` line
for each. Without problems, it prints a line such as `No problems in 3 projects of example`. If a workflow
pins a Delivery Kit commit that the installed release rejects, `check` prints the commit to pin. It warns of a committed file that the [gate](../reference/runner.md#gate) refuses, such as
`AGENTS.md`.

Once `check` reports no problems, commit `delivery-kit.json` and any workflow in the project's checkout.

## Start

Each project runner sends each delivery's final result and every failure to its project's default role.
Only a failure that needs action wakes it. To send every project's failures to
[other recipients](../reference/commands.md#message-recipients), append `--notify ADDRESS` for each
project or role, such as `--notify example/lead`. Repeat the full set on every explicit `runner start`,
including the systemd and launchd examples below.

```sh
node node_modules/@andornaut/delivery-kit/dist/cli.js runner start
```

The runner starts every configured project. On first claim it initializes missing control from
`enabled` (default true). Use [`delivery pause PROJECT --reason TEXT` or `delivery resume PROJECT`](operations.md#pause-and-resume)
to override the default at runtime. Restart the workspace runner to change a cron schedule
([Replace the runner](operations.md#replace-the-runner)).

`status` then reports the runner and each project as `running`
([Read the state](operations.md#read-the-state)). See [Read the log](operations.md#read-the-log) for
what it does. A detached runner does not start again after a reboot: run `runner start` again,
or let [systemd](#run-under-systemd) or [launchd](#run-under-launchd) run it.

### Run under systemd

With a systemd user unit, the runner starts again after a crash and at login, and logs to the journal. One unit file serves
every workspace ([Systemd unit](../reference/runner.md#systemd-unit)). In the workspace's folder and a
login shell, because the unit records its `PATH`, which must find Git, `gh`, `flock` and what the gates
run:

```sh
dk=node_modules/@andornaut/delivery-kit/dist/cli.js
node $dk runner stop
mkdir -p ~/.config/systemd/user
node $dk runner service > ~/.config/systemd/user/delivery-kit@.service
systemctl --user daemon-reload
node $dk runner start
systemctl --user enable "$(systemd-escape --path --template=delivery-kit@.service "$PWD")"
node $dk status
```

- `runner stop` first ends a detached runner, which would keep the unit from starting.
- `runner start` takes the same `--notify` addresses as before. The unit reuses them at each later start.
- `enable` starts the runner at login. Where the home directory is mounted only at login, systemd looks for the
  unit too early: run `runner start`, or Coordination Kit's `session start`, after each login instead.
- systemd stops the runner at the last logout. On a host without logins, `loginctl enable-linger` starts it at
  boot and keeps it.
- `status` names the unit on its first line, and [Read the log](operations.md#read-the-log) has the command for
  its log.

For another workspace, stop its runner, then run the last `runner start` and `enable` lines there. Each workspace
needs Delivery Kit 0.35.0 or later.

The unit also records the path of Node. After Node or `PATH` changes, or when `status` says that the file
differs from what the release prints, write it again, run `daemon-reload`, and replace the runner.

### Run under launchd

On macOS, a launchd agent starts the runner again after a crash and at login. Each workspace has its own file
([Launchd agent](../reference/runner.md#launchd-agent)), whose name is the label in it. In the workspace's
folder and a login shell, because the file records its `PATH`, which must find Git, `gh` and what the gates
run:

```sh
dk=node_modules/@andornaut/delivery-kit/dist/cli.js
node $dk runner stop
mkdir -p ~/Library/LaunchAgents .delivery-kit
node $dk runner service > .delivery-kit/agent.plist
label="$(plutil -extract Label raw .delivery-kit/agent.plist)"
mv .delivery-kit/agent.plist ~/Library/LaunchAgents/"$label".plist
node $dk runner start
node $dk status
```

- `runner stop` first ends a detached runner, which would keep the agent from starting, and unloads an agent
  that is already installed, so that `runner start` reads the new file.
- `runner start` takes the same `--notify` addresses as before. The agent reuses them at each later start.
- launchd starts the runner at each login to the desktop and stops it at logout. After `runner stop`, it stays
  stopped until `runner start` or the next login.
- `status` names the agent on its first line.

The file also records the path of Node and of the workspace. After one of them or `PATH` changes, or when
`status` says that the file differs from what the release prints, run the same commands again. After the
workspace moves, also delete the file with the old label.

## Tell the agents

Add a line such as this to the project's agent instruction file:

```markdown
- Delivery Kit gates, pushes and deploys the local delivered branch on a schedule; do not push. Run
  `node node_modules/@andornaut/delivery-kit/dist/cli.js COMMAND` in the workspace's folder;
  `help` lists the commands, and `delivery show PROJECT [REV]` tells whether a commit has shipped.
```

## Next step

Coordination Kit can start and stop the runner with the agent sessions: see
[its delivery guide](https://github.com/andornaut/coordination-kit/blob/main/docs/guides/delivery.md).
