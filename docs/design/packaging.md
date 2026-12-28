# Packaging

The package is `@andornaut/delivery-kit`. It exports only its CLI and `package.json`, and the CLI
bundle imports only Node built-ins. Delivery Kit calls Coordination Kit only through its CLI
([Coordination Kit boundary](architecture.md#coordination-kit-boundary)); contract cases use a
fake CLI at that path. Public interfaces follow semver. Every Boolean that can be omitted (optional
parameters, option-object keys, optional fields, configuration, CLI options and environment)
defaults to false, so omitting it means false; the exception is `enabled` in `delivery-kit.json`. Where true is wanted, keep the name and pass true
explicitly, name the other state with a positive word (`bare` instead of `config: true`) or use an
enum; avoid `no`, `disable`, `skip` and `without` prefixes and double negatives. Required Booleans,
computed values and external schemas are out of scope; stored records keep their names or are converted once,
outside the product. See [Development](../guides/development.md) for package contents, checks and release
procedure.

A copy on `PATH` hands over to the one in the workspace's `node_modules`, in the same process, so two
versions never write one workspace's state. Completion does not hand over: a Tab runs no code of the folder
it is pressed in.

The source is layered, so that each module imports only its own group and lower layers
([Source layout](../guides/development.md#source-layout)). ESLint resolves relative import and
re-export paths to their top-level source groups, including from nested directories and type-only
declarations.

Decisions and known gaps: [package, source structure and checks](https://github.com/andornaut/delivery-kit/blob/main/docs/summaries/package-source-structure-and-checks.md).

Reference: [install](../guides/getting-started.md#install-and-pin),
[Development](../guides/development.md), [Release](../guides/development.md#release).
