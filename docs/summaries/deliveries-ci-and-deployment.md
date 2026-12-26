---
title: Deliveries, CI and deployment
read-when: You change which commit is delivered, the gate, the push, the CI watch, a pending deployment or what a delivery event reports
updated: 2026-12-25
---

## Current state

At a scheduled minute, or for a `delivery ship` request, a project runner reads the local HEAD of the
delivered branch, gates that exact commit in a detached worktree and pushes it by fast-forward. It
then watches the other push workflow runs of the commit and observes its hosted deployment, if it has
one. A failed gate is recorded, and the commit is not gated again while that record is kept, for
[30 days](../reference/state.md#retention); the next commit fixes forward. The
[runner reference](../reference/runner.md#deliveries) has each step and
[Cloudflare delivery](../reference/cloudflare-delivery.md) the hosted part.

## Decisions

### One commit

- A delivery reads the branch once and uses that commit for the gate and the push, also when the
  branch advances meanwhile. A request governs the exact commit it captured: a branch that has moved
  rejects the request (`request_rejected`), while a branch that cannot be read reports
  `main_blocked` (dk-0038, [deliveries](../reference/runner.md#deliveries)).
- `attempt_captured` is logged only once the commit is certain: after source admission and before
  the first gate command, or, for a docs-only delivery, once its push is chosen, which the detail
  names. An idle minute, a rejected request or a failed admission logs none, so the event is
  evidence of the commit chosen for the gate or push (dk-0036).

### Docs-only ranges

- A range that changes only `docs/` is pushed without a gate and never deployed, but its CI is
  watched. While a deployment is pending, the range is delivered like any other, with the full gate,
  and its push supersedes that deployment (dk-0014,
  [deliveries](../reference/runner.md#deliveries)).
- A `skipped` run or job passes the CI watch, since a docs-only push skips jobs. A workflow that
  filters by path must skip a job only when its classification says so, and run it when the
  classification fails (dk-0014, dk-0024).

### Pending deployments

- Operations on the pending deployment run one at a time in their own queue, separate from
  `delivery.lock`, so a finished CI watch, the observer and a scheduled retry never handle the same
  deployment at once (dk-0038).
- A remote lookup that fails leaves the pending deployment and the runner in place for the next
  observation (dk-0038).

### Reports

- A message that cannot be queued is logged and does not stop the delivery (dk-0025).
- The `work` list of a `deploy_success` or `deploy_skipped` event starts at the last commit that
  completed, not at the previous push, so the items of a superseded commit appear on the later one
  (dk-0025, [events](../reference/runner.md#events)).

## Limits

- After a passing gate only Git status and the files it reports are compared. A gate command that
  moves HEAD and leaves a clean tree is not noticed; the admitted commit is still the one pushed
  (dk-0031, [gate](../../src/gate/gate.ts)).
- A gate command that fails because a registry or network is down counts as a failed gate, so the
  commit is not retried while its record exists (dk-0049, [gate](../reference/runner.md#gate)).
- A push whose paths all match `deploy.skipPattern` supersedes an earlier pending deployment but is
  not deployed itself, so the earlier change waits for the next push that deploys (dk-0014,
  [deploy](../../src/runner/post-push/deploy.ts)).
