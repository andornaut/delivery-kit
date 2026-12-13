# Review and events

The coordinated runner delegates scheduled reviews and event ingestion through its selected
adapter. Standalone delivery keeps its event log locally. See the [wire contract](runner.md#coordinator-cli-seam).

## Scheduled reviews

Coordination Kit owns the review route, the brief, the inbox inventory and the Claude and Codex
adapters. The route is `.coordination-kit/route.json` on the canonical layout and `var/route.json`
on the legacy layout. The runner's observer decides when a workspace `wakeMinutes` slot is due
and calls the selected adapter for it.
Coordination Kit resolves the route, stores the brief for the recipient when due and
records the slot result. The schema-2 route's `host` is the app ID. The host's
`reports.recipient` receives the review, and an active route's `targets` list contains
additional exact role keys. A solo app-mode route can use an empty list. `check-config`
validates the selected route when present. See the [solo route](https://github.com/andornaut/delivery-kit/blob/main/examples/solo/route.json)
or [Coordination Kit's legacy workspace route](https://github.com/andornaut/coordination-kit/blob/v16.0.0/examples/route.json).

The observer keeps the exact slot epoch in memory when the CLI returns a valid deferred
`compaction-reserved` result. On each existing minute pass it attempts a fresh due slot first,
then retries at most one older pending slot with its original `--slot`. Another
`compaction-reserved` deferral retains the slot. Any other outcome, including an ambiguous
receipt or a failed CLI call, ends the retry. Starting the runner begins with an empty retry
queue and skips scheduled slots already underway or missed. Coordination Kit owns the durable
result and deduplication for each slot.

## Events

The runner appends each bus event to `bus/events.jsonl` ([Event log](runner.md#event-log)). Each
observer pass and each appended event request the coordinator root's `coordination-kit events
ingest`. Coordination Kit stores the events and advances `bus/events.cursor`. It sends the
named recipient actionable outcomes and one COMPLETE report for each successful departure.
Routine progress stays in event history.

The runner and ingest [deduplicate events](runner.md#event-log) by their stable IDs. Each
`blocked-*` report states its own remedy:
`blocked-load` skips the attempt when its 15-minute load window expires at or above
`loadLimit`. A later departure can retry `blocked-load`, `blocked-gate`, `blocked-fetch` and
transient push failures. A red gate needs a fix merged on main, a non-fast-forward needs Tech
to merge the remote `main`, and an unreadable local `main` needs an operator fix.

Reference: [coordination-kit review](https://github.com/andornaut/coordination-kit/blob/main/docs/reference/review.md),
[upgrading to 6.1](../guides/upgrading.md#upgrading-to-61).
