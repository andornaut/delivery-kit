# Set up Cloudflare delivery

Start with a [configured project](getting-started.md#configure-a-project). For a deployment,
the runner pushes the branch and a tag named `delivery-kit-admitted/<sha>` together.
The [protected workflow](../reference/cloudflare-delivery.md) checks that tag and who pushed it
before it builds and deploys the commit.

Check that the repository supports [environments and rulesets](../reference/cloudflare-delivery.md#github-capabilities).
Run `gh` in the project checkout and [`delivery-kit`](operations.md) in the workspace.
Replace `PROJECT` with the project ID from `delivery-kit status` if the project is already listed,
or from `coordination-kit session list`.

1. **Prepare the build.** Write the [Build Output](../reference/cloudflare-delivery.md#deployable-data-and-tools) to
   `.cloudflare/output/v1` and keep the Node version in `.nvmrc`. The Worker name defaults to
   the GitHub repository name.
2. **Add the caller workflow.** Copy `.github/workflows/delivery-artifact.yml` from the [Cloudflare
   example](https://github.com/andornaut/delivery-kit/tree/main/examples/cloudflare-delivery). Keep
   its path and the job name `Protected delivery`. In `uses`, replace the zeros after `@` with the
   full commit from `node_modules/@andornaut/delivery-kit/SOURCE_COMMIT` in the workspace's folder.
   Set `build_command` to the project's locked install and release build. Add `worker_name` only
   when the Worker's name differs from the repository's.
3. **Enable deployment.** Set `"deploy": { "mode": "cloudflare" }` in the project's `delivery-kit.json`, with an
   optional [`skipPattern`](../reference/configuration.md#project-delivery-kitjson).
4. **Check the pin.** Run `delivery-kit check PROJECT` to check the configuration and workflow pin.
   If you left the placeholder in `uses`, `check` rejects it and prints the commit to pin. Fix any
   problems and repeat the check before continuing.
5. **Identify the account that pushes.** Set the repository variable `DELIVERY_ADMISSION_ACTOR_ID` to the numeric
   GitHub account ID that pushes the project's deliveries. With `gh` logged in as that account:

   ```sh
   gh variable set DELIVERY_ADMISSION_ACTOR_ID --body "$(gh api user --jq .id)"
   ```

6. **Restrict production.** In the repository settings, create the environment `production` and
   allow deployments from the default branch only.
7. **Store the token.** Set `CLOUDFLARE_API_TOKEN` only in the `production` environment.
   Run this command and enter the Cloudflare API token at the prompt.

   ```sh
   gh secret set CLOUDFLARE_API_TOKEN --env production
   ```

8. **Protect the branch and tags.** Add a ruleset that restricts who can push to the default branch,
   and one that restricts creating, updating and deleting tags that match
   `delivery-kit-admitted/*`. The account of step 5 must be able to push the branch and create those
   tags. Require review of changes to the workflow files.
9. **Commit while the runner is stopped.** Otherwise it can push the workflow and configuration
   without the admission tag. For a new workspace, continue at
   [Validate and commit the configuration](getting-started.md#validate-and-commit-the-configuration).
   For an existing runner, follow [Replace the runner](operations.md#replace-the-runner).

After startup, wait for the next scheduled minute or run `delivery-kit delivery ship PROJECT`. Follow the
delivery with `delivery-kit status PROJECT`. The project gets a message once the commit is deployed.

After an upgrade of Delivery Kit that changes the hosted workflow, `check` prints the new commit to
pin.
