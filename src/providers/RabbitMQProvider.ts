import * as vscode from 'vscode';
import * as amqplib from 'amqplib';
import { Connection, Channel, connect } from 'amqplib/callback_api';
import { v4 as uuidv4 } from 'uuid';
import {
    IMQProvider,
    QueueInfo,
    TopicInfo,
    BrowseOptions,
    Message,
    MessageProperties,
    QueueProperties,
    TopicProperties,
    BrowsePage,
    BrowsePageOptions,
    BindingInfo,
    EntityCounts,
    EntityRef,
    HeldMessage,
    MessageEdits,
    ProviderCapabilities,
    ResendPreview,
    ResendSender,
    SettlementSession
} from './IMQProvider';
import { RabbitMQConnectionProfile } from '../models/connectionProfile';
import { deleteByKeys } from '../core/bulkRunner';
import { findDeadLetterQueues, readDeathHistory, withoutBrokerHeaders } from '../core/rabbitDeadLetters';
import { RabbitManagementClient } from './rabbitManagementClient';
import { RabbitKeyAssigner } from '../core/rabbitMessageKey';

/** A delete holds the messages it reads, so limit how many it can hold. */
const MAX_MESSAGES_HELD = 10000;

function toCounts(queue: Record<string, any>): EntityCounts {
    return { active: queue.messages_ready ?? queue.messages ?? 0, inFlight: queue.messages_unacknowledged ?? 0 };
}

/**
 * Closing a channel also returns messages, but a quorum queue counts that as a
 * failed delivery and drops the message at its limit. Returning them does not.
 */
function returnHeld(channel: any): void {
    try {
        channel.nackAll(true);
    } catch {
        // The channel is already closed, so the broker has them back
    }
}

/** The queue a dead letter came from. The queue the user opened is the fallback. */
function resendTarget(message: Message, from: EntityRef, source?: EntityRef): string | undefined {
    const target = message.deadLetter?.source?.name ?? source?.name;
    return target === from.name ? undefined : target;
}

/** Resolves when the broker has stored the message, and fails if no queue took it. */
function publishAndConfirm(channel: any, exchange: string, routingKey: string, content: Buffer, options: amqplib.Options.Publish): Promise<void> {
    return new Promise((resolve, reject) => {
        let returned: string | undefined;
        const onReturn = (msg: any) => { returned = msg.fields.replyText; };
        const done = (error?: Error | null) => {
            channel.off('return', onReturn);
            channel.off('close', onClose);
            if (error) {
                reject(error);
            } else if (returned) {
                reject(new Error(`RabbitMQ could not deliver the message to "${routingKey}": ${returned}. Check that the queue exists.`));
            } else {
                resolve();
            }
        };
        const onClose = () => done(new Error('The channel closed before the broker confirmed the message'));
        channel.on('return', onReturn);
        channel.on('close', onClose);
        channel.publish(exchange, routingKey, content, options, (error: Error | null) => done(error));
    });
}

/**
 * RabbitMQ Provider implementation
 */
export class RabbitMQProvider implements IMQProvider {
    private connection: any | null = null;
    private channel: any | null = null;
    private connectionParams: RabbitMQConnectionProfile['connectionParams'] | null = null;
    private management: RabbitManagementClient | null = null;
    private outputChannel: vscode.OutputChannel;
    private context: vscode.ExtensionContext | undefined;

    constructor() {
        this.outputChannel = vscode.window.createOutputChannel('MQExplorer: RabbitMQ Provider');
    }

