# Work protocol

Coordination Kit owns the work protocol, enrollment and request accounting
([Coordination Kit work protocol](https://github.com/andornaut/coordination-kit/blob/main/docs/design/work-protocol.md)).
The message of a [`deploy_success` or `deploy_skipped`](../reference/runner.md#events) lists the work
completed since the last successful or skipped deployment. Delivery Kit compares
`docs/work/<id>.md` at both commits and names the IDs newly marked `status: done`. If it cannot
compare them, the message lists no work.
