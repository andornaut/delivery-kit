# Getting started

Delivery Kit requires a Coordination Kit workspace. It delivers only the projects with a
`delivery-kit.json` in their checkout. Run the examples in the workspace's folder unless noted
otherwise. To remove Delivery Kit, see
[Remove Delivery Kit](operations.md#remove-delivery-kit).

## Prerequisites

- [Set up Coordination Kit](https://github.com/andornaut/coordination-kit/blob/main/docs/guides/getting-started.md)
  in the workspace. Run `node node_modules/@andornaut/coordination-kit/dist/cli.js --version --format json`
  and look for `interface` 6. Commands that read the projects report `kit-unsupported` for any other interface.
- Linux or macOS, with Node.js 26.15.1 or later and Git. On Linux, also `flock`.
- Each project needs exactly one [Git remote](../reference/configuration.md#git-settings) on GitHub.
  Its HEAD determines which local branch the runner pushes. If HEAD is missing, run
  `git remote set-head origin --auto` in the checkout, replacing `origin` with your remote's name.
- Git push authentication for that remote in the account that starts the runner, and the GitHub
  CLI (`gh`) logged in to read CI and deployment runs.

## Install and pin

Install [Delivery Kit 0.37.2](https://github.com/andornaut/delivery-kit/releases/tag/v0.37.2)
once in the workspace. Commit `package.json` and `package-lock.json` there.

```bash
npm install --save-dev https://github.com/andornaut/delivery-kit/releases/download/v0.37.2/delivery-kit-0.37.2.tgz
```

### Install without npm

In the workspace's folder, keep `node_modules/` ignored. This example installs the
[Delivery Kit 0.37.2 archive](https://github.com/andornaut/delivery-kit/releases/tag/v0.37.2) and
replaces any existing package directory; stop the workspace runner first when one is running
([Replace the runner](operations.md#replace-the-runner)). Retain the version and the SHA-256 and
source commit it prints as the install pin.

```bash
(
  set -eu
  dk_version=0.37.2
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
npm install --global --ignore-scripts https://github.com/andornaut/delivery-kit/releases/download/v0.37.2/delivery-kit-0.37.2.tgz
cd /path/to/project && delivery-kit status
delivery-kit status --workspace /path/to/workspace
```

The command works on [the workspace that it finds](../reference/commands.md#workspace), or on the one that
`--workspace` names, and runs the version pinned there. A workspace without a pinned Delivery Kit uses the
global one. Coordination Kit must be installed in the workspace, and also on `PATH` to find the workspace from
another folder.

### Complete commands in bash

With the release [on `PATH`](#install-on-path), choose one of these methods. To load the script
when bash starts, add this line to `~/.bashrc`:

```sh
eval "$(delivery-kit completion bash)"
```

Alternatively, with the `bash-completion` package, load it on the first Tab:

```sh
mkdir -p ~/.local/share/bash-completion/completions
delivery-kit completion bash > ~/.local/share/bash-completion/completions/delivery-kit
```

Tab then [completes](../reference/commands.md#completion) commands, options, projects and
message addresses, the last two with the `coordination-kit` on `PATH`.

## Configure a project

Run `node node_modules/@andornaut/coordination-kit/dist/cli.js session list --format json` to find
the `path` of each project. Create [`delivery-kit.json`](../reference/configuration.md) in each
checkout you want to deliver.

Add `.delivery-kit/` to the workspace's `.gitignore` (or `/.*-kit/` for all kits).
The runner keeps its [state](../reference/state.md) there, including each project's records and logs.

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

This schedule runs on the hour in the system time zone. Replace `make lint` and `make test`
with your own checks. They run in order in a separate worktree on the host.
If a check needs a container, use a command that starts one.

After a push, the runner watches the newest run of each push workflow on the delivered branch,
excluding the hosted delivery workflow. By default it checks every minute for up to 30 minutes.
See [`ci`](../reference/configuration.md#project-delivery-kitjson) to change `pollSeconds` or `timeoutSeconds`.
The [basic example](https://github.com/andornaut/delivery-kit/blob/main/examples/basic/delivery-kit.json)
omits `deploy`, so delivery ends with CI.

### A workspace

Give each scheduled project a different time. Even paused projects must have
[non-overlapping schedules](../reference/configuration.md#project-delivery-kitjson).
Omit `cron` to deliver only on request. Set `"enabled": false` to start a project paused.

### Cloudflare deployment

[Set up Cloudflare delivery](cloudflare.md) lists the steps for a project that deploys to Cloudflare,
now or after its first delivery.

## Validate and commit the configuration

```sh
node node_modules/@andornaut/delivery-kit/dist/cli.js check
```

`check` validates every delivery project of the workspace, including schedule conflicts and workflow pins
([Problems](../reference/commands.md#problems)). Fix each `error:` before starting. For a rejected
workflow pin, `check` prints the commit to pin.

Read the `warning:` lines even when `check` reports no problems. A missing project folder means the runner
will skip that project. A `tracked-path-forbidden` warning means the [gate](../reference/runner.md#gate)
will refuse commits that contain that path. Untracked agent instructions do not affect the gate.

Commit `delivery-kit.json` and any workflow in the project's checkout.

## Start

The runner loads all configured projects at startup. When it first creates a project's control record,
delivery is enabled unless you set `"enabled": false`.
You can [pause or resume](operations.md#pause-and-resume) even before the first start.
That choice survives restarts. [Replace the runner](operations.md#replace-the-runner) to apply a new schedule.

Each project's default role gets final results and failures. Failures wake it, except
[repeated ones](../reference/runner.md#repeated-failures).
For [other recipients](../reference/commands.md#message-recipients) of failures, append `--notify ADDRESS`
for each project or role, such as `--notify example/lead`. Repeat the full set on every explicit
`runner start`, including the systemd and launchd examples below. Omitting `--notify` clears the list.

To start automatically at login, go straight to [systemd](#run-under-systemd) or [launchd](#run-under-launchd).
Otherwise, start the runner now and after each reboot:

```sh
dk=node_modules/@andornaut/delivery-kit/dist/cli.js
node $dk runner start
node $dk status
```

With any of these methods, [check that the runner and each project are `running`](operations.md#read-the-state).
See [Read the log](operations.md#read-the-log) for what the runner does.

### Run under systemd

A [systemd user unit](../reference/runner.md#systemd-unit) starts the runner at login, restarts it
after a crash and sends logs to the journal. One unit file serves every workspace. Before replacing
it, check that each workspace has Delivery Kit 0.35.0 or later.

Run these commands in a login shell in the workspace's folder. The unit records the shell's `PATH`,
which must find Git, `gh`, `flock` and the tools the gates use:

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
- Add each `--notify ADDRESS` to `runner start`. Automatic starts reuse that list.
- `enable` starts the runner at login. Where the home directory is mounted only at login, systemd looks for the
  unit too early: run `runner start`, or Coordination Kit's `session start`, after each login instead.
- systemd stops the runner at the last logout. On a host without logins, `loginctl enable-linger` starts it at
  boot and keeps it.
- `status` names the unit on the `runner:` line. See [Read the log](operations.md#read-the-log) for
  the journal commands.

For another workspace, stop its runner, then run the `runner start` and `enable` lines there.

The unit also records the path of Node. After Node or `PATH` changes, or when `status` says that the file
differs from what the release prints, write it again, run `daemon-reload`, and replace the runner.

### Run under launchd

On macOS, a [launchd agent](../reference/runner.md#launchd-agent) starts the runner at login and
restarts it after a crash. Each workspace has its own file, named after its label.

Run these commands in a login shell in the workspace's folder. The file records the shell's `PATH`,
which must find Git, `gh` and the tools the gates use:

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
- Add each `--notify ADDRESS` to `runner start`. Automatic starts reuse that list.
- launchd starts the runner at each login to the desktop and stops it at logout. After `runner stop`, it stays
  stopped until `runner start` or the next login.
- `status` names the agent on the `runner:` line.

The file also records the path of Node and of the workspace. After one of them or `PATH` changes, or when
`status` says that the file differs from what the release prints, run the same commands again. After the
workspace moves, also delete the file with the old label.

## Tell the agents

Add a line such as this to the project's agent instruction file:

```markdown
- Merge finished work locally. Leave pushes to Delivery Kit.
  In the workspace's folder, run `node node_modules/@andornaut/delivery-kit/dist/cli.js COMMAND`.
  Use `help` to list commands and `delivery show PROJECT [REV]` to check a commit.
```

## Next step

Coordination Kit can start and stop the runner with the agent sessions: see
[its delivery guide](https://github.com/andornaut/coordination-kit/blob/main/docs/guides/delivery.md).
