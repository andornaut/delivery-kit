# Use cases

An agent normally operates Delivery Kit directly. These Bash examples are optional. Read-only
checks inspect records. Delivery actions change state; run them only when you intend that change.
Scheduled deliveries do not require these manual steps.

The examples assume a Coordination Kit workspace with Delivery Kit
[installed with npm](getting-started.md#install-and-pin). In an interactive Bash shell at the
workspace root, set this alias first:

```bash
alias DK='npx --no-install delivery-kit'
```

The alias lasts until you exit that shell.

## Delivery actions

### Request a one-off delivery before the next schedule

You need the project ID from `DK status`, a local checkout with a valid delivery configuration, and an
unpushed HEAD on its delivered branch. Enter the ID at the prompt. Run the command only when you
intend to authorize delivery of that HEAD.

```bash
printf 'Project ID: ' && IFS= read -r project
DK delivery ship "$project"
```

The command records a user-authorized request and prints a receipt with `schema`, `head`,
`projectId`, `state` and `workspace`. A new request has state `pending`; joining an active request
can return `started`. The runner applies the normal gate rules to the exact captured HEAD and pushes it
by fast-forward only if those rules permit it. After a push, the runner observes CI and any hosted
deployment. A required gate failure leaves the commit unpushed. This is not a direct deployment command and
does not bypass the normal checks.

An already pushed HEAD is normally refused with `head-pushed` unless an interrupted push intent
remains for the runner to resolve. See [Operations recovery](operations.md#request-a-one-off-delivery)
for that case. If the branch moves before delivery starts, the runner rejects the request. On a
paused project, the request waits for delivery resume. Later, `DK delivery show "$project"` inspects
the current delivered-branch HEAD because `REV` is omitted. That HEAD may have moved. To inspect the
exact requested commit, use `DK delivery show PROJECT REV`, with `PROJECT` as the project ID and
`REV` as the receipt's `head` SHA.

See [Command semantics](../reference/commands.md#command-semantics) and
[Deliveries](../reference/runner.md#deliveries) for the request and delivery rules.

### Pause and resume delivery during a hold

You need the project ID from `DK status` and an existing `delivery-kit.json` in the project's
checkout. Enter the ID at the prompt.

```bash
printf 'Project ID: ' && IFS= read -r project
DK delivery pause "$project" --reason "Hold for the release review"
```

Pause requires a reason and prevents admission of new scheduled and requested deliveries. It does
not stop an admitted gate, CI watch or deployment, and it does not start or stop the runner. The
expected output is the desired control record.

Later, in the same shell, resume delivery:

```bash
DK delivery resume "$project"
```

Resume admits deliveries again and prints the desired control record. See
[Pause and resume](operations.md#pause-and-resume) in Operations for details.

### Recheck failed CI after GitHub reruns

You need the project ID, an existing `delivery-kit.json` in the project's checkout, and a last
recorded push with CI `failure`. Enter the ID at the prompt. For a successful recheck, the
recommended timing is after the GitHub reruns of its failed jobs have passed, but the command does
not require that timing.

```bash
printf 'Project ID: ' && IFS= read -r project
DK delivery recheck "$project"
```

The command asks the runner to re-read those runs once and waits up to 90 seconds. Success requires
every run to pass and exits 0. An unchanged result exits 1 and includes a reason in the receipt.
When the project runner is not running or the 90-second wait expires, the command exits 1 with the
request still pending and a diagnostic on stderr rather than a reason in the receipt. If the project
runner is not running, the next runner start performs the recheck.

After a wait expires, repeating the command waits on the same request. It does not rerun GitHub jobs
or directly deploy. Paused delivery does not hold back the recheck.

See [Respond to a blocked delivery](operations.md#respond-to-a-blocked-delivery) for recovery and
[Command semantics](../reference/commands.md#command-semantics) for the request outcomes.

## Read-only checks

### Find out why a scheduled delivery is late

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

### Check for configuration errors before the next delivery

You need a local checkout with `delivery-kit.json` for each project you want to check.

```bash
DK check
```

The summary covers all delivery projects in the workspace. Look for `No problems` or review the
`error:` lines for issues such as two projects scheduled for the same minute. Read any `warning:`
lines even when validation passes. This command does not run the projects' tests.

### See whether the latest commit has shipped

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
