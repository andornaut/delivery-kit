---
title: Package, source structure and checks
read-when: You add a module, dependency, command-line option, test, CI job or document
updated: 2026-12-24
---

## Current state

`src/` is layered and bundled into `dist/cli.js`, the only code in the npm package. `make check` runs
types, lint, contract and unit tests and the package inspection in containers with one build, and CI
runs the same checks as parallel `make` jobs. The [development guide](../guides/development.md) has the
commands, the layer table and the release procedure.

## Decisions

### Package

- The bundle imports only `node:` builtins, and the package exports only `package.json`. The CLI is the
  package's only entry point (dk-0022, dk-0131, [packaging](../design/packaging.md)).
- The guides, reference and design docs ship with the README, so its links resolve in an installed
  package. Work files are repository records and do not ship, so shipped docs link them by GitHub URL
  (dk-0003, dk-0015, [checks](../guides/development.md#checks)).
- Only the documentation map lies directly under `docs/`; every other page is in a section with an
  index (dk-0058).

### Source structure

- A shipped module imports only its own group and lower layers, type-only imports included. ESLint enforces
  it, and its configuration fails to load when a `src/` entry has no layer (dk-0047).
- Runtime import cycles are refused in `src/`, `scripts/` and `tests/`. Type-only cycles are allowed,
  in `src/` only within one group (dk-0047).
- Imports of types alone are written `import type`. `import { type A }` still loads the module, which
  the cycle rule does not see (dk-0050).
- Where practical, decisions that need no I/O are pure functions with direct tests (dk-0044, dk-0045).
- The runner is split into `departure/`, `post-push/` and `observation/`, wired by `run.ts`, with the
  tests beside the code (dk-0056).
- Code without a production caller is removed, with the tests that only exercise it (dk-0039).

### Command line

- Help is printed without resolving the root. `--root` may stand anywhere before `--` and only once.
  Usage errors go to stderr with a hint and never print an option's value (dk-0055, dk-0155).

### Tests and CI

- Remove a test only when you can name what still covers the behaviour, or record the gap. There is no
  target number of tests, and required checks and timeouts stay (dk-0030).
- A push that changes only `docs/` runs lint and the attribution check. `build`, `test` and `contract`
  run unless the classification reports docs-only, so a crashed classification skips none of them
  (dk-0014, dk-0024).
- Release packing containers are limited to 4 GiB of memory, the workspace's memory policy (dk-0037).
- Dependabot checks GitHub Actions and every npm lockfile weekly and waits seven days after a release
  (dk-0052, dk-0076).

## Limits

- CI also runs on `release-*` branches, so that a patch release can be tagged on a green commit, but it
  keeps the release archive only for pushes to `main`. A release from such a branch has no CI archive
  (dk-0034, [CI workflow](../../.github/workflows/ci.yml)).
- A docs-only push builds no release archive, so its commit cannot be released (dk-0014,
  [CI workflow](../../.github/workflows/ci.yml)).
