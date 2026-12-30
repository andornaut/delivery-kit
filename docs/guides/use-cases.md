# Use cases

These read-only examples assume a Coordination Kit workspace with Delivery Kit
[installed with npm](getting-started.md#install-and-pin). Run them in the same interactive Bash
shell at the workspace root. Set this alias first:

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
a failed check or the next delivery time. The `last push` line, when present, shows CI and
deployment status. See [Operations](operations.md#read-the-state) for details.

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

The first line shows the latest local commit on the project's delivered branch. `merged` means
it is on that branch, `gate-failed` means it failed the project's checks, `pushed` means it reached
the remote and `deployed` confirms deployment. The next line shows CI and deployment results when
available. See [Operations](operations.md#see-whether-a-commit-has-shipped) to check another commit.

If a check failed, follow the
[Coordination Kit walkthrough](https://github.com/andornaut/coordination-kit/blob/main/docs/guides/use-cases.md)
to contact the agent working on the change or ask another agent to review the last commit.
