# Delivery Kit

[![CI](https://github.com/andornaut/delivery-kit/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/andornaut/delivery-kit/actions/workflows/ci.yml)
[![Latest release](https://img.shields.io/github/v/release/andornaut/delivery-kit)](https://github.com/andornaut/delivery-kit/releases/latest)
[![MIT licence](https://img.shields.io/github/license/andornaut/delivery-kit)](LICENSE)

Delivery Kit pushes local commits to GitHub on a schedule or when you ask. You merge finished work
locally and leave the push to a background process called the runner. It runs your project's
checks (the **gate**) before pushing, then watches GitHub Actions for the result.

One runner serves a [Coordination Kit workspace](https://github.com/andornaut/coordination-kit#readme).
You choose which projects it delivers and how often. [Cloudflare deployment](docs/guides/cloudflare.md)
is optional.

## When to use Delivery Kit

- **Can I keep working while the checks run?** Yes. The runner checks a specific commit in a
  separate Git worktree. A failed gate leaves that commit unpushed.
- **Can I hold a release or send a fix early?** [Pause new deliveries or request a one-off push](docs/guides/use-cases.md#delivery-actions).
  A one-off delivery follows the same checks as a scheduled one.
- **Did my fix reach production?** [Look up the commit](docs/guides/use-cases.md#see-whether-the-latest-commit-has-shipped)
  to see the recorded push, continuous integration (CI) result and deployment. This reads local records.
  It doesn't check the live service.

## How scheduled deliveries batch commits

Suppose you [merge locally](docs/design/architecture.md#delivery-flow) at 10:15 and 10:45.
At 11:00 the runner takes the latest commit on the local branch named by the
[remote's HEAD](docs/reference/configuration.md#git-settings), usually `main`.
One fast-forward push can include both merges. If you merge again while the checks run,
that change waits for another delivery.

Each project has its own schedule. The runner skips missed times. To deliver sooner, request
a [one-off delivery](docs/guides/use-cases.md#request-a-one-off-delivery-before-the-next-schedule).
If the branch moves before the runner starts that delivery, it rejects the request.

Fewer pushes can reduce GitHub API use. The runner still checks CI for each push and uses the API
to track deployments. See [Deliveries](docs/reference/runner.md#deliveries) for when a push that
changes only `docs/` skips the gate and deployment.

## Choose the kits

| You want to                                                          | Install                                                           |
| -------------------------------------------------------------------- | ----------------------------------------------------------------- |
| Assign work, exchange messages and review changes with coding agents | [Coordination Kit](https://github.com/andornaut/coordination-kit) |
| Have a runner push the changes you merge locally                     | Add [Delivery Kit](https://github.com/andornaut/delivery-kit)     |

If you push changes yourself or your team merges pull requests on GitHub, you can use Coordination Kit alone.

## Get started

[Install Delivery Kit](docs/guides/getting-started.md) once in the workspace. Commit a
[`delivery-kit.json`](docs/reference/configuration.md) in each project you want to deliver.
Run [`check`](docs/guides/getting-started.md#validate-and-commit-the-configuration) before
[starting the runner](docs/guides/getting-started.md#start).
To uninstall it, see [Remove Delivery Kit](docs/guides/operations.md#remove-delivery-kit).

To have an agent add Delivery Kit, give it this README. To have it set up a workspace first, use the
[setup skill](https://github.com/andornaut/coordination-kit/blob/main/skills/coordination-kit/SKILL.md).

## Documentation

| Section                               | Covers                                                             |
| ------------------------------------- | ------------------------------------------------------------------ |
| [Guides](docs/guides/README.md)       | Getting started, use cases, day-to-day operation and development   |
| [Reference](docs/reference/README.md) | Commands, configuration, the runner, state and Cloudflare delivery |
| [Design](docs/design/README.md)       | The delivery model, its Coordination Kit boundary and packaging    |

The [documentation map](docs/README.md) links every page. The
[summaries](https://github.com/andornaut/delivery-kit/blob/main/docs/summaries/README.md) hold the decisions
behind the current behaviour, their reasons and the known gaps, by topic.

## Contribute

See the [development guide](docs/guides/development.md) for the container checks, CI and the release procedure.

## Licence

[MIT](LICENSE). The licence covers Delivery Kit, not the assets or values of the projects that use it.
