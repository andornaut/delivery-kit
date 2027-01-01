---
title: Configuration, commands and state
read-when: You add or change a configuration key, command, option, output field, refusal code or state file
updated: 2027-01-01
---

## Current state

Each delivery project has one `delivery-kit.json` in its checkout. Coordination Kit names the projects
and their paths, and the checkout supplies the Git settings. All state is in `<workspace>/.delivery-kit/`. See
[configuration](../reference/configuration.md), [commands](../reference/commands.md) and
[state](../reference/state.md).

## Decisions

### Configuration

- A setting that another source already has is not configured. The project comes from the Coordination
  Kit path that holds the file (dk-0129). The remote, the delivered branch and the GitHub repository come
  from the checkout, whose URL is read before any `insteadOf` rewrite, so an alias is not resolved
  (dk-0122).
- `cron` is one standard 5-field expression in the system time zone, parsed without a dependency
  (dk-0120, dk-0122). Two projects of a workspace may not share a minute on any date; `check` reports it
  (dk-0122).
- `gate` has no default. The CI watch settings have defaults, and so has `enabled` (dk-0122, dk-0147).
- Without `deploy` Delivery Kit does not deploy; there is no mode that means "none" (dk-0129).
- A key that is not known is an error, and an old key gets no special message (dk-0131, dk-0135).
- Projects do not pin Delivery Kit: the version in the workspace is the only one (dk-0120). A project pins
  only its [hosted workflow](hosted-cloudflare-delivery.md#maintenance).
- Every Boolean that may be omitted defaults to false (dk-0136,
  [packaging](../design/packaging.md)), except `enabled` and the parameter that carries it, which
  default to true so that configurations written before it stayed enabled (dk-0147).

### Commands and output

- Per-project actions are verbs of `delivery`, runner actions are verbs of `runner`, and `status`,
  `check` and `help` stand alone. `completion` serves the shell, and `workspace move` serves the
  Coordination Kit command of that name (dk-0179). A renamed command gets no alias and no hint
  (dk-0131, dk-0141, dk-0142).
- The [completion](../reference/commands.md#completion) script for bash holds no command names, so it
  needs no update with the kit. Suggestions come from the table that parses arguments and prints help.
  Completion only reads, and is silent on an error (dk-0175).
- A Tab runs no code of the folder it is pressed in: completion never hands over to the pinned copy and asks
  only the `coordination-kit` on `PATH` for its list of every workspace, in one call from `/`, and leaves out what
  does not use Delivery Kit. It suggests no revisions, which would need Git in the
  checkout (dk-0174).
- The option is `--workspace`, as in Coordination Kit. Coordination Kit alone decides
  [which workspace](../reference/commands.md#workspace) a command is about, so both kits agree (dk-0174).
- Without a named workspace, a project command can find the workspace that lists the project. Outside
  a workspace, `status` without a project reports all workspaces with delivery projects, each using
  its pinned version. `runner start` and `runner stop` require a workspace instead of choosing one (dk-0174).
- Every output names its project or workspace, so that no caller has to guess (dk-0174).
- Text output is a report or one sentence for each command, and `status` shows only what is not normal. The
  general help lists the commands that only other programs run last (dk-0186).
- Printed JSON uses camelCase keys. State files and events keep their own field names, some of them
  snake_case (dk-0131).
- A problem is an object with a code, a message and, where known, a path or subject (dk-0131).
- The JSON that Coordination Kit reads states each fact once: no field repeats another or the exit code, and a
  list of problems is flat, with the project as subject. `status` takes the report of another workspace's
  Delivery Kit only in its own schema (dk-0187).
- On a paused project, `delivery ship` warns about a pending request. A request that already
  started continues through a pause (dk-0173).
- `check` makes no network call (dk-0130). It warns of a forbidden tracked path rather than blocking
  startup for every project in the workspace (dk-0177).
- Trusted local access to the workspace and the checkouts authorizes every command; Delivery Kit does not
  check who calls it (dk-0112, [architecture](../design/architecture.md#coordination-kit-boundary)).

### State

- Delivery Kit writes its state under the workspace and nothing into a checkout except Git metadata and the
  effects of gate commands (dk-0120, [state](../reference/state.md#repository-writes)).
- The product has no migrations and reads no old formats. When a format changes, check the live state,
  convert it once with a command outside the product, and then remove the old reader (dk-0135).
- `delivery-control.json` rejects unknown keys, and an invalid record blocks deliveries until someone
  repairs it. Request receipts and `push-intent.json` ignore unknown keys (dk-0135).
- A runner claims a control record again when it lacks the runner's token, as one does that was deleted and
  written again, but only an explicit command replaces a deleted one (dk-0171).
- A request receipt that cannot be read is kept and reported with its path, and holds back no other request
  (dk-0171).
- `workspace move` takes the state along, so that no pause or unfinished delivery is lost. It refuses
  unless Coordination Kit says that the workspace left the old folder, so that a call by hand cannot
  split a workspace (dk-0179).
- [Retention](../reference/state.md#retention) skips deletion when it cannot read the records that
  identify the latest and unfinished commits (dk-0151, dk-0173).
- A project without a control record gets one from `enabled` when the runner first claims it.
  `delivery pause` and `delivery resume` override the setting, also before that claim (dk-0121, dk-0147).