    /**
     * Connect to RabbitMQ
     * @param connectionParams Connection parameters
     * @param context VS Code extension context
     */
    public async connect(connectionParams: Record<string, any>, context?: vscode.ExtensionContext): Promise<void> {
        try {
            this.log(`Connecting to RabbitMQ at ${connectionParams.host}:${connectionParams.port}`);
            this.context = context;
            this.connectionParams = connectionParams as RabbitMQConnectionProfile['connectionParams'];

            this.management = new RabbitManagementClient(this.connectionParams);

            // Build connection URL
            const protocol = this.connectionParams.useTLS ? 'amqps' : 'amqp';
            const auth = this.connectionParams.username ?
                `${encodeURIComponent(this.connectionParams.username)}:${encodeURIComponent(this.connectionParams.password || '')}@` :
                '';
            const vhost = this.connectionParams.vhost ?
                `/${encodeURIComponent(this.connectionParams.vhost)}` :
                '';

            const url = `${protocol}://${auth}${this.connectionParams.host}:${this.connectionParams.port}${vhost}`;

            // Set up TLS options if needed
            const options: any = {};
            if (this.connectionParams.useTLS && this.connectionParams.tlsOptions) {
                // Create socket options for TLS
                options.cert = this.connectionParams.tlsOptions.cert;
                options.key = this.connectionParams.tlsOptions.key;
                options.ca = this.connectionParams.tlsOptions.ca;
                options.passphrase = this.connectionParams.tlsOptions.passphrase;
                options.rejectUnauthorized = this.connectionParams.tlsOptions.rejectUnauthorized;
            }

            // Connect to RabbitMQ
            this.connection = await amqplib.connect(url, options);

            // Create a channel
            this.channel = await this.connection.createChannel();

            // Set up connection error handlers
            this.connection.on('error', (err) => {
                this.log(`Connection error: ${err.message}`, true);
                this.connection = null;
                this.channel = null;
            });

            this.connection.on('close', () => {
                this.log('Connection closed');
                this.connection = null;
                this.channel = null;
            });

            this.log('Successfully connected to RabbitMQ');
        } catch (error) {
            this.log(`Error connecting to RabbitMQ: ${(error as Error).message}`, true);
            this.connection = null;
            this.channel = null;
            throw error;
        }
    }

    /**
     * Disconnect from RabbitMQ
     */
    public async disconnect(): Promise<void> {
        try {
            this.log('Disconnecting from RabbitMQ');

            if (this.channel) {
                await this.channel.close();
                this.channel = null;
            }

            if (this.connection) {
                await this.connection.close();
                this.connection = null;
            }

            this.log('Successfully disconnected from RabbitMQ');
        } catch (error) {
            this.log(`Error disconnecting from RabbitMQ: ${(error as Error).message}`, true);
            throw error;
        }
    }

    /**
     * Check if connected to RabbitMQ
     */
    public isConnected(): boolean {
        return this.connection !== null && this.channel !== null;
    }

    /**
     * List queues in RabbitMQ
     * @param filter Optional filter to limit returned queues
     */
    public async listQueues(filter?: string): Promise<QueueInfo[]> {
        try {
            this.checkConnection();
            this.log('Listing queues');

            const [queues, exchanges, bindings] = await Promise.all([
                this.management!.queues(), this.management!.exchanges(), this.management!.bindings()
            ]);
            const routes = findDeadLetterQueues(queues, exchanges, bindings);
            const depths = new Map(queues.map(q => [q.name, q.messages || 0]));
            const sources = new Map<string, string[]>();
            for (const [source, route] of routes) {
                for (const target of route.queues) {
                    sources.set(target, [...sources.get(target) ?? [], source]);
                }
            }

            const queueInfos = queues.map((q): QueueInfo => {
                const route = routes.get(q.name);
                const deadLetters = route?.queues.filter(name => name !== q.name).map(name => ({
                    ref: { kind: 'queue' as const, name },
                    count: depths.get(name) ?? 0,
                    sharedBy: sources.get(name)!
                }));
                return {
                    name: q.name,
                    depth: q.messages,
                    type: q.durable ? 'Durable' : 'Transient',
                    description: `${q.messages} messages, ${q.consumers} consumers`,
                    counts: { ...toCounts(q), deadLetter: deadLetters?.reduce((sum, d) => sum + (d.count ?? 0), 0) },
                    deadLetters,
                    deadLetterWarning: route?.warning,
                    deadLetterOf: sources.get(q.name)
                };
            });

            // Apply filter if provided
            const filteredQueues = filter
                ? queueInfos.filter(q => q.name.toLowerCase().includes(filter.toLowerCase()))
                : queueInfos;

            this.log(`Found ${filteredQueues.length} queues`);
            return filteredQueues;
        } catch (error) {
            this.log(`Error listing queues: ${(error as Error).message}`, true);
            throw error;
        }
    }

    /**
     * List topics (exchanges) in RabbitMQ
     * @param filter Optional filter to limit returned topics
     */
    public async listTopics(filter?: string): Promise<TopicInfo[]> {
        try {
            this.checkConnection();
            this.log('Listing topics (exchanges)');

            // Get all exchanges from the server
            const exchanges = await this.management!.exchanges();

            // Filter out the default exchanges
            const userExchanges = exchanges.filter(e => !['', 'amq.direct', 'amq.fanout', 'amq.headers', 'amq.match', 'amq.topic'].includes(e.name));

            // Convert to TopicInfo objects
            const topicInfos = userExchanges.map(e => ({
                name: e.name,
                topicString: e.name,
                type: e.type,
                description: `Type: ${e.type}, Durable: ${e.durable}`,
                status: 'Active'
            }));

            // Apply filter if provided
            const filteredTopics = filter
                ? topicInfos.filter(t => t.name.toLowerCase().includes(filter.toLowerCase()))
                : topicInfos;

            this.log(`Found ${filteredTopics.length} topics (exchanges)`);
            return filteredTopics;
        } catch (error) {
            this.log(`Error listing topics: ${(error as Error).message}`, true);
            throw error;
        }
    }

