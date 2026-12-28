import './vscodeStub';
import * as amqplib from 'amqplib';
import { ServiceBusAdministrationClient, ServiceBusClient } from '@azure/service-bus';
import Long from 'long';
import * as sqs from '@aws-sdk/client-sqs';
import { AWSSQSProvider } from '../../providers/AWSSQSProvider';
import { AzureServiceBusProvider } from '../../providers/AzureServiceBusProvider';
import { RabbitMQProvider } from '../../providers/RabbitMQProvider';
import type { EntityRef, IMQProvider } from '../../providers/IMQProvider';
import { startProxy } from './proxy';

/** What a shared test needs from a broker. Each run gets its own queues, so files can run side by side. */
export interface TestBroker {
    name: string;
    source: EntityRef;
    dead: EntityRef;
    /** A new provider, and a way to break its connection. */
    connect(): Promise<{ provider: IMQProvider; drop(): Promise<void> | void; close(): Promise<void> }>;
    /** Empty queues, then this many dead letters whose bodies are their IDs. */
    fill(ids: string[]): Promise<void>;
    /** The bodies of everything in a queue. The messages may be gone afterwards. */
    drain(ref: EntityRef): Promise<string[]>;
    stop(): Promise<void>;
    /** How long messages can stay hidden after a lost connection. */
    hiddenMs: number;
}

const chunks = <T>(items: T[], size: number) =>
    Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size));

export async function rabbit(id: string, port = 5673): Promise<TestBroker> {
    const [source, dead] = [`mqx-${id}`, `mqx-${id}-dead`];
    const admin = await amqplib.connect(`amqp://guest:guest@localhost:${port}`);
    const channel = await admin.createConfirmChannel();
    const drain = async (ref: EntityRef) => {
        const found: string[] = [];
        for (;;) {
            const message = await channel.get(ref.name, { noAck: true });
            if (!message) { return found; }
            found.push(message.content.toString());
        }
    };
    return {
        name: `RabbitMQ (port ${port})`, source: { kind: 'queue', name: source }, dead: { kind: 'queue', name: dead }, hiddenMs: 0, drain,
        async connect() {
            const proxy = await startProxy(port);
            const provider = new RabbitMQProvider();
            await provider.connect({ host: 'localhost', port: proxy.port, managementUrl: `http://localhost:${port + 10000}`, username: 'guest', password: 'guest' });
            return { provider, drop: () => proxy.cut(), close: async () => { await provider.disconnect().catch(() => undefined); proxy.close(); } };
        },
        async fill(ids) {
            await channel.assertQueue(dead);
            await channel.assertQueue(source, { arguments: { 'x-dead-letter-exchange': '', 'x-dead-letter-routing-key': dead } });
            await channel.purgeQueue(source);
            await channel.purgeQueue(dead);
            ids.forEach(text => channel.sendToQueue(source, Buffer.from(text), { messageId: text, persistent: true }));
            await channel.waitForConfirms();
            const rejecting = await admin.createChannel();
            for (let i = 0; i < ids.length; i++) { rejecting.reject(await rejecting.get(source) as amqplib.GetMessage, false); }
            await rejecting.close();
            while ((await channel.checkQueue(dead)).messageCount < ids.length) { await new Promise(r => setTimeout(r, 20)); }
        },
        async stop() {
            await channel.deleteQueue(source);
            await channel.deleteQueue(dead);
            await admin.close();
        }
    };
}

const BUS = 'Endpoint=sb://localhost;SharedAccessKeyName=RootManageSharedAccessKey;SharedAccessKey=SAS_KEY_VALUE;UseDevelopmentEmulator=true;';

