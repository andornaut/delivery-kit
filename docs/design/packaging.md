# Packaging

`@andornaut/delivery-kit` provides one executable, `dist/cli.js`. The bundle imports only Node
built-ins. The package exports only `package.json`. Public interfaces follow semver.
Delivery Kit [calls Coordination Kit through its CLI](architecture.md#coordination-kit-boundary).
Contract tests install a fake Coordination Kit CLI in the workspace's `node_modules`.

The CLI normally runs the [workspace's pinned copy](../reference/commands.md#workspace) in the
same process, so two versions never write one workspace's state. `workspace move` and shell
completion always use the copy you invoked. For completion, this keeps Tab from running code in
the current folder.

Optional Booleans default to false in parameters, option objects, fields, configuration,
CLI options and the environment. The exception is `enabled` in `delivery-kit.json`, which
defaults to true.

- Pass true explicitly, name the other state with a positive word such as `bare` or use an enum.
  Avoid double negatives and the prefixes `no`, `disable`, `skip` and `without`.
- Required Booleans, computed values and external schemas are exempt. Keep existing names in
  stored records or convert them once outside the product.

The source is layered, so that each module imports only its own group and lower layers
([Source layout](../guides/development.md#source-layout)). ESLint resolves relative import and
re-export paths to their top-level source groups, including from nested directories and type-only
declarations.

Decisions and known gaps: [package, source structure and checks](https://github.com/andornaut/delivery-kit/blob/main/docs/summaries/package-source-structure-and-checks.md).

Reference: [install](../guides/getting-started.md#install-and-pin),
[Development](../guides/development.md), [Release](../guides/development.md#release).