    public async listBindings(exchange: string): Promise<BindingInfo[]> {
        this.checkConnection();
        return (await this.management!.bindings())
            .filter(b => b.source === exchange)
            .map(b => ({
                destination: b.destination, destinationType: b.destination_type, routingKey: b.routing_key, arguments: b.arguments
            }));
    }

    public getCapabilities(): ProviderCapabilities {
        return { browse: 'requeues', deadLetters: true, resend: true, redrive: false };
    }

    public async getCounts(ref: EntityRef): Promise<EntityCounts> {
        this.checkConnection();
        // The management statistics are some seconds old, but Resend All needs the number of now
        const [queue, now] = await Promise.all([
            this.management!.queue(ref.name),
            this.withChannel<{ messageCount: number }>('channel', channel => channel.checkQueue(ref.name))
        ]);
        return { ...toCounts(queue), active: now.messageCount };
    }

    /**
     * Browse messages in a queue. RabbitMQ has no true peek: messages are read
     * without acknowledging them and then returned, which marks them as redelivered.
     */
    public async browseMessages(queueName: string, options?: BrowseOptions): Promise<Message[]> {
        const page = await this.browse({ kind: 'queue', name: queueName },
            { limit: options?.limit || 10, cursor: String(options?.startPosition || 0) });
        return page.messages;
    }

    /** The cursor is the position in the queue, because RabbitMQ always reads from the front. */
    public async browse(ref: EntityRef, options: BrowsePageOptions): Promise<BrowsePage> {
        try {
            this.checkConnection();
            const start = Number(options.cursor) || 0;
            const warnings = await this.browseWarnings(ref.name);

            const messages = await this.withChannel('channel', async channel => {
                const page: Message[] = [];
                const keys = new RabbitKeyAssigner();
                let read = 0;
                try {
                    for (; read < start + options.limit; read++) {
                        const msg = await channel.get(ref.name, { noAck: false });
                        if (msg === false) {
                            break;
                        }
                        // Every message needs a key, so identical ones are numbered from the start
                        const key = keys.next(msg);
                        if (read >= start) {
                            page.push(this.toMessage(msg, key));
                        }
                    }
                } finally {
                    if (read > 0) {
                        returnHeld(channel);
                    }
                }
                return page;
            });

            this.log(`Retrieved ${messages.length} messages from queue: ${ref.name}`);
            const nextCursor = messages.length === options.limit ? String(start + options.limit) : undefined;
            return { messages, nextCursor, warnings };
        } catch (error) {
            this.log(`Error browsing messages: ${(error as Error).message}`, true);
            throw error;
        }
    }

    /**
     * RabbitMQ 3 counts every returned message of a quorum queue as a delivery, and
     * drops or dead-letters it at the limit. RabbitMQ 4 does not count a returned one.
     */
    private async browseWarnings(queueName: string): Promise<string[]> {
        const version = Number.parseInt(this.connection?.connection?.serverProperties?.version, 10);
        if (version >= 4) {
            return [];
        }
        const queue = await this.management!.queue(queueName).catch(() => undefined);
        const limit = queue?.arguments?.['x-delivery-limit'] ?? queue?.effective_policy_definition?.['delivery-limit'];
        return queue?.type === 'quorum' && limit !== undefined
            ? [`This quorum queue drops or dead-letters a message after ${limit} deliveries, and every browse counts as one.`]
            : [];
    }

    /**
     * Convert an AMQP message to our Message format
     */
    private toMessage(msg: amqplib.GetMessage, key: string): Message {
        const p = msg.properties;
        return {
            id: p.messageId || `no-id-${key.slice(0, 12)}`,
            key,
            correlationId: p.correlationId,
            timestamp: this.toDate(p.timestamp),
            payload: msg.content,
            sizeBytes: msg.content.length,
            deadLetter: readDeathHistory(p.headers),
            properties: {
                contentType: p.contentType,
                contentEncoding: p.contentEncoding,
                headers: p.headers,
                deliveryMode: p.deliveryMode,
                priority: p.priority,
                replyTo: p.replyTo,
                expiration: p.expiration,
                type: p.type,
                userId: p.userId,
                appId: p.appId,
                // Additional RabbitMQ-specific properties
                exchange: msg.fields.exchange,
                routingKey: msg.fields.routingKey,
                redelivered: msg.fields.redelivered,
                messageCount: msg.fields.messageCount
            }
        };
    }

