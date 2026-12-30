# Use cases

An agent normally operates Delivery Kit directly. These Bash examples are optional, read-only
checks you can run to see what happened. You do not need to run them for each delivery.

The examples assume a Coordination Kit workspace with Delivery Kit
[installed with npm](getting-started.md#install-and-pin). In an interactive Bash shell at the
workspace root, set this alias first:

```bash
alias DK='npx --no-install delivery-kit'
```

The alias lasts until you exit that shell.

## Find out why a scheduled delivery is late

You need a project with a delivery schedule in this workspace.

```bash
DK status
```

The `runner:` line shows `running` or `not running`. Find the project by ID and look for a pause,
a failed check or the next delivery time. The `last push` line shows CI and deployment status for
that project's last recorded push, if any. `DK status` does not show a complete delivery history.
See [Operations](operations.md#read-the-state) for details.

A commit merged after the runner captures the delivered branch HEAD normally waits for a later
[scheduled delivery](../reference/runner.md#deliveries). Missed scheduled slots are not replayed.
A one-off delivery can include the commit sooner. A one-off request captures the exact local HEAD
when made. The runner rejects the request if the delivered branch moves before delivery starts.

Less frequent schedules can group more commits per push, which may reduce GitHub API quota use.
There is no guarantee: the runner still watches CI for every push and uses the GitHub API to
poll CI and observe deployments.

## Check for configuration errors before the next delivery

You need a local checkout with `delivery-kit.json` for each project you want to check.

```bash
DK check
```

The summary covers all delivery projects in the workspace. Look for `No problems` or review the
`error:` lines for issues such as two projects scheduled for the same minute. Read any `warning:`
lines even when validation passes. This command does not run the projects' tests.

## See whether the latest commit has shipped

You need the project ID from `DK status` and a local checkout with a valid delivery configuration.
Enter the ID at the prompt.

```bash
printf 'Project ID: ' && IFS= read -r project && DK delivery show "$project"
```

`DK delivery show PROJECT [REV]` reports on one commit from local branches and retained runner
records. It makes no network calls. By default, the first line shows the local HEAD of the
project's delivered branch and its state:

- `merged` means the commit is on that branch.
- `gate-failed` means the commit failed its delivery gate.
- `pushed` means the commit reached the remote, not that it was deployed.
- `deployed` means the last recorded successful deployment included the commit.

The `push` line, when present, shows the CI result for the
[push that shipped the commit](../reference/commands.md#command-semantics). A successful deployment
of a later push also counts if it included the commit.
See [Operations](operations.md#see-whether-a-commit-has-shipped) to check another commit.

Old or missing records can leave the outcome unknown. The runner normally prunes finished
per-commit records after 30 days but [retains the latest and pending records](../reference/state.md#retention).
Neither report verifies what is running on a live service.

If a check failed, follow the
[Coordination Kit walkthrough](https://github.com/andornaut/coordination-kit/blob/main/docs/guides/use-cases.md)
to contact the agent working on the change or ask another agent to review the last commit.
