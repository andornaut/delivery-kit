# Set up Cloudflare delivery

Start with a [configured project](getting-started.md#configure-a-project). The project's GitHub
workflow builds and deploys commits that Delivery Kit admits for deployment.
[Protected Cloudflare delivery](../reference/cloudflare-delivery.md) defines the workflow's interface,
checks and limits. Run `gh` in the project's checkout and `delivery-kit` in the workspace's folder
(as in [Operations](operations.md)). First check that the repository's GitHub plan has
[environments and rulesets](../reference/cloudflare-delivery.md#github-capabilities).

1. **Build output:** make the project's build write a [Build
   Output](../reference/cloudflare-delivery.md#deployable-data-and-tools) to
   `.cloudflare/output/v1` and keep the Node version in `.nvmrc`. The Worker name defaults to
   the GitHub repository name.
2. **Caller workflow:** copy `.github/workflows/delivery-artifact.yml` from the [Cloudflare
   example](https://github.com/andornaut/delivery-kit/tree/main/examples/cloudflare-delivery). Keep
   its path and the job name `Protected delivery`. In `uses`, replace the zeros after `@` with the
   full commit from `node_modules/@andornaut/delivery-kit/SOURCE_COMMIT` in the workspace's folder.
   Set `build_command` to the project's locked install and release build. Add `worker_name` only
   when the Worker's name differs from the repository's. Check the [filename limits](../reference/cloudflare-delivery.md#caller-interface)
   for every push workflow whose failure must block deployment.
3. **`deploy`:** set `"deploy": { "mode": "cloudflare" }` in the project's `delivery-kit.json`, with an
   optional [`skipPattern`](../reference/configuration.md#project-delivery-kitjson).
4. **Validate:** run `delivery-kit check PROJECT` to check the configuration and workflow pin.
   If you left the placeholder in `uses`, `check` rejects it and prints the commit to pin. Fix any
   problems and repeat the check before continuing.
5. **Actor variable:** set the repository variable `DELIVERY_ADMISSION_ACTOR_ID` to the numeric
   GitHub account ID that pushes the project's deliveries. With `gh` logged in as that account:

   ```sh
   gh variable set DELIVERY_ADMISSION_ACTOR_ID --body "$(gh api user --jq .id)"
   ```

6. **Production environment:** in the repository settings, create the environment `production` and
   allow deployments from the default branch only.
7. **Secret:** store the Cloudflare API token as the secret `CLOUDFLARE_API_TOKEN` of that
   environment, not of the repository. The command prompts for the value:

   ```sh
   gh secret set CLOUDFLARE_API_TOKEN --env production
   ```

8. **Branch and tag protection:** add a ruleset that restricts who can push to the default branch,
   and one that restricts creating, updating and deleting tags that match
   `delivery-kit-admitted/*`. The account of step 5 must be able to push the branch and create those
   tags. Require review of changes to the workflow files.
9. **First delivery:** for a new workspace, continue at [Validate and commit the configuration](getting-started.md#validate-and-commit-the-configuration).
   If the runner is already running, [replace it](operations.md#replace-the-runner). Commit the configuration
   and workflow to the delivered branch while the runner is stopped. Otherwise the old runner can push
   the commit without its admission tag.

After startup, wait for the next scheduled minute or run `delivery-kit delivery ship PROJECT`. Follow the
delivery with `delivery-kit status PROJECT`. The project gets a message once the commit is deployed.

After an upgrade of Delivery Kit that changes the hosted workflow, `check` prints the new commit to
pin.
