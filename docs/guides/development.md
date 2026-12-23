# Development

The `@andornaut/delivery-kit` package provides the operator CLI,
bundled into `dist/cli.js`. The bundle imports only
`node:` builtins and has no dynamic `import()`, relative `require`, worker threads or source maps.

| Target               | Does                                                                                                          |
| -------------------- | ------------------------------------------------------------------------------------------------------------- |
| `make`, `make check` | Complete verification: root and contract types, lint, one build, contracts, unit tests and package inspection |
| `make lint`          | Root and contract types, Prettier, ESLint, Markdown lint and packaged docs                                    |
| `make test`          | Build once, then run the complete native contract suite, unit tests and workflow fixtures                     |
| `make unit`          | Build, then unit tests and workflow fixtures                                                                  |
| `make contract`      | The native contract suite, which builds first                                                                 |
| `make build`         | Build, then package inspection                                                                                |

`make lint` and `make check` also run `make shellcheck`, which checks `tests/container/admit`
with the digest-pinned stock ShellCheck image.

Every target first runs `tests/container/admit`, which exits 75 without starting a container
while the one-minute load is at or above twice the CPU count. Node checks run in the stock Node image pinned in `.nvmrc`. The container binds the checkout
read-only and runs as the host user with four CPUs, 4 GiB memory (`CHECK_MEMORY`), a read-only
root filesystem and no capabilities. It copies source into tmpfs, excluding `.git`, dependencies
and build output. It installs the root and contract dependencies with `npm ci --ignore-scripts`
and runs the native npm checks.

Native npm commands run directly wherever they are invoked. Local prerequisites are the
pinned Node version and the root and contract dependencies.
Install dependencies with `npm ci` and `npm --prefix tests/contract ci`.
Neither lockfile installs Coordination Kit. The Delivery Kit build and package
checks use the root lockfile alone.

WORKAROUND: the root override keeps `markdownlint-cli2` on patched KaTeX for
[GHSA-238p-pmpm-9mq7](https://github.com/advisories/GHSA-238p-pmpm-9mq7).
Remove it when upstream resolves the patched version without an override.

| Command                 | Checks                                                                     |
| ----------------------- | -------------------------------------------------------------------------- |
| `npm run verify`        | Runs `make check`; no script runs the complete suite on the host.          |
| `npm run check`         | Root and contract types.                                                   |
| `npm run lint`          | Prettier, ESLint, Markdown lint and packaged docs.                         |
| `npm run build`         | Build the CLI bundle.                                                      |
| `npm test`              | Unit tests, using at most four workers by default; requires a prior build. |
| `npm run contract`      | Build, contract types and the complete native contract suite.              |
| `npm run package:check` | Inspect the extracted package and its CLI.                                 |

`make check` and `make test` also run the protected workflow fixtures. To run them on their own, use
`npm run test:cloudflare-workflow` in the same isolated Node environment. The command installs the
workflow's frozen tool dependencies with lifecycle scripts disabled and exercises the admission,
provenance and Build Output contract with fixtures.

Standalone `npm run contract -- --lock` regenerates the contract lockfile with native npm. Ordinary
Git commits run serial local lint-staged, with Prettier fixes for supported staged files and ESLint
fixes for staged JavaScript modules.

The CI `lint`, `build`, `test` and `contract` jobs run `make lint`, `make build`, `make unit`
and `make contract`; the `package` job runs after `build` passes and builds the release archive
on the runner with the pinned Node version. The `changes` and `lint` jobs run on pushes to `main`
and `release-*` branches and on pull requests, so a docs-only change still checks the packaged
docs. The separate attribution workflow runs on branch pushes and pull requests.
The `build`, `test`, `contract` and `package` jobs skip when the classifier finds a non-empty diff
entirely under `docs/`. A change to the [root README](../../README.md), an empty diff, a forced
push, a new branch or a base that cannot be verified as an ancestor runs the build, test, contract
and package jobs. The hosted delivery self-test runs only on qualifying pushes to `main`.

The packaged-docs check (`npm run lint:docs`) verifies the `package.json` `files` list. Each
Markdown file at the docs root and in `docs/guides/`, `docs/reference/` and `docs/design/` must be
listed or excluded with a `!` entry. Packaged docs use relative links for files in the package and
repository URLs for files it omits, such as work history under `docs/work/`.

Package inspection always reports `immutableCommitClaim: false` and invents no commit or
source hash. Inspection writes its archive and `CHECK_CONTEXT.json` to a fresh temporary
directory and prints that location.

The package job builds the release from `git archive` of the exact commit in an offline
container with the pinned Node image and the read-only `delivery-kit-npm-check` cache volume,
which it fills from the lockfile first; a missing dependency fails without fallback. The build
keeps the commit's source epoch and writes the commit's `SOURCE_COMMIT` and `SHA256SUMS` beside
the archive. No host command builds a release.

## Compatibility and releases

`VERSION` and `package.json` carry the version, and the release build refuses a mismatch. The CLI and
Delivery Kit's configuration and bus contracts follow semver. An incompatible
change needs a major version. Delivery Kit owns `delivery-kit.json`.

A release is three files from the package job:

- `delivery-kit-VERSION.tgz`, the npm package (`dist/`, `README.md`, [guides, reference and design
  docs](../README.md), `LICENSE`, `SOURCE_COMMIT` and `HOSTED_COMMITS`);
- `SOURCE_COMMIT`, the exact commit it was built from, also inside the archive;
- `SHA256SUMS`, covering the archive and `SOURCE_COMMIT`.

`HOSTED_COMMITS` lists the release tags since the hosted workflows and actions last changed, then
the commit itself. `scripts/hosted-commits.mjs` derives it from the full Git history, so tag every
release.

CI retains the three files from the exact `main` push as
`delivery-kit-release-SHA-ATTEMPT`. The release owner verifies every required workflow
succeeded for that commit, downloads the artifact from its successful package job and
checks `SOURCE_COMMIT` and `SHA256SUMS`. Tag that commit `vVERSION` and attach the three
verified CI files to the release. A published tag is never moved.

Work items are available in the [repository work index](https://github.com/andornaut/delivery-kit/tree/main/docs/work).
