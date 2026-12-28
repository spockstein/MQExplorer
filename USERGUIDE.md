# MQ Explorer user guide

- [Connect](#connect)
- [Environments and read-only connections](#environments-and-read-only-connections)
- [Browse messages](#browse-messages)
- [Fix dead letters](#fix-dead-letters)
- [Send messages](#send-messages)
- [Delete and clear](#delete-and-clear)
- [Watch queues](#watch-queues)
- [IBM MQ remote queues](#ibm-mq-remote-queues)
- [Audit log](#audit-log)
- [Settings](#settings)
- [Problems and answers](#problems-and-answers)

## Connect

Select **+** in the MQ Explorer view, choose a broker, fill in the form and select **Test Connection**. Passwords and keys go to VS Code's Secret Storage.

### RabbitMQ

| Field | Notes |
| --- | --- |
| Host, port | The AMQP port, usually 5672, or 5671 with TLS |
| Management API URL | Such as `https://rabbit.example.com:15671`. Lists queues, counts and exchanges |
| Management username, password | Only if they differ from the AMQP login |
| Management CA certificate | The PEM text, if the server uses your own certificate authority |
| Virtual host | `/` if you leave it empty |

### Azure Service Bus

| Sign in with | What you need |
| --- | --- |
| Connection string | From the Azure portal |
| My VS Code account | The namespace, such as `shop.servicebus.windows.net` |
| Client secret | Namespace, tenant ID, client ID and secret |

| To do this | Role, or key right |
| --- | --- |
| List queues and see counts | Azure Service Bus Data Owner, or Manage |
| Browse, delete | Azure Service Bus Data Receiver, or Listen |
| Send | Azure Service Bus Data Sender, or Send |

Resending needs both the Receiver and the Sender role. If you may not list queues, type their names under **Known queues**.

### AWS SQS

| Sign in with | Notes |
| --- | --- |
| AWS profile | Reads your AWS config files. Works with IAM Identity Center (SSO), roles and MFA |
| Default credential chain | Environment variables, default profile or machine role |
| Access keys | Stored in Secret Storage |

If an SSO sign-in has expired, MQ Explorer offers a terminal with the `aws sso login` command ready to run.

### IBM MQ

Enter the queue manager, host, port, channel, and a username and password if needed. If your user may not run admin commands, type the queue names under **Known queues**.

The IBM MQ client is included on Windows and Linux with an Intel or AMD processor. On a Mac with Apple silicon, install it first: see [IBM's Homebrew page](https://github.com/ibm-messaging/homebrew-ibmmq). The other brokers need nothing extra.

### Kafka

Enter the brokers as `host:port`, separated by commas. SSL and SASL are supported.

### ActiveMQ

Uses STOMP, usually on port 61613. STOMP gives no message counts, so the tree shows names only.

## Environments and read-only connections

Mark each connection as Local, Test or Prod. The badge and its color show everywhere, such as `[PROD] Shop`.

- A Prod connection is read-only. Change this with **Read-only** in the form.
- To make changes, select the unlock icon and type the connection's name. It locks again after 15 minutes, or when you select **Lock**.
- Browsing RabbitMQ and SQS changes messages a little, so read-only connections block it. To allow it, turn on **Allow browsing while read-only**.

## Browse messages

Select the eye icon on a queue. Select a message to see it as text, JSON, XML or hex, with its properties.

- The filter searches only the messages on the current page.
- Large bodies load when you ask for them. The limit is a setting.

| Broker | What browsing does |
| --- | --- |
| Service Bus, IBM MQ, Kafka, ActiveMQ | Changes nothing |
| RabbitMQ | Returns the messages marked as redelivered. Before RabbitMQ 4, a quorum queue counts each browse as a delivery, and the browser warns about its limit |
| SQS | Hides messages while the page loads and raises their receive count. A queue with a low maximum receive count can move them to its dead-letter queue |

## Fix dead letters

1. Expand a queue and select **Dead letters**.
2. Select a message and open the **Dead-letter history** tab.
3. To correct it, select **Edit and Resend**. To send messages as they are, tick them and select **Resend Selected**, or select **Resend All**.
![Dead-letter history of a message](images/dead-letter-history.png)

4. Check the target and the warnings in the preview, add a note for the audit log if you like, and select **Resend**.

Good to know:

- **Originals stay by default.** Turn on `mqexplorer.deadLetters.removeOriginalAfterResend` to remove each one after its copy is confirmed.
- **Cancel** stops after the messages in progress. Nothing is lost.
- **Service Bus subscriptions** cannot be sent to directly. A resend goes to the topic, so other subscriptions can get the message too. The preview says so.
- **SQS** also has **Redrive All to Source Queues**, which AWS runs on its side. You can cancel it.
- **Service Bus sessions:** dead letters of queues with sessions work. Deleting their normal messages is not supported yet.

## Send messages

Select the arrow icon on a queue, topic or exchange. The form shows only the fields your broker uses. It stays open after sending, with a link to the new message.

![Send form for a RabbitMQ queue](images/send.png)

### Message templates

Put files in `.mqexplorer/messages` in your workspace, then choose **Send from Template** on a queue. Any file is used as the message body. To set properties as well, use this format:

```json
{
  "$schema": "mqexplorer-template-v1",
  "name": "New order",
  "body": { "orderId": 1042 },
  "contentType": "application/json",
  "properties": { "tenant": "eu" },
  "rabbitmq": { "routingKey": "order.created" }
}
```

- Use `bodyFile` instead of `body` to read the body from another file in the workspace.
- A section named `rabbitmq`, `azureservicebus`, `awssqs`, `ibmmq`, `kafka` or `activemq` applies to that broker only.
- MQ Explorer warns you if a template looks like it holds a secret.

## Delete and clear

Tick messages and select **Delete Selected**, or use **Clear Queue** in the menu of a queue. Clearing, and deleting more than one message, asks you to type the queue name.

- If some messages could not be deleted, the report says which and why.
- On Service Bus, a delete has to receive the messages in front. It is refused if that would move another message to the dead letters.
- Kafka and ActiveMQ offer neither. Kafka removes messages by its retention settings, and ActiveMQ has Purge in its web console.

## Watch queues

Choose **Pin to Watch** on a queue or its dead letters (RabbitMQ, Service Bus and SQS). Counts update every 10 seconds while you are connected, and no messages are read.

You get one alert when a count reaches its threshold, and no more until it has dropped below. Use **Set Alert Thresholds** on a pin to change its limits.

## IBM MQ remote queues

- Remote, alias and model queues are listed with their target.
- You can send to a remote queue. It holds no messages, so there is nothing to browse, delete or clear.
- **Browse Transmission Queue** shows messages that wait to be sent, with their destination. They can only be looked at.
- **Open Target Queue** goes to the queue on the other queue manager, if you have a connection to it.

## Audit log

Every send, resend, delete and clear is recorded in a file on your computer: when, where, how many, and the result. Message content is never recorded. A run that was interrupted has a start and no end.

Use **Show**, **Export** or **Clear Audit Log** in the Command Palette.

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| `mqexplorer.safety.unlockMinutes` | `15` | How long a connection stays unlocked |
| `mqexplorer.safety.prodReadOnlyByDefault` | `true` | Makes a connection read-only when you mark it as Prod |
| `mqexplorer.deadLetters.removeOriginalAfterResend` | `false` | Removes a dead letter after its copy is confirmed |
| `mqexplorer.browse.maxMessages` | `100` | Messages per page |
| `mqexplorer.messageSizeLimit` | `1048576` | Bodies larger than this many bytes load only on request |
| `mqexplorer.defaultMessageFormat` | `auto` | The tab that opens first |
| `mqexplorer.sqs.browseVisibilitySeconds` | `5` | How long SQS may hide messages while a page loads |
| `mqexplorer.watch.intervalSeconds` | `10` | How often pinned queues are read |
| `mqexplorer.watch.defaultBacklogThreshold` | `1000` | Alert at this many messages |
| `mqexplorer.watch.defaultDeadLetterThreshold` | `1` | Alert at this many dead letters |
| `mqexplorer.templates.folder` | `.mqexplorer/messages` | Where templates are |
| `mqexplorer.connectionTimeout` | `30` | Seconds to wait for a connection |
| `mqexplorer.showStatusBarItem` | `true` | Shows the lock state in the status bar |

## Problems and answers

| Problem | What to do |
| --- | --- |
| RabbitMQ shows a certificate error | Paste your CA certificate into the form. Turn off the certificate check only on a network you trust |
| Service Bus says listing is not allowed | Ask for the Data Owner role, or type the names under **Known queues** |
| The AWS sign-in has expired | Run the `aws sso login` command that MQ Explorer offers, then connect again |
| IBM MQ lists no queues | Type the names under **Known queues**, or ask for the right to run admin commands |
| A button is grey | Hold the pointer over it. The connection is probably read-only |
| A count shows `?` | The broker did not give one |
| Something else | Open **View > Output**, choose the MQ Explorer channel of your broker, and [open an issue](https://github.com/spockstein/mqexplorer/issues) |