    /**
     * AMQP timestamps are in seconds. Versions before 0.5.19 sent milliseconds,
     * so treat values too large to be seconds as milliseconds.
     */
    private toDate(timestamp: number | undefined): Date | undefined {
        if (!timestamp) {
            return undefined;
        }
        return new Date(timestamp > 1e11 ? timestamp : timestamp * 1000);
    }

    /**
     * Run work on its own channel. A broker error closes a channel, so sharing one
     * would break later operations. Closing it returns unacknowledged messages.
     */
    private async withChannel<T>(kind: 'channel' | 'confirm', work: (channel: any) => Promise<T>): Promise<T> {
        const channel = kind === 'confirm'
            ? await this.connection!.createConfirmChannel()
            : await this.connection!.createChannel();

        let channelError: Error | undefined;
        channel.on('error', (err: Error) => { channelError = err; });

        let result: T;
        try {
            result = await work(channel);
        } catch (error) {
            await channel.close().catch(() => undefined); // already closed by the broker
            throw channelError || error;
        }
        // The broker handles acks before it confirms the close, so a clean close
        // means they were applied
        await channel.close();
        return result;
    }

    /**
     * Holds messages by not acknowledging them. Nothing is copied: if the connection
     * drops, the broker puts back every message that was not removed.
     */
    public async openSettlement(ref: EntityRef): Promise<SettlementSession> {
        this.checkConnection();
        const connection = this.connection;
        const channel = await connection.createChannel();
        let open = true;
        channel.on('error', (error: Error) => this.log(`Channel error: ${error.message}`, true));
        channel.on('close', () => { open = false; });

        const keys = new RabbitKeyAssigner();
        let held = 0;
        let barrier: Promise<unknown> | undefined;
        return {
            isConnected: () => open && this.connection === connection,
            missingReason: () => held >= MAX_MESSAGES_HELD ? `not found in the first ${MAX_MESSAGES_HELD} messages` : undefined,
            receive: async max => {
                const batch: HeldMessage[] = [];
                while (batch.length < max && held < MAX_MESSAGES_HELD) {
                    const raw = await channel.get(ref.name, { noAck: false });
                    if (raw === false) {
                        break;
                    }
                    held++;
                    const key = keys.next(raw);
                    batch.push({ key, raw, message: this.toMessage(raw, key) });
                }
                return batch;
            },
            remove: async message => {
                channel.ack(message.raw);
                held--;
                // Acks have no answer. A request sent after them does, and by then they are handled
                barrier ??= new Promise(resolve => setImmediate(resolve)).then(() => {
                    barrier = undefined;
                    return channel.checkQueue(ref.name);
                });
                await barrier;
            },
            close: async () => {
                if (open) {
                    if (held > 0) {
                        returnHeld(channel);
                    }
                    await channel.close();
                }
            }
        };
    }

    /** Sends each message back to the queue it was dead-lettered from. */
    public async openSender(from: EntityRef, source?: EntityRef): Promise<ResendSender> {
        this.checkConnection();
        const connection = this.connection;
        const idle: any[] = [];
        const all: any[] = [];
        return {
            concurrency: 10,
            send: async (held, edits) => {
                const target = resendTarget(held.message, from, source);
                if (!target) {
                    throw new Error('the message does not say which queue it came from');
                }
                const raw = held.raw as amqplib.GetMessage;
                // One message at a time per channel, so a returned one can be told apart
                const channel = idle.pop() ?? await connection.createConfirmChannel().then((created: any) => {
                    created.on('error', () => undefined);
                    all.push(created);
                    return created;
                });
                const { content, options } = this.toResend(raw, edits);
                await publishAndConfirm(channel, '', target, content, { ...options, mandatory: true });
                idle.push(channel);
            },
            close: async () => {
                await Promise.allSettled(all.map(channel => channel.close()));
            }
        };
    }

