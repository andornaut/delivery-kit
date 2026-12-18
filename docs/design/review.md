# Review

Coordination Kit owns role messaging, inbox reads and wakes, and runs independently. Delivery Kit
schedules no reviews. The runner sends delivery events to Coordination Kit as messages through its
installed CLI.

Reference: [delivery messages](../reference/runner.md#delivery-messages), [coordination-kit messages](https://github.com/andornaut/coordination-kit/blob/main/docs/design/messages.md).

## Work items

| ID      | Title                                                 | Link                                                                                   |
| ------- | ----------------------------------------------------- | -------------------------------------------------------------------------------------- |
| dk-0001 | Accept Claude route targets in inbox snapshot and ack | [dk-0001.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0001.md) |
| dk-0005 | Accept shell and waiting Claude session statuses      | [dk-0005.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0005.md) |
| dk-0041 | Retry reviews deferred by store compaction            | [dk-0041.md](https://github.com/andornaut/delivery-kit/blob/main/docs/work/dk-0041.md) |
