# Design

Start with [Architecture](architecture.md) for the delivery model and its concepts. Each area below
states its current design and indexes its work items. Work-item links open the source
repository; the [work index](https://github.com/andornaut/delivery-kit/blob/main/docs/work/README.md)
describes the convention.

| Area                              | Covers                                                                   | Reference                                                                                                        |
| --------------------------------- | ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| [Runner](runner.md)               | The resident runner, deliveries, the gate, the observer and supervision  | [runner](../reference/runner.md), [configuration](../reference/configuration.md), [state](../reference/state.md) |
| [Packaging](packaging.md)         | The CLI bundle, module layers, checks, CI, package contents and releases | [libraries](../reference/libraries.md), [development](../guides/development.md)                                  |
| [Messages](messages.md)           | Delivery events as Coordination Kit messages                             | [delivery messages](../reference/runner.md#delivery-messages)                                                    |
| [Review](review.md)               | Reviewing delivery outcomes from delivery events                         | [delivery messages](../reference/runner.md#delivery-messages)                                                    |
| [Work protocol](work-protocol.md) | Work records that deploy events report                                   | [message body](../reference/runner.md#message-body)                                                              |
