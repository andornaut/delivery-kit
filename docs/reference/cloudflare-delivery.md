# Protected Cloudflare delivery

A project's caller workflow, `.github/workflows/delivery-artifact.yml`, builds and deploys commits
that Delivery Kit admits for deployment. [Set up Cloudflare delivery](../guides/cloudflare.md) lists the steps to
add it. The caller pins the full commit of a Delivery Kit release that
[`check`](commands.md#problems) accepts; the pin stays valid until a release changes the hosted
code. Call `.github/workflows/cloudflare-delivery.yml` only on pushes to the repository's default
branch. The [example](https://github.com/andornaut/delivery-kit/tree/main/examples/cloudflare-delivery)
checks `github.ref_name` against `github.event.repository.default_branch`.

The reusable workflow accepts no other caller path. When a deployment is needed, the runner checks
that the gated commit contains the caller file before pushing. Keep the caller job name
`Protected delivery`. The runner looks for these exact job names:

- `Protected delivery / Check delivery admission`
- `Protected delivery / Build delivery artifact`
- `Protected delivery / Deploy to Cloudflare`

## Caller interface

| Input         | Meaning                                                                                                                                                                  |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| build_command | Locked install and release build, run in the exact project checkout without production credentials. It writes the Build Output to .cloudflare/output/v1 in the checkout. |
| worker_name   | Optional Worker name, by default the caller repository's name. The Build Output must declare exactly this name.                                                          |

Before upload, the protected job waits for the newest push run of each workflow for the exact
commit on the delivered branch, excluding the delivery caller and the reusable workflow. Each run
and its jobs must pass or be skipped. If there are no other push runs, the wait ends two minutes
after the caller's run was created.

The protected job rejects an incomplete run listing or one with more than 100 runs.

A later push can cancel an earlier run in a `cancel-in-progress` group. The workflow treats the
earlier delivery as superseded only when every unsuccessful run meets both conditions.

1. Cancellation was the only problem. Every job that didn't pass or skip was cancelled.
   The run concluded `cancelled`, or it had cancelled jobs and concluded `failure`, `success` or `skipped`.
2. The same workflow has a newer push run on the delivered branch for a descendant of the
   admitted commit. GitHub must return `ahead` for `compare/<admitted>...<later>`.

A missing match, an unrelated commit, a run on another branch or a failed lookup fails the delivery.
Delivery Kit never reruns a workflow.

On supersession, the deciding step logs `Delivery superseded`, sets `DELIVERY_SUPERSEDED` and its
`superseded` output to the later commit, then skips the rest of the job without failing.

- If this happens at build admission, the Deploy to Cloudflare job is skipped.
- If it happens at deploy admission or during the wait, the deploy step is skipped. It runs only
  when the wait reports `passed`.

If the branch has advanced, admission uses the same rule. Incomplete runs keep the wait polling
but fail admission outside the wait. Unless supersession explains the move, the delivery fails.

Grant the caller read access to contents, actions and checks. Set the caller repository's
`DELIVERY_ADMISSION_ACTOR_ID` to the numeric GitHub account ID that pushes the branch and admission
tag together. Eligibility fails and names the variable if it's missing or invalid.

Map the `production` environment secret by name in the calling job.

```yaml
secrets:
  CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}
```

The mapping is required even for a secret defined only in an environment.
The reusable workflow's Deploy to Cloudflare job selects production and
passes the resolved value to its deploy step. An empty value fails before
cf starts. [GitHub reusable workflow secret bindings](https://docs.github.com/en/enterprise-cloud@latest/actions/how-tos/reuse-automations/reuse-workflows#using-inputs-and-secrets-in-a-reusable-workflow)

## Admission and retry

The reusable workflow reads the current default branch from GitHub for each check. It verifies
the push, workflow runs and branch head against that branch. The admission action takes the branch
from the push event. Neither needs project configuration.

| GitHub API reader | Timeout per read | Retries                                                                                   |
| ----------------- | ---------------- | ----------------------------------------------------------------------------------------- |
| Reusable workflow | 25 seconds       | Twice, after 2 and 5 seconds, on 5xx, network errors or timeout. A 4xx fails immediately. |
| Admission action  | 10 seconds       | Only a 404 while waiting for the tag to appear.                                           |

The read-only eligibility job checks the exact default-branch push, actor and lightweight
`refs/tags/delivery-kit-admitted/<sha>` tag. A confirmed missing tag skips both
jobs. For the runner's actor, eligibility retries 404s for 30 seconds to
allow for ref visibility after the atomic push. An unreadable ref or one
with a wrong target fails eligibility. If visibility takes longer than the
bounded wait, the runner must treat the skipped deploy as a failed
admitted delivery. A subsequent full rerun can pick up the visible tag.

The admitted jobs check the original push actor, workflow identity, exact SHA, current
default-branch head and marker. They rely on the operator's [branch, tag and environment
protection](../guides/cloudflare.md). Marker retention stays with the operator and runner.

The build uploads the validated Build Output directory, including hidden assets, and a root
manifest from the build checkout as one immutable artifact per producing attempt and run.
The deploy job checks the artifact ID, recorded SHA-256 and successful producing job against
GitHub, then downloads the artifact with digest verification.

- Rerun Deploy to Cloudflare alone to reuse the artifact. This fails if the artifact has expired.
- Include the build in the rerun to produce a new artifact.

GitHub serializes production jobs within the caller repository. After the
environment wait, the deploy job checks admission and polls every 30 seconds until those
runs pass. A queued or running run is waited for. Any other run or job conclusion fails the
deploy, except a cancellation that a later push superseded. It binds each job to its GitHub Actions
check in that run's check suite and lists the runs again to confirm that none changed meanwhile. A
failed-jobs-only rerun keeps the newest result for each job name across the last ten attempts of
the same run. The runner admits only commits that need deployment.

The final branch and marker reads happen immediately before the credential-bearing
step. GitHub and Cloudflare cannot make those reads and the upload one atomic
transaction. The production queue covers this workflow's jobs in one repository.
Each caller owns its Cloudflare Worker target.

## Job time limits

- Admission has 3 minutes for the pinned action checkout and read-only ref check.
  The check allows up to 30 seconds for the admission tag to become visible.
- Build has 30 minutes for tool setup, the caller's locked install and build,
  and artifact preparation and upload.
- Deploy has 40 minutes for tool setup, artifact validation and staging, the
  wait for the other push runs and the cf upload. That wait has its own
  30-minute limit inside the job budget.

## Preserve the build check for other events

A required test workflow can use the read-only `.github/actions/delivery-admission` composite
action pinned to a Delivery Kit release commit that `check` accepts. Give the step an ID, grant
contents read access, and pass the repository's `DELIVERY_ADMISSION_ACTOR_ID` as
`admission_actor_id`. Call it on default-branch pushes before the existing build step. Keep its
required job and tests for every existing trigger.

Run the existing build check when the action's `state` output is anything
other than `admitted`. This includes a skipped action on a pull request,
`absent` and `indeterminate`. Use a step-level `continue-on-error: true`
for this read-only probe so that an unexpected probe failure also leaves the
build check in place. The production workflow applies its own stricter admission
and check verification before upload.

## Docker for project workflows

A project's own workflows can use the composite action `.github/actions/setup-delivery-docker`, pinned
to a Delivery Kit release commit that `check` accepts. It installs Docker 29.10.2 and Buildx 0.39.1
with the Docker driver, takes no inputs and needs no permissions. The protected build job runs the
same action, so tests and the delivery build use one toolchain:

```yaml
- uses: andornaut/delivery-kit/.github/actions/setup-delivery-docker@RELEASE_COMMIT
```

## Deployable data and tools

The uncredentialed build job runs [`setup-delivery-docker`](#docker-for-project-workflows) for capped
project builds. The project's build_command runs its locked install and its Vite build with
`@cloudflare/vite-plugin`, which writes a Build Output v1 tree. The build job validates that tree
and packs it. It does not run `cf build`, which reads only `.cloudflare/output` at the repository
root.

The validator accepts only this layout:

- `config.json`, with `settings`, `buildContext` and an optional `producer`
  (`name`, `version`). `settings.accountId` is required and is 32 lowercase hex
  characters. `settings.complianceRegion` is absent or `public`.
  `buildContext.isPreview` is false and `buildContext.mode` is absent or
  `production`.
- `workers/default/worker.config.json`, with `name` equal to the Worker name and a
  `compatibilityDate` of the form YYYY-MM-DD. It may also set `assets`, `domains`, `observability`,
  `workersDev`, `previewUrls`, `env` and `manifest`, each in the shape that `@cloudflare/config`
  1.0.0 accepts. `env` holds only `{"type":"assets"}` bindings. Every other key, including other
  binding types, is rejected.
- An optional `workers/default/assets/` directory of static files.
- An optional `workers/default/bundle/` directory of `.js`, `.mjs` and `.map`
  files. A bundle and a `manifest` appear together. The manifest's
  `mainModule` is an ES module inside the bundle, and each listed module is
  a bundle file of the matching type.

The Worker has assets, a bundle or both. Nothing else may appear in the tree:
no other top-level entries or Workers, no links, special or hard-linked files,
and no `.env*`, `.dev.vars*`, `.cloudflare`, `.wrangler`, `.git`, `.github`,
`.npmrc`, `node_modules`, `tsconfig.json` or `jsconfig.json` at any depth. The
assets and bundle together hold at most 100,000 entries and 2 GiB. The Worker name check refuses a
Worker that the plugin named after the Vite root instead of the project.

The protected job checks out the reusable workflow's repository at
job.workflow_sha using GitHub's job context. It installs the checked-in lock
for `cf` 1.1.0 with lifecycle scripts disabled. It validates the downloaded
artifact again and moves the Build Output, on the same filesystem, into a new
directory that contains only `.cloudflare/output/v1/`. No project files, `.env` files or package files
reach that directory, and no project code runs in the protected job.

cf runs from that directory with only PATH, a new empty HOME,
`CF_SEND_TELEMETRY=false` and, for the upload, `CLOUDFLARE_API_TOKEN`. No other
variable is inherited, so `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_ZONE_ID`,
`CLOUDFLARE_ACCESS_*`, the `CLOUDFLARE_CI_*` Worker name and tag overrides
and `WRANGLER_API_ENVIRONMENT` never apply. stdin is `/dev/null`, so cf runs
non-interactively. Before the wait for the other push runs, an uncredentialed
`cf deploy --prebuilt --provision=false --dry-run` checks the staged output.
The deploy step then runs the same command without `--dry-run`. Both pass
`--tag` set to the full commit SHA and `--message` naming the delivery. It
never passes `--force`, `--temporary-account`, `--worker`, `--secrets-file`
or `--dispatch-namespace`, and `--provision=false` keeps a deploy from
creating resources. Without `--force`, cf refuses to replace an active
traffic split or overwrite conflicting remote Worker changes.

The checked-in example and local tests cover the caller, admission, run attempts, check identity and
deployed file layout with local data. Actionlint 1.7.12 reports the workflow identity fields and
`queue: max` as unknown. See [GitHub capabilities](#github-capabilities) for the job context and
concurrency documentation. Verify hosted runs and effective repository restrictions before adoption.

## GitHub capabilities

GitHub plan and repository settings control environment availability,
branch restrictions, and tag rulesets. On private repositories, environments
and rulesets require an eligible paid plan. Required environment reviewers
and wait timers have further plan limits. The read-only workflow token
checks refs and identities. An operator must verify the effective protections
and bypass actors before adoption. Private reusable workflow access alone
does not grant its caller token checkout access to another private repository.
This workflow requires read access to the callable kit source at its exact
SHA. Keep that source accessible to the caller token or qualify authenticated
tool checkout separately.

- [GitHub deployment environments](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments)
- [GitHub rulesets](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/about-rulesets)
- [GitHub reusable workflows](https://docs.github.com/en/actions/reference/workflows-and-actions/reusing-workflow-configurations)
- [GitHub job context](https://docs.github.com/en/actions/reference/workflows-and-actions/contexts#job-context)
- [GitHub concurrency queues](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency)
