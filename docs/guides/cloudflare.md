# Set up Cloudflare delivery

These steps add Cloudflare deployment to a project that Delivery Kit already
[delivers](getting-started.md). The project's GitHub workflow builds and deploys commits that
Delivery Kit admits for deployment. [Protected Cloudflare delivery](../reference/cloudflare-delivery.md) defines the
workflow's interface, checks and limits. Run the `gh` commands in the project's checkout, and check
first that the repository's GitHub plan has [environments and
rulesets](../reference/cloudflare-delivery.md#github-capabilities).

1. **Build output:** make the project's build write a [Build
   Output](../reference/cloudflare-delivery.md#deployable-data-and-tools) to
   `.cloudflare/output/v1`, name the Worker after the GitHub repository, and keep the Node version
   in `.nvmrc`.
2. **Caller workflow:** copy `.github/workflows/delivery-artifact.yml` from the [Cloudflare
   example](https://github.com/andornaut/delivery-kit/tree/main/examples/cloudflare-delivery). Keep
   its path and the job name `Protected delivery`. Set `build_command` to the project's locked install
   and release build, and add `worker_name` only when the Worker has another name than the
   repository.
3. **`deploy`:** set `"deploy": { "mode": "cloudflare" }` in the project's `delivery-kit.json`, with an
   optional [`skipPattern`](../reference/configuration.md#project-delivery-kitjson).
4. **Pin:** run `delivery-kit check PROJECT`. It rejects the example's placeholder pin and prints the
   commit to pin. Put that commit in the caller's `uses` line and run `check` again until it reports
   no problems.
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
9. **First delivery:** commit the configuration and the workflow to the delivered branch, and
   [replace the runner](operations.md#replace-the-runner) so that it loads `deploy`. Then deliver at
   the next scheduled minute or with `delivery-kit delivery ship PROJECT`, and follow it with
   `delivery-kit status PROJECT`. The project gets a message once the commit is deployed.

After an upgrade of Delivery Kit that changes the hosted workflow, `check` prints the new commit to
pin.
