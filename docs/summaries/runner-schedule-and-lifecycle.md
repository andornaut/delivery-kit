---
title: Runner schedule and lifecycle
read-when: You change the runner's clock, observer, locks, identity, start or stop, or how it calls Coordination Kit
updated: 2027-01-01
---

## Current state

`runner start` starts one workspace runner per workspace, through its systemd user unit or launchd agent
when that is installed and detached otherwise. It holds the workspace lock, records its identity and runs one
project runner per delivery project in its process. Each project runner has its own lock, a delivery
loop and an observer that wakes every minute. `runner stop` waits until every project is idle, stops
the runner and waits for the lock. See the [runner design](../design/runner.md) and the [runner
reference](../reference/runner.md).

## Decisions

### Schedule

- The observer sleeps until the start of the minute after the clock reading that began its pass, at
  most 60 seconds if the clock steps back. A pass that runs past a minute boundary is followed at once
  by the next pass; minutes that passed entirely are not made up (dk-0013).
- A scheduled minute that began before the runner's first clock reading, or while a delivery was
  running, is never replayed ([runner design](../design/runner.md)). Contract cases that wait for a
  scheduled minute therefore hold the virtual clock until the runner is armed. Fix a missed minute in
  the wake computation or the arming, not with a longer timeout (dk-0006, dk-0013).

### Identity, start and stop

- The runner's identity comes only from the record it writes at start, `runner.json`, whose token is
  also in `runner.lock`. A delivery does not depend on that record (dk-0026,
  [runner record](../reference/runner.md#runner-record)). The runner clears the old lock token before writing
  its record, so a failed write cannot attest the previous PID (dk-0178).
- `runner stop` signals a PID only while the held lock carries the token of the record that names it,
  so a stale `runner.json` never leads to a signal. If the runner is not idle by the timeout, it stays
  untouched (dk-0028).
- A pending request of a paused project does not hold up a stop, since the runner cannot start it and the
  next runner keeps it. Neither does a failed deployment, which the next runner observes again (dk-0171).
- `runner start` succeeds only when the lock is held and the record names the process it spawned,
  for the same reason (dk-0028).
- Neither command changes a project's existing enabled or paused state (dk-0028).
- Each `runner start` takes the complete set of `--notify` addresses and never reuses those of the last
  runner, so that a caller that passes an emptied list clears the recipients (dk-0124).
- `runner start` runs the checks of `delivery-kit check` first and starts nothing when they report a
  problem (dk-0123).
- One workspace runner hosts every project of the workspace, and a project that fails to load or stops leaves the
  others running (dk-0120).
- systemd is optional. `runner service` (dk-0170) prints one template for every workspace and installs nothing;
  `runner start` and `runner stop` use it when it is installed, with the same JSON, so Coordination Kit
  needs no change (dk-0165, which replaces dk-0084).
- A unit's runner is stopped through systemd, never by a direct signal, since `Restart=always` would start it
  again. It is started with `systemctl restart`, since `start` waits for the restart delay of a unit that
  failed (dk-0165).
- A stop also stops an installed service that waits to restart beside a detached runner, which it would replace
  within 30 s. `status` tells when the installed file differs from what the release prints (dk-0169), and a
  start that does not come up in time leaves the runner running (dk-0170).
- Under the unit, the log goes to the journal, and to files otherwise.
  The runner decides by comparing its stderr with `JOURNAL_STREAM`, so any pair of unit and
  release works (dk-0166, [log](../reference/runner.md#log)).
- The log follows one convention with Coordination Kit's service, so that both read as one system: a line for each
  thing that happened, in words, with a level that says whether a person has to act. An event is that
  line and its message, with no JSON record; the runner's identity is only in `runner.json` (dk-0168,
  [log](../reference/runner.md#log)).
- `runner start` records its complete `--notify` set for the starts that the service manager makes (dk-0165).
- `runner start` with a runner that already runs succeeds and reports it, so that exit 0 alone means that an
  identified runner holds the lock (dk-0187).
- On macOS, launchd takes the place of systemd behind one interface, with the same commands and JSON. It has no
  templates, so each workspace has its own file, whose label has a digest of the workspace (dk-0167).
- A stop unloads the launchd agent, since `KeepAlive` would start it again, and waits until launchd no longer
  knows it, since a load before that fails (dk-0167).
- What the commands and a running runner exchange has its own protocol number, so an install needs no restart
  unless that number changes, and a mismatch is refused and reported. Raise `RUNNER_PROTOCOL` with an
  incompatible change to those files (dk-0165, [runner protocol](../reference/runner.md#runner-protocol)).

### Coordination Kit calls

- The runner reads its projects at startup. Before each gate and each push it asks `session list` again, and delivers no
  commit of a project that is gone from it. A list that it cannot read holds the delivery (dk-0177).
- Every call of Coordination Kit, from the runner, a command or completion, uses `--format json`, and Delivery Kit
  reads only that. The fakes in the tests refuse any other call (dk-0174).
- The runner starts the CLI installed in the workspace with its own Node binary, never through `npx`. A
  send has a time limit, does not hold `delivery.lock` and never delays a delivery (dk-0022,
  dk-0120).
- Each recipient of an event has its own key, derived from the event and the address, so a retry after a
  crash stores no second message (dk-0120).
- A message that Coordination Kit refuses is parked with its cause and never retried by itself, because
  the refusal is permanent, unless the installed interface is one the runner does not support (dk-0165).
  Transient failures are retried with a growing delay (dk-0120,
  [delivery messages](../reference/runner.md#delivery-messages)).
- Delivery Kit assumes no role names: messages go to the project, and failures that need action
  also to the `--notify` addresses, except a repeated failure of a delivery other than a failed gate (dk-0054, dk-0151,
  dk-0152, [delivery messages](../reference/runner.md#delivery-messages)).

## Limits

- The Coordination Kit interface is checked when a command starts and when a send is refused. While an
  incompatible version is installed under a running runner, refused messages wait in the outbox, which only
  `outboxPending` and the runner log show ([messages](../../src/runner/messages.ts)).
