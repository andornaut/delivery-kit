# Design

Each area summarizes the design and indexes its work items. The [documentation index](../README.md)
links to the detailed reference. Work-item links open the source repository. Start at the
[work index](https://github.com/andornaut/delivery-kit/tree/main/docs/work) for the convention and file list.

| Area                              | Covers                                                                           | Topic docs                                                                                                                        |
| --------------------------------- | -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| [runner](runner.md)               | The resident runner, deliveries, the gate, the observer and supervision          | [runner](../reference/runner.md), [configuration](../reference/configuration.md), [state](../reference/state.md)                  |
| [messages](messages.md)           | Moved to coordination-kit: common messages, delivery guards and the Claude spool | [runner](../reference/runner.md#delivery-messages)                                                                                |
| [review](review.md)               | The runner's delivery messages to Coordination Kit; reviews moved                | [runner](../reference/runner.md#delivery-messages), [commands](../reference/commands.md)                                          |
| [registry](registry.md)           | Moved to coordination-kit: the role registry, harness selection and readiness    | [commands](../reference/commands.md)                                                                                              |
| [work-protocol](work-protocol.md) | Moved to coordination-kit: the work protocol, enrollment and request accounting  | None                                                                                                                              |
| [packaging](packaging.md)         | The CLI bundle, checks, CI, package contents and releases                        | [libraries](../reference/libraries.md), [install](../guides/single-app.md#install-and-pin), [developing](../guides/developing.md) |
