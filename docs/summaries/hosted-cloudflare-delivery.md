---
title: Hosted Cloudflare delivery
read-when: You change the reusable Cloudflare workflow, its actions, admission, the Build Output checks, cf or the pins of callers
updated: 2026-12-29
---

## Current state

For a project with `deploy`, the runner pushes the gated commit together with an admission tag. The
project's caller workflow runs Delivery Kit's reusable workflow, which checks the admission, builds the
commit without credentials and deploys the validated output from a protected job. The runner only
observes the result. [Protected Cloudflare delivery](../reference/cloudflare-delivery.md) has the
interface and checks, and the [setup guide](../guides/cloudflare.md) the steps.

## Decisions

### Admission

- GitHub Actions builds and deploys; the runner never uploads (dk-0071, dk-0080).
- The branch and the tag `delivery-kit-admitted/<sha>` are pushed in one atomic operation, so a
  rejected push advances neither. Pushes without a gate and pushes that match `skipPattern` get no tag
  (dk-0071, [push](../../src/runner/delivery/push.ts)).
- A tag that is confirmed missing skips the build and the deployment. Any other uncertain answer fails
  the eligibility job instead of skipping (dk-0073).
- The admission check is also a read-only action for a project's own test workflow, which can then
  skip its build for an admitted push. Any result but `admitted` keeps that build
  (dk-0074, [admission action](../../.github/actions/delivery-admission/action.mjs)).
- The workflow reads the repository's default branch from GitHub and names no branch itself (dk-0123).

### Build and credentials

- The build job runs the project's own command without credentials. It does not run `cf build`, because
  a project's Vite root can differ from the repository root (dk-0080).
- The build job checks the Build Output against an allowlist, and the protected job checks it again
  before it runs `cf deploy --prebuilt` with the kit's locked `cf`. No project code runs in the job that
  can read the token (dk-0080).
- `cf` never gets `--force`, so it refuses to overwrite conflicting remote changes (dk-0080,
  [cf environment](../reference/cloudflare-delivery.md#deployable-data-and-tools)).
- Only the deploy step receives the Cloudflare token, from the caller's `production` environment. An
  empty value fails with a message before `cf` starts (dk-0075).

### Checks before the upload

- The protected job waits for the newest push run of each eligible workflow for the commit. Like the
  runner's [CI watch](deliveries-ci-and-deployment.md#ci), it treats a cancellation by a later push
  as supersession (dk-0125, dk-0126).
- A GitHub read in the build and deploy jobs is retried twice on a 5xx status, a network error or a
  timeout, and not on a 4xx (dk-0139). The admission action retries only a 404, while the tag may not
  be visible yet ([admission](../reference/cloudflare-delivery.md#admission-and-retry)).

### Maintenance

- Callers pin a full release commit. A pin stays valid while the hosted code is unchanged, so splitting
  or tidying the workflow files costs every caller a new pin (dk-0151, dk-0154).
- The workflow's tools have their own lockfile in `.github/cloudflare-delivery`, separate from
  the package's (dk-0076).

## Limits

- The protected job ignores runs outside its [workflow filename pattern](../reference/cloudflare-delivery.md#caller-interface),
  even if the local watch counts them. It requires a complete listing of at most 100 push runs
  ([workflow](../../.github/cloudflare-delivery/workflow.mjs)).
- GitHub and Cloudflare cannot make the last branch check and the upload one transaction
  ([admission](../reference/cloudflare-delivery.md#admission-and-retry)).
- The supersession of a hosted run is tested with fixtures only; its first real run was still open when
  it was released (dk-0126).