    private toResend(raw: amqplib.GetMessage, edits?: MessageEdits): { content: Buffer; options: amqplib.Options.Publish } {
        const { headers, userId, clusterId: _clusterId, ...rest } = raw.properties;
        const kept = withoutBrokerHeaders(headers);
        for (const [name, value] of Object.entries(edits?.headers ?? {})) {
            if (value === null) {
                delete kept[name];
            } else {
                kept[name] = value;
            }
        }
        return {
            content: edits?.body !== undefined ? Buffer.from(edits.body, 'utf8') : raw.content,
            options: {
                ...rest,
                // The broker refuses another user's ID
                userId: userId === (this.connectionParams?.username || 'guest') ? userId : undefined,
                headers: kept
            }
        };
    }

    public async previewResend(from: EntityRef, messages: Message[], source?: EntityRef): Promise<ResendPreview> {
        const counts = new Map<string, number>();
        let unknown = 0;
        for (const message of messages) {
            const target = resendTarget(message, from, source);
            if (target) {
                counts.set(target, (counts.get(target) ?? 0) + 1);
            } else {
                unknown++;
            }
        }
        return {
            targets: [...counts].map(([name, count]) => ({ name, count })),
            warnings: unknown > 0 ? [`${unknown} messages do not say which queue they came from and will fail.`] : []
        };
    }

    /**
     * Publish and wait until the broker confirms it has the message
     */
    private async publishConfirmed(exchange: string, routingKey: string, content: Buffer, options: amqplib.Options.Publish): Promise<void> {
        await this.withChannel('confirm', channel => publishAndConfirm(channel, exchange, routingKey, content, options));
    }

    /**
     * Put a message to a queue
     * @param queueName Name of the queue
     * @param payload Message payload
     * @param properties Optional message properties
     */
    public async putMessage(queueName: string, payload: string | Buffer, properties?: MessageProperties): Promise<void> {
        try {
            this.checkConnection();
            this.log(`Putting message to queue: ${queueName}`);

            // Convert string payload to Buffer if needed
            const content = typeof payload === 'string' ? Buffer.from(payload) : payload;

            // Prepare message properties
            const msgProperties: amqplib.Options.Publish = {
                messageId: properties?.messageId || uuidv4(),
                correlationId: properties?.correlationId,
                timestamp: Math.floor((properties?.timestamp ? new Date(properties.timestamp).getTime() : Date.now()) / 1000),
                contentType: properties?.contentType || 'text/plain',
                contentEncoding: properties?.contentEncoding,
                headers: properties?.headers,
                deliveryMode: properties?.deliveryMode || 2, // 2 = persistent
                priority: properties?.priority,
                replyTo: properties?.replyTo,
                expiration: properties?.expiration,
                type: properties?.type,
                userId: properties?.userId,
                appId: properties?.appId
            };

            // Publish the message
            // mandatory: the broker returns the message if the queue does not exist
            await this.publishConfirmed('', queueName, content, { ...msgProperties, mandatory: true });

            this.log(`Successfully put message to queue: ${queueName}`);
        } catch (error) {
            this.log(`Error putting message: ${(error as Error).message}`, true);
            throw error;
        }
    }

    /**
     * Publish a message to a topic (exchange)
     * @param topicString Topic string (exchange name) to publish to
     * @param payload Message payload
     * @param properties Optional message properties
     */
    public async publishMessage(topicString: string, payload: string | Buffer, properties?: MessageProperties): Promise<void> {
        try {
            this.checkConnection();
            this.log(`Publishing message to topic: ${topicString}`);

            // Convert string payload to Buffer if needed
            const content = typeof payload === 'string' ? Buffer.from(payload) : payload;

            // Prepare message properties
            const msgProperties: amqplib.Options.Publish = {
                messageId: properties?.messageId || uuidv4(),
                correlationId: properties?.correlationId,
                timestamp: Math.floor((properties?.timestamp ? new Date(properties.timestamp).getTime() : Date.now()) / 1000),
                contentType: properties?.contentType || 'text/plain',
                contentEncoding: properties?.contentEncoding,
                headers: properties?.headers,
                deliveryMode: properties?.deliveryMode || 2, // 2 = persistent
                priority: properties?.priority,
                replyTo: properties?.replyTo,
                expiration: properties?.expiration,
                type: properties?.type,
                userId: properties?.userId,
                appId: properties?.appId
            };

            // Publish the message to the exchange
            const routingKey = properties?.routingKey || '';
            // mandatory: tells the user when no queue is bound to receive it
            await this.publishConfirmed(topicString, routingKey, content, { ...msgProperties, mandatory: true });

            this.log(`Successfully published message to topic: ${topicString}`);
        } catch (error) {
            this.log(`Error publishing message: ${(error as Error).message}`, true);
            throw error;
        }
    }