export async function serviceBus(id: string): Promise<TestBroker> {
    const name = `mqx-${id}`;
    const client = new ServiceBusClient(BUS);
    const setup = new AzureServiceBusProvider();
    await setup.connect({ connectionString: BUS });
    const admin: ServiceBusAdministrationClient = (setup as any).adminClient;
    const dead: EntityRef = { kind: 'queue', name, subQueue: 'deadLetter' };
    const create = async () => {
        if (await admin.queueExists(name)) { await admin.deleteQueue(name); }
        await admin.createQueue(name, { lockDuration: 'PT1M', maxDeliveryCount: 10 });
    };
    return {
        name: 'Azure Service Bus', source: { kind: 'queue', name }, dead, hiddenMs: 60000,
        async connect() {
            const provider = new AzureServiceBusProvider();
            await provider.connect({ connectionString: BUS });
            return {
                provider,
                // The client reconnects by itself after a short break, so the loss has to be for good
                drop: () => (provider as any).serviceBusClient.close(),
                close: () => provider.disconnect().catch(() => undefined)
            };
        },
        async fill(ids) {
            await create();
            const sender = client.createSender(name);
            for (const part of chunks(ids, 200)) { await sender.sendMessages(part.map(text => ({ body: Buffer.from(text), messageId: text }))); }
            await sender.close();
            const receiver = client.createReceiver(name);
            for (let done = 0; done < ids.length;) {
                const batch = await receiver.receiveMessages(ids.length - done, { maxWaitTimeInMs: 3000 });
                await Promise.all(batch.map(m => receiver.deadLetterMessage(m, { deadLetterReason: 'Test', deadLetterErrorDescription: '' })));
                done += batch.length;
            }
            await receiver.close();
        },
        async drain(ref) {
            // Peeked, because a receive misses locked messages, and released ones for some seconds. fill() starts a new queue
            const receiver = client.createReceiver(name, { subQueueType: ref.subQueue, skipParsingBodyAsJson: true });
            const found: string[] = [];
            for (let next = Long.fromNumber(0); ;) {
                const page = await receiver.peekMessages(250, { fromSequenceNumber: next });
                if (page.length === 0) { break; }
                found.push(...page.map(m => m.body.toString()));
                next = page[page.length - 1].sequenceNumber!.add(1);
            }
            await receiver.close();
            return found;
        },
        async stop() {
            await admin.deleteQueue(name);
            await client.close();
            await setup.disconnect();
        }
    };
}

export async function amazonSqs(id: string): Promise<TestBroker> {
    const [source, dead] = [`mqx-${id}`, `mqx-${id}-dead`];
    const params = { region: 'us-east-1', endpoint: 'http://localhost:9324', credentials: { accessKeyId: 'x', secretAccessKey: 'x' } };
    const client = new sqs.SQSClient(params);
    const url = async (name: string) => (await client.send(new sqs.GetQueueUrlCommand({ QueueName: name }))).QueueUrl!;
    const remove = async () => {
        for (const name of [source, dead]) {
            await url(name).then(QueueUrl => client.send(new sqs.DeleteQueueCommand({ QueueUrl }))).catch(() => undefined);
        }
    };
    return {
        name: 'AWS SQS', source: { kind: 'queue', name: source }, dead: { kind: 'queue', name: dead }, hiddenMs: 120000,
        async connect() {
            const proxy = await startProxy(9324);
            const provider = new AWSSQSProvider();
            await provider.connect({ ...params, endpoint: `http://localhost:${proxy.port}`, maxRetries: 1 });
            return { provider, drop: () => proxy.cut(), close: async () => { await provider.disconnect(); proxy.close(); } };
        },
        async fill(ids) {
            await remove();
            const { QueueUrl } = await client.send(new sqs.CreateQueueCommand({ QueueName: dead }));
            const arn = (await client.send(new sqs.GetQueueAttributesCommand({ QueueUrl, AttributeNames: ['QueueArn'] }))).Attributes!.QueueArn;
            const { QueueUrl: sourceUrl } = await client.send(new sqs.CreateQueueCommand({
                QueueName: source, Attributes: { VisibilityTimeout: '0', RedrivePolicy: JSON.stringify({ deadLetterTargetArn: arn, maxReceiveCount: 1 }) }
            }));
            const send = (part: string[]) => client.send(new sqs.SendMessageBatchCommand({
                QueueUrl: sourceUrl, Entries: part.map((text, i) => ({ Id: String(i), MessageBody: text }))
            }));
            await Promise.all(chunks(ids, 10).map(send));
            const count = async () => Number((await client.send(new sqs.GetQueueAttributesCommand({
                QueueUrl, AttributeNames: ['ApproximateNumberOfMessages']
            }))).Attributes!.ApproximateNumberOfMessages);
            // The second receive of a message moves it to the dead letters
            while (await count() < ids.length) {
                await Promise.all(Array.from({ length: 10 }, () => client.send(new sqs.ReceiveMessageCommand({ QueueUrl: sourceUrl, MaxNumberOfMessages: 10 }))));
            }
        },
        async drain(ref) {
            const QueueUrl = await url(ref.name);
            // On the source, receiving would dead-letter messages again
            await client.send(new sqs.SetQueueAttributesCommand({ QueueUrl, Attributes: { RedrivePolicy: '', VisibilityTimeout: '30' } })).catch(() => undefined);
            const found: string[] = [];
            for (let empty = 0; empty < 2;) {
                const { Messages = [] } = await client.send(new sqs.ReceiveMessageCommand({ QueueUrl, MaxNumberOfMessages: 10, VisibilityTimeout: 30 }));
                empty = Messages.length ? 0 : empty + 1;
                found.push(...Messages.map(m => m.Body!));
                await Promise.all(Messages.map(m => client.send(new sqs.DeleteMessageCommand({ QueueUrl, ReceiptHandle: m.ReceiptHandle }))));
            }
            return found;
        },
        async stop() {
            await remove();
            client.destroy();
        }
    };
}
