---
title: Runner schedule and lifecycle
read-when: You change the runner's clock, observer, locks, identity, start or stop, or how it calls Coordination Kit
updated: 2026-12-25
---

## Current state

`runner start` spawns one detached root runner per Coordination Kit root. It holds the root locks,
records its identity and runs one app runner per delivery app in its process. Each app runner has its
own locks, a delivery loop and an observer that wakes every minute. `runner stop` waits until every
app is idle, signals the runner and waits for the locks. See the
[runner design](../design/runner.md) and the [runner reference](../reference/runner.md).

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
  [runner record](../reference/runner.md#runner-record)).
- `runner stop` signals a PID only while the held lock carries the token of the record that names it,
  so a stale `runner.json` never leads to a signal. If the runner is not idle by the timeout, it stays
  untouched (dk-0028).
- `runner start` succeeds only when both locks are held and the record names the process it spawned,
  for the same reason (dk-0028).
- Neither command changes an app's existing enabled or paused state (dk-0028).
- The wait for the locks after the signal must stay longer than the time a stopped gate command gets
  before it is killed (dk-0123, [gate](../../src/gate/gate.ts),
  [lifecycle](../../src/supervision/lifecycle.ts)).

### Coordination Kit calls

- The runner starts the CLI installed at the root with its own Node binary, never through `npx`. A
  send has a time limit, does not hold `departure.lock` and never delays a delivery (dk-0022,
  dk-0120).
- Delivery Kit assumes no crew or role names: messages go to the app, and failures that need action
  also to the `--notify` addresses, except a repeated `blocked-*` failure (dk-0054, dk-0151, dk-0152,
  [delivery messages](../reference/runner.md#delivery-messages)).

## Limits

- The Coordination Kit version is checked when a command starts, not on each send. If an incompatible
  version is installed under a running runner, a send that it refuses is parked (dk-0022,
  [messages](../../src/runner/messages.ts)).
