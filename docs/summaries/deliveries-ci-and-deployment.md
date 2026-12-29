---
title: Deliveries, CI and deployment
read-when: You change which commit is delivered, the push, the CI watch or recheck, a pending deployment or what a delivery event reports
updated: 2026-12-29
---

## Current state

At a scheduled minute, or for a `delivery ship` request, a project runner reads the local HEAD of the
delivered branch, gates that exact commit in a detached worktree and pushes it by fast-forward. It
then watches the other push workflow runs of the commit and observes its hosted deployment, if it has
one. A failed gate is recorded, and no schedule gates the commit while that record is kept, for
[30 days](../reference/state.md#retention); the next commit fixes forward, or
`delivery ship` gates the same commit again. The
[runner reference](../reference/runner.md#deliveries) has each step and
[Cloudflare delivery](../reference/cloudflare-delivery.md) the hosted part. The rules of both are in
[Gate and source admission](gate-and-source-admission.md) and
[Hosted Cloudflare delivery](hosted-cloudflare-delivery.md).

## Decisions

### One commit

- A delivery reads the branch once and uses that commit for the gate and the push, also when the
  branch advances meanwhile. A request governs the exact commit it captured: a branch that has moved
  rejects the request (`request_rejected`), while a branch that cannot be read reports
  `main_blocked` (dk-0038, [deliveries](../reference/runner.md#deliveries)).
- `attempt_captured` is logged only once the commit is certain: after source admission and before
  the first gate command, or, for a docs-only delivery, once its push is chosen, which the line
  names. An idle minute, a rejected request or a failed admission logs none, so the event is
  evidence of the commit chosen for the gate or push (dk-0036).

### Push

- Every push disables Git's `push.followTags` so it can publish only the delivered branch and, when
  required, its admission tag (dk-0173).
- The runner writes `push-intent.json` before it pushes and removes it once the outcome is recorded.
  The next delivery settles one that is left, so a push that landed but was not recorded keeps its events and CI watch (dk-0121,
  [deliveries](../reference/runner.md#deliveries)). An invalid or unreadable intent holds the next push until
  repaired. If CI passed before recovery recorded a skipped deployment, recovery reports that result (dk-0178).
- The read of the remote branch before the gate has a 25-second deadline that ends Git and its transport together,
  since a stalled SSH connection would otherwise hold the delivery. A timeout is reported as
  `fetch_blocked` before anything is gated (dk-0107).
- An unexpected error ends one delivery and is reported; the project runner keeps its schedule. A
  project runner that stops for another reason is not restarted (dk-0121).

### CI

- The watch rejects inconsistent page totals and incomplete or oversized pages. Its polling
  sleep ends at the deadline even if the configured interval is longer (dk-0173).
- CI passes when every push run of the commit has passed or was skipped, except the hosted delivery
  workflow. No check names are configured, so a job of the wrong workflow cannot satisfy a name, and
  a docs-only commit cannot ship earlier code whose checks failed (dk-0125).
- A commit without a push run passes only after a settle time of 120 seconds, because GitHub can
  create a run late (dk-0125, [deliveries](../reference/runner.md#deliveries)).
- A run that a later push cancelled makes the delivery superseded, not failed, because projects may
  cancel superseded runs. The later commit must descend from the watched one, and any other failed
  run beside it still fails the delivery (dk-0126).
- Delivery Kit never reruns a GitHub run, also after a transient failure (dk-0126). After someone reruns
  it, `delivery recheck` records the success, but only after it has read GitHub (dk-0141).
- The project runner is the only writer of CI state, so `delivery recheck` leaves a request in
  `ci/recheck.json` and waits up to 90 seconds for the result, which its caller needs. One request
  file is enough, since only the last push can be rechecked: a request for the same commit joins the
  pending one, and one for another commit replaces it. A pause does not hold a recheck back (dk-0141).
- A recheck stays pending when the runner cannot read the last push or CI status, so the next
  observation can retry it. If another push lands during the query, the runner leaves the earlier
  commit's CI result unchanged (dk-0173).
- A recheck that a shutdown cuts short stays pending for the next runner (dk-0141,
  [recheck](../../src/runner/post-push/ci-recheck.ts)).
- A GitHub query that fails during a watch is in the runner log at once, with its repeats at `debug` and its end,
  so an outage shows before the watch times out (dk-0171).

### Docs-only ranges

- A range that changes only `docs/` is pushed without a gate and never deployed, but its CI is
  watched. While a deployment is pending, the range is delivered like any other, with the full gate,
  and its push supersedes that deployment (dk-0014,
  [deliveries](../reference/runner.md#deliveries)).
- A docs-only push skips jobs, which is why the CI watch accepts them. A workflow that
  filters by path must skip a job only when its classification says so, and run it when the
  classification fails (dk-0014, dk-0024).

### Pending deployments

- A read error on a prepared or pending receipt stops the operation that needs it. Only a missing
  file or an empty pending receipt counts as absent for delivery (dk-0173).
- Operations on the pending deployment run one at a time in their own queue, separate from
  `delivery.lock`, so a finished CI watch, the observer and a scheduled retry never handle the same
  deployment at once (dk-0038).
- A remote lookup that fails leaves the pending deployment and the runner in place for the next
  observation (dk-0038).
- A GitHub quota refusal makes the deployment observer wait until the time that GitHub names, or with a
  growing delay when it names none, instead of asking every minute (dk-0109,
  [remote deployment](../../src/runner/post-push/remote-deploy.ts)).

### Reports

- A failure that is tried again is a warning once, then `debug` until its cause changes or it ends, so a
  long outage does not hide other lines (dk-0168, [log](../reference/runner.md#log)).
- Without a schedule, a report names `delivery ship PROJECT` as what tries again, because no delivery follows by
  itself (dk-0171).
- A message that cannot be queued is logged and does not stop the delivery (dk-0025).
- The `work` list of a `deploy_success` or `deploy_skipped` event starts at the last commit that
  completed, not at the previous push, so the items of a superseded commit appear on the later one
  (dk-0025, [events](../reference/runner.md#events)).

## Limits

- After a CI timeout or authentication failure, restarting the runner leaves the watch stopped.
  Without a schedule, the watch resumes on the next delivery request for a new HEAD, since
  `delivery ship` refuses the last pushed commit and `delivery recheck` requires a recorded CI
  failure (dk-0173, [CI watches](../../src/runner/post-push/ci.ts)).
- `status` does not show a pending recheck, and the wait of `delivery recheck` has no option (dk-0141).
- A request whose child process is stopped by a signal from outside, while the runner keeps running,
  ends as `finished` with a nonzero `delivery_exit`. Only a shutdown or crash leaves it `started`
  (dk-0125, [deliver](../../src/runner/delivery/deliver.ts)).
- A push whose paths all match `deploy.skipPattern` supersedes an earlier pending deployment but is
  not deployed itself, so the earlier change waits for the next push that deploys (dk-0014,
  [deploy](../../src/runner/post-push/deploy.ts)).
