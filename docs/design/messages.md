# Messages

Coordination Kit owns agent messages, wakes and the guards before a wake ([Coordination Kit
messages](https://github.com/andornaut/coordination-kit/blob/main/docs/design/messages.md)).
Delivery Kit sends final results and failures through the Coordination Kit CLI and only logs the
steps between. Only failures wake their recipients, because each wake costs a turn ([Delivery
messages](../reference/runner.md#delivery-messages)).
