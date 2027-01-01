# Use cases

You or your agent can [check a delivery](#read-only-checks) without changing anything.
Run the [delivery actions](#delivery-actions) only when you want to change what the runner does.
Scheduled deliveries need no manual steps.

In interactive Bash, start in the workspace where you
[installed Delivery Kit with npm](getting-started.md#install-and-pin). Use the same shell throughout.

```bash
alias DK='npx --no-install delivery-kit'
DK status
```

Replace `PROJECT` with the project ID from `DK status`. Each project needs a `delivery-kit.json`
in its checkout.

## Delivery actions

### Request a one-off delivery before the next schedule

Suppose you've merged a fix and want to push it now. Check the local tip of the
[delivered branch](../reference/configuration.md#git-settings) with `DK delivery show PROJECT`.
Only request delivery if you're ready to push **all** the unpushed commits up to that tip.

```bash
DK delivery ship PROJECT
```

Save the `head` SHA from the receipt. A new request is `pending`. If you join one in progress,
you may see `started`. The runner applies the usual [delivery rules](../reference/runner.md#deliveries).
A failed gate leaves the commit unpushed.

- If the project is paused, the request waits for [resume](#pause-and-resume-delivery-during-a-hold).
- If the branch moves before delivery starts, the runner rejects the request. Check the new tip
  before requesting it.
- If you see `head-pushed`, the commit has already been pushed. An
  [interrupted push](operations.md#request-a-one-off-delivery) can still need a request to finish recording the result.

To follow the original commit even after another merge, replace `REV` with the receipt's `head`.

```bash
DK delivery show PROJECT REV
```

### Pause and resume delivery during a hold

Pause before the review starts. Give a reason so others can see why delivery is on hold.

```bash
DK delivery pause PROJECT --reason "Hold for the release review"
```

The runner starts no new scheduled or requested deliveries for this project. Work already
underway, including checks, CI and deployment, continues. After the review, resume delivery.

```bash
DK delivery resume PROJECT
```

Both commands print the new setting. It [survives a restart](operations.md#pause-and-resume).

### Recheck failed CI after GitHub reruns

Use this when Delivery Kit recorded `failure` for the last push. Rerun the failed jobs on
GitHub first. Once they pass, ask the runner to read the results again.

```bash
DK delivery recheck PROJECT
```

The runner checks once, even if delivery is paused. It doesn't rerun jobs or deploy.
The command waits up to 90 seconds.

- If every run passed, the command exits 0 and the runner records success.
- If CI stays unchanged, the command exits 1. Look for the reason on stderr or in the
  `reason` field with `--format json`.
- If the runner is stopped or the wait expires, the command exits 1 with a diagnostic on
  stderr. The request stays pending. A stopped runner checks it at the next start.
  After a timeout, repeat the command to wait for the same request.

See [Respond to a blocked delivery](operations.md#respond-to-a-blocked-delivery) for recovery and
[Command semantics](../reference/commands.md#command-semantics) for the request outcomes.

## Read-only checks

### Find out why a scheduled delivery is late

```bash
DK status
```

The `runner:` line shows `running` or `not running`. Find the project by ID and look for a pause,
a failed check or the next delivery time. The `last push` line shows CI and deployment status for
that project's last recorded push, if any. `DK status` does not show a complete delivery history.
See [Operations](operations.md#read-the-state) for details.

If you merged during a delivery, your commit usually waits for the next one.
The runner skips missed times. See [how scheduled deliveries batch commits](../../README.md#how-scheduled-deliveries-batch-commits).

### Check for configuration errors before the next delivery

```bash
DK check
```

The summary covers all delivery projects in the workspace. Look for `No problems` or review the
`error:` lines for issues such as two projects scheduled for the same minute. Read any `warning:`
lines even when validation passes. This command does not run the projects' tests.

### See whether the latest commit has shipped

```bash
DK delivery show PROJECT
```

The first line shows the local tip of the delivered branch and its state. To check another
commit, add its SHA, branch or tag. After a rebase or cherry-pick, use the SHA on the delivered branch.

- `unmerged` means the commit hasn't reached that local branch.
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
Both reports use local records. Neither checks the live service.

If a check failed, follow the
[Coordination Kit walkthrough](https://github.com/andornaut/coordination-kit/blob/main/docs/guides/use-cases.md)
to contact the agent working on the change or ask another agent to review the last commit.
