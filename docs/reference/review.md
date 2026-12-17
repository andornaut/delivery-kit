# Review and messages

## Scheduled reviews

DK15 runs app departure schedules and periodic local resource sampling.
Coordination Kit owns review-on-demand and runs independently of Delivery Kit.
Delivery Kit does not schedule periodic reviews.

## Messages

The runner sends each delivery event as a Coordination Kit message to the
event's app and every `notify` address in `delivery-workspace.json`. It needs
`coordination-kit.json` at the workspace root and an installed Coordination Kit
20 CLI; otherwise it logs each event to `runner.log` and sends nothing. Pending
messages never hold back local drain, `runner stop` or startup. See
[Delivery messages](runner.md#delivery-messages) for keys, bodies and retries.

CI and deploy events retain separate outcomes for the exact pushed commit.
Successful CI can accompany a skipped deployment.
