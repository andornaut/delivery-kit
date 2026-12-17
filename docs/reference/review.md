# Review and events

## Scheduled reviews

DK14 runs app departure schedules and periodic local resource sampling.
Coordination Kit owns review-on-demand and runs independently of Delivery Kit.
Delivery Kit does not schedule periodic reviews or invoke Coordination Kit.

## Events

The runner appends typed events to its local `bus/events.jsonl`.
Configure the external Coordination Kit consumer to read the same app ID and
bus directory. Run its ingest operation independently of the delivery runner.
The consumer owns cursor advancement and deduplication. Unconsumed events never
hold back local drain, `runner stop` or startup. Preserve the log, rotations and
cursor together during migration. See the
[wire contract](runner.md#event-log) for event IDs and cursor format.

CI and deploy events retain separate outcomes for the exact pushed commit.
Successful CI can accompany a skipped deployment.