    /**
     * Clear all messages from a queue
     * @param queueName Name of the queue to clear
     */
    public async clearQueue(queueName: string): Promise<void> {
        try {
            this.checkConnection();
            this.log(`Clearing queue: ${queueName}`);

            // Purge the queue
            await this.withChannel('channel', channel => channel.purgeQueue(queueName));

            this.log(`Successfully cleared queue: ${queueName}`);
        } catch (error) {
            this.log(`Error clearing queue: ${(error as Error).message}`, true);
            throw error;
        }
    }

    /**
     * Delete a specific message from a queue
     * @param queueName Name of the queue
     * @param messageId Key of the message to delete, or its message_id
     */
    public async deleteMessage(queueName: string, messageId: string): Promise<void> {
        await this.deleteMessages(queueName, [messageId]);
    }

    /** Delete messages by key or message_id. Everything else stays on the queue. */
    public async deleteMessages(queueName: string, messageIds: string[]): Promise<void> {
        try {
            this.checkConnection();
            await deleteByKeys(this, { kind: 'queue', name: queueName }, messageIds);
        } catch (error) {
            this.log(`Error deleting messages: ${(error as Error).message}`, true);
            throw error;
        }
    }

    /**
     * Get properties of a queue
     * @param queueName Name of the queue
     */
    public async getQueueProperties(queueName: string): Promise<QueueProperties> {
        try {
            this.checkConnection();
            this.log(`Getting properties for queue: ${queueName}`);

            // Get queue information from the management API
            const queueInfo = await this.management!.queue(queueName);

            // Convert to QueueProperties
            const properties: QueueProperties = {
                name: queueInfo.name,
                depth: queueInfo.messages,
                maxDepth: queueInfo.max_length || undefined,
                description: `Type: ${queueInfo.durable ? 'Durable' : 'Transient'}`,
                idleSince: queueInfo.idle_since,
                durable: queueInfo.durable,
                autoDelete: queueInfo.auto_delete,
                exclusive: queueInfo.exclusive,
                consumers: queueInfo.consumers,
                memory: queueInfo.memory,
                state: queueInfo.state
            };

            this.log(`Retrieved properties for queue: ${queueName}`);
            return properties;
        } catch (error) {
            this.log(`Error getting queue properties: ${(error as Error).message}`, true);
            throw error;
        }
    }

    /**
     * Get the current depth of a queue
     * @param queueName Name of the queue
     */
    public async getQueueDepth(queueName: string): Promise<number> {
        try {
            this.checkConnection();

            // Get queue information from the management API
            const queueInfo = await this.management!.queue(queueName);
            return queueInfo.messages;
        } catch (error) {
            this.log(`Error getting queue depth: ${(error as Error).message}`, true);
            throw error;
        }
    }

    /**
     * Get properties of a topic (exchange)
     * @param topicName Name of the topic (exchange)
     */
    public async getTopicProperties(topicName: string): Promise<TopicProperties> {
        try {
            this.checkConnection();
            this.log(`Getting properties for topic: ${topicName}`);

            // Get exchange information from the management API
            const exchangeInfo = await this.management!.exchange(topicName);

            // Convert to TopicProperties
            const properties: TopicProperties = {
                name: exchangeInfo.name,
                topicString: exchangeInfo.name,
                description: `Type: ${exchangeInfo.type}`,
                type: exchangeInfo.type,
                status: 'Active',
                durable: exchangeInfo.durable,
                autoDelete: exchangeInfo.auto_delete,
                internal: exchangeInfo.internal,
                arguments: exchangeInfo.arguments
            };

            this.log(`Retrieved properties for topic: ${topicName}`);
            return properties;
        } catch (error) {
            this.log(`Error getting topic properties: ${(error as Error).message}`, true);
            throw error;
        }
    }

    /**
     * Check if connected and throw error if not
     */
    private checkConnection(): void {
        if (!this.isConnected()) {
            throw new Error('Not connected to RabbitMQ');
        }
    }

    /**
     * Log a message to the output channel
     */
    private log(message: string, isError: boolean = false): void {
        const timestamp = new Date().toISOString();
        const logMessage = `[${timestamp}] ${message}`;

        this.outputChannel.appendLine(logMessage);

        if (isError) {
            console.error(logMessage);
        } else {
            console.log(logMessage);
        }
    }
}
