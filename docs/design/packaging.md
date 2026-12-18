# Packaging

The package is `@andornaut/delivery-kit`. It exports only its CLI and `package.json`, and the CLI
bundle imports only Node built-ins. Delivery Kit calls Coordination Kit only through its CLI
([Coordination Kit boundary](architecture.md#coordination-kit-boundary)); contract cases use a
fake CLI at that path. Public interfaces follow semver. Every Boolean that can be omitted (optional
parameters, option-object keys, optional fields, configuration, CLI options and environment)
defaults to false, so omitting it means false. Where true is wanted, keep the name and pass true
explicitly, name the other state with a positive word (`bare` instead of `config: true`) or use an
enum; avoid `no`, `disable`, `skip` and `without` prefixes and double negatives. Required Booleans, computed values and external
schemas are out of scope; stored records keep their names or ship with a migration.
See [Development](../guides/development.md) for package contents, checks and release procedure.

The source is layered, and each module imports only its own group and lower layers: `src/lib/`
(child processes, the Coordination Kit CLI, files, clock, zoned time, the test clock and load
overrides, and the forbidden tracked path names); then `src/compatibility.ts`; then `src/state/` (the bus
directory's files); then `src/status/` (the read-only report) and `src/gate/` (the gate
commands); then `src/runner/` (the resident process, deliveries, CI and deployment) and
`src/supervision/` (detached runner start and guarded stop); then `src/commands/`; then
`src/cli.ts`; then `src/bin.ts`. A group is a directory or a module directly in `src/`, and groups in one layer do not
import each other. `src/testing/` holds test fixtures; shipped code never imports it, `scripts/` or
`tests/`. ESLint resolves relative import and re-export paths to their top-level source groups,
including from nested directories and type-only declarations. It rejects runtime import cycles
in `src/`, `scripts/` and `tests/` with `import-x/no-cycle`. Imports
of only types are written `import type`, so the cycle rule sees every runtime import.

Reference: [install](../guides/getting-started.md#install-and-pin),
[Development](../guides/development.md), [Compatibility and releases](../guides/development.md#compatibility-and-releases).
