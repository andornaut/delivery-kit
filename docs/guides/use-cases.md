# Use cases

These read-only examples assume a Coordination Kit workspace with Delivery Kit installed as in
[Getting started](getting-started.md). Run them in the same terminal at the workspace root. Set
`dk` once:

```sh
dk=node_modules/@andornaut/delivery-kit/dist/cli.js
```

## Find out why a scheduled delivery is late

You need a project with a delivery schedule in this workspace.

```sh
node "$dk" status
```

The `runner:` line shows `running` or `not running`. Find the project by ID and look for a pause,
a failed check or the next delivery time. The `last push` line, when present, shows CI and
deployment status. See [Operations](operations.md#read-the-state) for details.

## Check for configuration errors before the next delivery

You need a local checkout with `delivery-kit.json` for each project you want to check.

```sh
node "$dk" check
```

The summary covers all delivery projects in the workspace. Look for `No problems` or review the
`error:` lines for issues such as two projects scheduled for the same minute. Read any `warning:`
lines even when validation passes. This command does not run the projects' tests.

## See whether the latest commit has shipped

You need the project ID from `status` and a local checkout with a valid delivery configuration.
Enter the ID at the prompt.

```sh
printf 'Project ID: ' && IFS= read -r project && node "$dk" delivery show "$project"
```

The first line shows the latest local commit on the project's delivered branch. `merged` means
it is on that branch, `gate-failed` means it failed the project's checks, `pushed` means it reached
the remote and `deployed` confirms deployment. The next line shows CI and deployment results when
available. See [Operations](operations.md#see-whether-a-commit-has-shipped) to check another commit.
