# Review and messages

## Scheduled reviews

DK15 runs app delivery schedules and periodic local resource sampling.
Coordination Kit owns review-on-demand and runs independently of Delivery Kit.
Delivery Kit does not schedule periodic reviews.

## Messages

The runner sends each delivery event as a Coordination Kit message to its app
and every `--notify` address given to `run` or `start`
([Message recipients](commands.md#message-recipients)). Messaging is always on:
Delivery Kit requires an installed Coordination Kit 20 CLI at the Coordination
Kit root, and also logs each event to `runner.log`. Pending messages never hold
back local drain, `stop` or startup. See
[Delivery messages](runner.md#delivery-messages) for keys, bodies and retries.

CI and deploy events retain separate outcomes for the exact pushed commit.
Successful CI can accompany a skipped deployment.
