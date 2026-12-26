# Messages

Coordination Kit owns agent messages, their delivery guards and the Claude spool ([Coordination Kit
messages](https://github.com/andornaut/coordination-kit/blob/main/docs/design/messages.md)).
Delivery Kit sends final results and failures through the Coordination Kit CLI and only logs the
steps between. Only a failure that needs action wakes its recipients, because each wake costs a turn ([Delivery
messages](../reference/runner.md#delivery-messages)).
