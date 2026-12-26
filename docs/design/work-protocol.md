# Work protocol

Coordination Kit owns the work protocol, enrollment and request accounting
([Coordination Kit work protocol](https://github.com/andornaut/coordination-kit/blob/main/docs/design/work-protocol.md)).
Delivery Kit reads the `status` of each project's `docs/work/<id>.md` to fill the `work` field of
deploy events ([Message body](../reference/runner.md#message-body)).
