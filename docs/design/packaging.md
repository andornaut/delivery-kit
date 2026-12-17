# Packaging

The package is `@andornaut/delivery-kit`. Its CLI and `build/source-identity` API import
only Node built-ins. The runner never imports Coordination Kit; it runs the workspace's installed
Coordination Kit CLI as a child process to send delivery messages. Contract cases use a fake CLI
at that path.
See [Developing](../guides/developing.md) for package contents, checks and release procedure.
Public interfaces follow semver.

The source is layered, and each module imports only its own group and lower layers: `src/lib/`
(child processes, files, clock, zoned time and the test clock and load overrides),
`src/compatibility.ts` and `src/source-identity.ts`; then `src/state/` (the bus directory's files);
then `src/status/` (the read-only report), `src/seam/` (the coordinator CLI) and `src/gate/` (the
gate container); then `src/runner/` (the resident process, deliveries, CI and deployment) and
`src/supervision/` (detached runner start and guarded stop); then `src/commands/`, `src/cli.ts` and
`src/bin.ts`. A group is a directory or a module directly in `src/`, and groups in one layer do not
import each other. `src/testing/` holds test fixtures; shipped code never imports it, `scripts/` or
`tests/`. ESLint resolves relative import and re-export paths to their top-level source groups,
including from nested directories and type-only declarations. It rejects runtime import cycles
in `src/`, `scripts/` and `tests/` with `import-x/no-cycle`. Imports
of only types are written `import type`, so the cycle rule sees every runtime import.

Reference: [libraries](../reference/libraries.md), [upgrading](../guides/upgrading.md),
[Developing](../guides/developing.md), [Compatibility and releases](../guides/developing.md#compatibility-and-releases).

## Legacy workspace retirement

The next major release may retire the coordinated `games` layout and legacy
game wire format after the affected owners verify migration. The current
release supports both workspace layouts. The standalone Delivery Kit workspace
keeps its independent app configuration.

1. Inventory the exact installed callers with their owners. Record the
   workspace and adapter revisions, selected Coordination Kit version, status
   and review parsers, and effective scheduled and external callers. Resolve
   unavailable consumers before removing a contract they may still use.
2. Qualify app mode on the existing runner version first. Migrate the workspace
   map from `games` to `apps`, preserving each ID, repository and bus owner.
   Expand relative role names to their existing full registry keys, such as
   `catalog/publisher`. With Coordination Kit, `appStateDir: "games"` keeps
   the existing state directory. Preserve the effective state root and review
   route. Qualify the owner-selected adapter with `--app` and `appId`,
   including event ingestion.
3. In a detached copy with real pre-existing records, compare the bus path,
   control revision, request receipts, last push and CI state, pending
   deployment and event cursor before and after migration. Ingest the
   remaining legacy rows and newly written app rows. Verify replay adds no
   duplicate records and drains to the exact cursor without quarantine.
   Exercise the existing start, status and drained-stop commands on both
   sides of the migration.
4. Run each approved live migration at the existing owner's idle, drained
   singleton boundary. Record exact pins, state readback and the next actual
   review and departure. Keep each verified state directory in place.
5. Remove the legacy projection and wire negotiation in the major release
   once the consumer inventory and migration evidence are complete. Qualify
   the exact replacement adapter and standalone runner, including earlier
   state carried into app mode.

## Work items

| ID      | Title                                                                 | Link                                                                                   |
| ------- | --------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| dk-0003 | Move design documentation from the README into docs                   | [dk-0003.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0003.md) |
| dk-0014 | Run only attribution and lint checks for docs-only changes            | [dk-0014.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0014.md) |
| dk-0015 | Adopt the work-file convention                                        | [dk-0015.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0015.md) |
| dk-0018 | Split the coordination kit out of delivery-kit                        | [dk-0018.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0018.md) |
| dk-0019 | Leave the event delivery contract cases to coordination-kit           | [dk-0019.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0019.md) |
| dk-0020 | Check the bundled coordination-kit range at build time                | [dk-0020.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0020.md) |
| dk-0021 | Release 5.0.2 with coordination-kit 1.0.2                             | [dk-0021.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0021.md) |
| dk-0023 | Audit the documentation after the coordination-kit split              | [dk-0023.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0023.md) |
| dk-0024 | Run path-filtered CI jobs unless the classification reports docs-only | [dk-0024.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0024.md) |
| dk-0030 | Prune redundant tests and measure the result                          | [dk-0030.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0030.md) |
| dk-0037 | Cap release packaging containers at 4 GiB                             | [dk-0037.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0037.md) |
| dk-0039 | Simplify Delivery Kit without changing active contracts               | [dk-0039.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0039.md) |
| dk-0046 | Reject import cycles in scripts and tests                             | [dk-0046.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0046.md) |
| dk-0047 | Guard the module layers with ESLint                                   | [dk-0047.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0047.md) |
| dk-0050 | Write type-only imports as import type                                | [dk-0050.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0050.md) |
| dk-0051 | Audit Delivery Kit 8.5 documentation                                  | [dk-0051.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0051.md) |
| dk-0052 | Add Dependabot coverage for Actions and npm                           | [dk-0052.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0052.md) |
| dk-0057 | Adopt the shared documentation layout                                 | [dk-0057.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0057.md) |
| dk-0058 | Separate documentation guides from reference pages                    | [dk-0058.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0058.md) |
| dk-0059 | Qualify Delivery Kit with Coordination Kit 8                          | [dk-0059.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0059.md) |
| dk-0060 | Use app selectors at the coordinator CLI seam                         | [dk-0060.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0060.md) |
| dk-0061 | Retire the release-6.1 branch and scratch archive                     | [dk-0061.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0061.md) |
| dk-0062 | Accept Coordination Kit 10                                            | [dk-0062.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0062.md) |
| dk-0063 | Audit Delivery Kit 8.9 documentation                                  | [dk-0063.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0063.md) |
| dk-0064 | Prune redundant Delivery Kit test cases                               | [dk-0064.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0064.md) |
| dk-0067 | Upgrade lint dependencies to a patched minimatch                      | [dk-0067.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0067.md) |
| dk-0068 | Refresh the Node verification pin                                     | [dk-0068.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0068.md) |
| dk-0069 | Upgrade the pinned Markdown lint CLI to 0.24.2                        | [dk-0069.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0069.md) |
| dk-0081 | Pin Node 24.24.0 for Delivery Kit checks and hosted delivery          | [dk-0081.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0081.md) |
| dk-0082 | Retire the source identity import and game selector aliases           | [dk-0082.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0082.md) |
| dk-0083 | Update the minimatch lock resolution to 11.0.12                       | [dk-0083.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0083.md) |
| dk-0085 | Refresh Delivery Kit dependencies and workflow tools                  | [dk-0085.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0085.md) |
| dk-0086 | Own full delivery configuration validation in Delivery Kit            | [dk-0086.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0086.md) |
| dk-0087 | Separate Delivery Kit from the Coordination Kit package               | [dk-0087.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0087.md) |
| dk-0090 | Document Delivery Kit onboarding for one app                          | [dk-0090.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0090.md) |
| dk-0092 | Publish the CLI and optional adapter refactor                         | [dk-0092.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0092.md) |
| dk-0093 | Align operator documentation with Delivery Kit 11.1                   | [dk-0093.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0093.md) |
| dk-0094 | Qualify Coordination Kit 12 for app delivery                          | [dk-0094.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0094.md) |
| dk-0095 | Publish Coordination Kit 12 app-mode support                          | [dk-0095.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0095.md) |
| dk-0096 | Support pinned archive installs for non-JavaScript apps               | [dk-0096.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0096.md) |
| dk-0097 | Simplify CLI dispatch and validation internals                        | [dk-0097.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0097.md) |
| dk-0098 | Use the active bus owner as delivery authority                        | [dk-0098.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0098.md) |
| dk-0115 | Align Delivery Kit documentation and ownership                        | [dk-0115.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0115.md) |
| dk-0116 | Simplify delivery settings and verify hosted pins                     | [dk-0116.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0116.md) |
| dk-0117 | Resolve hosted check coverage from the delivery profile               | [dk-0117.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0117.md) |
| dk-0118 | Qualify Coordination Kit 17 for delivery                              | [dk-0118.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0118.md) |
| dk-0119 | Release Delivery Kit 14 without Coordination Kit calls                | [dk-0119.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0119.md) |
| dk-0120 | Send delivery messages through the Coordination Kit CLI               | [dk-0120.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0120.md) |
