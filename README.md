# MQ Explorer for VS Code

**Find and fix stuck messages without leaving your editor, safely enough for production.**

One tree for RabbitMQ, Azure Service Bus, AWS SQS, IBM MQ, Kafka and ActiveMQ. Free, open source, no telemetry.

![Finding a dead letter, correcting it and sending it back to its queue](images/demo.gif)

## Fix dead letters

- See dead letters next to the queue they came from, such as `orders 12 · 3 DL`.
- Read why each message failed, how often, and which queue it came from.
- Correct the body or headers, check a preview, and send it back to its source.
- Resend or delete many at once, with progress, cancel and a report you can copy.

A copy is always confirmed by the broker before its original is removed. If the connection drops, a message can arrive twice, but it is not lost.

![Preview of a resend, with its target and warnings](images/resend-preview.png)

## Safe for production

- **Read-only by default.** A connection marked `prod` blocks every change until you unlock it. The unlock ends by itself.
- **Clear and bulk delete ask you to type the queue name.**
- **Audit log.** Every change is recorded on your computer, without message content.
- **Credentials stay in VS Code's Secret Storage.** Exported profiles do not contain them.

## Watch queues

Pin a queue to see its live count. You get one alert when the backlog or the number of dead letters passes your threshold.

## Send messages

Send with headers, routing keys, FIFO groups and other properties of your broker. Keep the messages you use often as [templates](USERGUIDE.md#message-templates) in your repository.

![RabbitMQ exchange with its bound queues and routing keys](images/exchanges.png)

## What works where

| | RabbitMQ | Service Bus | SQS | IBM MQ | Kafka | ActiveMQ |
| --- | :-: | :-: | :-: | :-: | :-: | :-: |
| Browse and send | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Message counts | ✓ | ✓ | ✓ | ✓ | ✓ | |
| Delete messages, clear a queue | ✓ | ✓ | ✓ | ✓ | | |
| Dead letters: resend and delete | ✓ | ✓ | ✓ | | | |
| Watch and alerts | ✓ | ✓ | ✓ | | | |
| Redrive all | | | ✓ | | | |
| Exchanges and bindings | ✓ | | | | | |
| Topics and subscriptions | | ✓ | | | | |
| Remote and transmission queues | | | | ✓ | | |

**Browsing is not free on every broker.** RabbitMQ marks browsed messages as redelivered. SQS hides them for a moment and raises their receive count. The browser says so each time, and a read-only connection blocks it unless you allow it.

## Get started

1. Install [MQ Explorer](https://marketplace.visualstudio.com/items?itemName=PraxAI.mqexplorer) and select its icon in the Activity Bar.
2. Select **+**, choose your broker and fill in the connection.
3. Choose an environment. `Prod` makes the connection read-only.
4. Select **Test Connection**, then **Save**.
5. Select the plug icon next to the connection to connect.

You can sign in to Service Bus with your VS Code Microsoft account, and to SQS with an AWS profile, including IAM Identity Center (SSO). The [user guide](USERGUIDE.md) covers every broker, all settings and the permissions you need.

## Privacy

MQ Explorer talks only to your brokers and to the sign-in services you choose. It collects no usage data.

## Help and contributing

Report problems on [GitHub](https://github.com/spockstein/mqexplorer/issues). To work on the code, see [CONTRIBUTING.md](CONTRIBUTING.md). Changes are listed in the [changelog](CHANGELOG.md).

[MIT License](LICENSE)
