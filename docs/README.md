# Documentation

Delivery Kit owns delivery schedules, one-off requests, runner and gate
operation, CI observation and deployment receipts.

- [Get started](guides/single-app.md) to install Delivery Kit and configure an app.
- [Guides](guides/README.md) covers installation, upgrades, development and releases.
- [Reference](reference/README.md) documents commands, configuration, runtime state and APIs.

## Related kits

- Coordination Kit owns [role bindings](https://github.com/andornaut/coordination-kit/blob/main/docs/reference/registry.md),
  [work records](https://github.com/andornaut/coordination-kit/blob/main/docs/reference/work-files.md)
  and [messages and wakes](https://github.com/andornaut/coordination-kit/blob/main/docs/reference/messages.md).
  Delivery Kit resolves each app through Coordination Kit and sends delivery events as messages through its CLI.
- Workspace Kit owns registered agent session planning and startup. See [Workspace Kit](https://github.com/andornaut/workspace-kit).

## Design and work

- [Design](design/README.md) summarizes each design area and links to its reference pages and work items.
- [Work items](https://github.com/andornaut/delivery-kit/tree/main/docs/work) documents the work-file convention and lists the source repository's work files. The npm package excludes this directory.
