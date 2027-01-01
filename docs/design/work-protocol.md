# Work protocol

Coordination Kit owns the work protocol, enrollment and request accounting
([Coordination Kit work protocol](https://github.com/andornaut/coordination-kit/blob/main/docs/design/work-protocol.md)).
The [delivery result](../reference/runner.md#events) lists work completed since the last
successful or skipped deployment. For `deploy_success` and `deploy_skipped`, Delivery Kit
compares `docs/work/<id>.md` at both commits. The `work` field lists IDs newly marked
`status: done`, or is null if the comparison is unavailable.
