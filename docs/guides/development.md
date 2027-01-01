# Development

## Set up

Work from the source checkout with the Node.js version that `.nvmrc` names:

```sh
npm ci --ignore-scripts && npm run prepare
```

`prepare` installs the pre-commit hook, which formats staged files with Prettier and fixes staged
scripts with ESLint. The container targets require Docker and Git. `make macos` is for GitHub Actions.

The root `package-lock.json` may not contain Coordination Kit.

## Checks

Except for `make macos`, the checks run in containers. ShellCheck uses its pinned image.
The other checks use the Node version in `.nvmrc`. If `tests/container/admit` exits 75,
wait until the one-minute load drops below twice the CPU count and try again.

| Target                         | Runs                                                                                                             |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| `make check`                   | `lint`, `test` and the package inspection, with one build. The default target                                    |
| `make lint`                    | Root and contract types, Prettier, ESLint, Markdown lint, the docs check and ShellCheck on the container scripts |
| `make shellcheck`              | ShellCheck alone                                                                                                 |
| `make test`                    | `contract` and `unit`, with one build                                                                            |
| `make unit`                    | Builds, then runs the unit tests and the protected Cloudflare workflow fixtures                                  |
| `make contract`                | Builds, then runs the contract suite against `dist/cli.js`                                                       |
| `make build`                   | Builds `dist/cli.js` and runs the [package inspection](#package-inspection)                                      |
| `make macos`                   | The checks of the `macos` CI job, without a container. Only for a GitHub macOS runner                            |
| `make pack COMMIT=SHA OUT=DIR` | Builds the [release archive](#release-archive) of a commit into the new absolute directory DIR                   |

The Node container receives the files that Git tracks or does not ignore, uncommitted changes
included. It runs as the host user with four CPUs, 4 GiB memory (`CHECK_MEMORY`), a read-only root
filesystem and no capabilities.

The npm scripts name each step, and the targets run them. `npm run verify` runs `make check`.
`npm test` and `npm run contract` use at most four workers, and `npm test` needs a prior build.
`npm run test:cloudflare-workflow` installs the hosted workflow's frozen dependencies without
lifecycle scripts and tests its admission, provenance and Build Output contract with fixtures.

The docs check, `npm run lint:docs`, verifies the `package.json` `files` list. Each Markdown file at
the docs root and in `docs/guides/`, `docs/reference/` and `docs/design/` must be listed or excluded
with a `!` entry. A packaged doc links to files in the package by relative path, and to files outside
it, such as `docs/work/`, by GitHub URL. A link to a heading, also from `docs/summaries/`, must name one
that exists.

WORKAROUND: a root override keeps `markdownlint-cli2` on a patched `katex` for
[GHSA-238p-pmpm-9mq7](https://github.com/advisories/GHSA-238p-pmpm-9mq7), because
`micromark-extension-math` requires `katex` ^0.16.0. Remove it when the advisory no longer applies
without the override.

### Package inspection

`npm run package:check` packs the build, extracts it and checks that:

- its version is that of `VERSION` and of the CLI's `--version`;
- it contains the listed docs and no work files;
- it exports only `package.json` and declares no runtime dependencies;
- `dist/cli.js` imports only `node:` builtins.

It writes the archive and `CHECK_CONTEXT.json` to a new temporary directory, whose location it
prints. The result always has `immutableCommitClaim: false` and names no commit.

## CI

CI runs on pushes to `main` and `release-*` branches and on pull requests.
The Linux checks use the same containers and load limit as the local checks.

| Job               | Runs                                                                                                                             |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `lint`            | `make lint`                                                                                                                      |
| `build`           | `make build`                                                                                                                     |
| `test`            | `make unit`                                                                                                                      |
| `contract`        | `make contract`                                                                                                                  |
| `macos`           | `make macos`: the unit tests, the contract suite and `scripts/launchd-check.ts`, which runs the runner under a real launchd      |
| `package`         | `make pack` for the exact commit, after `build` passes. On `main`, retains the three files as `delivery-kit-release-SHA-ATTEMPT` |
| `hosted-producer` | The hosted delivery workflow without admission, on pushes to `main` that change more than `docs/`                                |

For a change confined to `docs/`, only lint runs after the workflow checks the changed paths.
A change to the root `README.md` runs the full checks. So do empty diffs, forced pushes, new branches
and changes whose base isn't a verified ancestor.
The `macos` job runs without a container. Its `scripts/launchd-check.ts` installs an agent for the
current user, so it refuses to run outside GitHub Actions.
The AI attributions workflow checks every push and pull request with
[`andornaut/ai-attributions`](https://github.com/andornaut/ai-attributions).

## Source layout

`src/` is layered, lowest first. A shipped module imports only its own group and the groups of lower
layers, type-only imports and re-exports included. A group is a folder or a module directly in
`src/`, and groups in one layer do not import each other.

| Layer | Groups                    | Hold                                                                                                                                   |
| ----- | ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| 1     | `lib/`                    | Child processes, the Coordination Kit CLI, files, the clock, zoned time, the test clock override, and the forbidden tracked path names |
| 2     | `compatibility.ts`        | The package name and pinned path, the embedded version, and the running digest                                                         |
| 3     | `state/`                  | The bus directory's files                                                                                                              |
| 4     | `status/`, `gate/`        | The read-only report, and the gate commands                                                                                            |
| 5     | `runner/`, `supervision/` | The resident process, deliveries, CI and deployment; runner start and stop, detached or through systemd or launchd                     |
| 6     | `commands/`               | The commands                                                                                                                           |
| 7     | `cli.ts`                  | The dispatch                                                                                                                           |
| 8     | `bin.ts`                  | The executable                                                                                                                         |

`src/testing/` holds the fixtures. Shipped code never imports it, `scripts/` or `tests/`. The
contract suite is in `tests/contract/`, and every other test is next to its module.

Shipped source imports only Node.js built-ins and local modules, except for the `yaml` parser in
`src/commands/hosted-pins.ts`. The build bundles that parser. Delivery Kit calls Coordination Kit
through its CLI and never imports it. ESLint enforces the import restrictions, the layers and the
ban on runtime import cycles in `src/`, `scripts/` and `tests/`. Use `import type` for type-only
imports so the cycle rule sees every runtime import. The
[package, source structure and checks summary](https://github.com/andornaut/delivery-kit/blob/main/docs/summaries/package-source-structure-and-checks.md)
has the reasons.

## Release

`VERSION` and `package.json` carry the version, and the release build refuses a mismatch. The CLI and
Delivery Kit's configuration and bus contracts follow semver: the major version is 0, so an
incompatible change needs a minor version.

1. Set the new version in `VERSION`, `package.json` and `package-lock.json`.
2. Update the Delivery Kit pins in [Install and pin](getting-started.md#install-and-pin).
3. Push to `main` and wait for CI. The `package` job retains the release archive built from that
   commit.
4. After every workflow passes on that commit, tag it with an annotated tag and push the tag. The
   release is named after the tag. Its notes are the message without the first line, which stays only
   in the tag:

   ```sh
   git tag -a vVERSION SHA --cleanup=whitespace -F NOTES_FILE
   git push origin vVERSION
   ```

   Tag every release, because `HOSTED_COMMITS` is derived from the tags. A published tag is never
   moved.

5. Wait for the `Release` workflow. It builds nothing: it takes the files that CI retained for the
   tagged commit, verifies them and publishes them as the latest GitHub release, with the notes of the
   tag and GitHub's generated ones. Then it stages the same archive on npm, once that is
   [set up](#set-up-npm).

   When the `release` job fails, nothing is published:

   - When a workflow of the commit on `main` has not passed yet, rerun `Release` once it has.
   - When the tag is not annotated, names another version than the files, or names a commit for which CI
     retained no files, such as one that changes only `docs/`, a rerun cannot succeed. Leave the tag and
     release the next version.

   When only the `npm` job fails, the GitHub release stands. If `npm stage list @andornaut/delivery-kit`
   shows the version, go on with step 6. Otherwise run `gh run rerun RUN_ID --failed`: a
   version that npm already has with the same bytes passes, and one with other bytes fails and stays.

6. Approve the staged version, which npm hides until then. The owner of the npm scope compares it with
   the GitHub release and approves it with two-factor authentication:

   ```sh
   npm stage list @andornaut/delivery-kit
   npm stage download STAGE_ID
   npm stage approve STAGE_ID
   ```

   The downloaded file must have the SHA-256 that `SHA256SUMS` of the release gives for the archive.

To inspect the files before tagging, run
`gh run download RUN_ID -n delivery-kit-release-SHA-ATTEMPT -D DIR` and then
`sha256sum -c SHA256SUMS` in `DIR`.

To test an unpacked archive against a workspace that pins Delivery Kit, mount it over
`node_modules/@andornaut/delivery-kit` in a container. Otherwise the CLI runs the workspace's copy.

### Set up npm

The `npm` job is skipped until the repository variable `NPM_PUBLISH` is `true`. It uses
[trusted publishing](https://docs.npmjs.com/trusted-publishers), so the repository holds no npm token.
npm accepts a trusted publisher only for a package that exists. A
[staged publication](https://docs.npmjs.com/staged-publishing) creates the package with the placeholder
version `0.0.0-stage` and keeps the staged version hidden. The owner of the npm scope does the setup,
with npm 11.15.0 or later and two-factor authentication on the npm account:

1. Create the package by staging the archive of the latest GitHub release, and approve it:

   ```sh
   gh release download vVERSION --repo andornaut/delivery-kit --dir /tmp/npm-VERSION
   cd /tmp/npm-VERSION
   sha256sum --check SHA256SUMS
   npm login
   npm stage publish ./delivery-kit-VERSION.tgz --access public
   npm stage list @andornaut/delivery-kit
   npm stage approve STAGE_ID
   ```

2. Shortly before the tag of the next version is pushed, add the trusted publisher. npm drops it if
   nothing is published through it within two days, and does not say whether staging counts. Approve the
   version within that time, or add the publisher again:

   ```sh
   npm trust github @andornaut/delivery-kit --file release.yml \
     --repository andornaut/delivery-kit --allow-stage-publish
   ```

3. Turn the job on: `gh variable set NPM_PUBLISH --body true --repo andornaut/delivery-kit`.
4. After the first version from the workflow is approved, open **Publishing access** in the package settings and
   select "Require two-factor authentication and disallow tokens".

### Release archive

`make pack` builds from `git archive` of the exact commit in an offline container with the Node image
that the commit pins and the read-only `delivery-kit-npm-check` cache volume, which it first fills
from that commit's lockfile. It needs the full Git history and tags. The build keeps the commit's
source epoch and writes three files:

- `delivery-kit-VERSION.tgz`, the npm package: `dist/`, `README.md`, the
  [guides, reference and design docs](../README.md), `LICENSE`, `SOURCE_COMMIT` and `HOSTED_COMMITS`;
- `SOURCE_COMMIT`, the exact commit it was built from, also inside the archive;
- `SHA256SUMS`, covering the archive and `SOURCE_COMMIT`.

`HOSTED_COMMITS` lists the full commit SHAs of releases since the last change to the hosted workflow,
actions or Cloudflare tooling, then the build commit itself. `scripts/hosted-commits.mjs` derives the
list from Git history and release tags, excluding changes to `*.test.mjs`.
