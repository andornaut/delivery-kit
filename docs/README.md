# Documentation

Each app keeps `delivery-kit.json` in its repository. Select `delivery-workspace.json`
for standalone delivery or `delivery-adapter.json` for coordinated delivery. A single app
can use its repository as the workspace root. See [configuration](reference/configuration.md)
for bus paths.

[Coordination Kit](https://github.com/andornaut/coordination-kit) owns the role registry,
durable messages and work store. Its optional Delivery Kit adapter handles operator
authorization, scheduled reviews and [event ingestion](reference/runner.md#event-log).

- [Guides](guides/README.md) covers installation, upgrades, development and releases.
- [Reference](reference/README.md) documents the CLI, configuration, runner, state and APIs.

## Design and work

- [Design](design/README.md) summarizes each design area and links to its reference pages and work items.
- [Work items](https://github.com/andornaut/delivery-kit/tree/main/docs/work) documents the work-file convention and lists the source repository's work files. The npm package excludes this directory.
