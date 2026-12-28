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
    ChannelInfo,
    ChannelStatus
} from './IMQProvider';
import { RabbitMQConnectionProfile } from '../models/connectionProfile';
import { assertAllDeleted, NOT_FOUND } from '../core/deleteResult';
import { RabbitDeleteSelection, RabbitKeyAssigner } from '../core/rabbitMessageKey';

/** A delete holds the messages it reads, so limit how many it can hold. */
const MAX_MESSAGES_HELD = 10000;

/**
 * RabbitMQ Provider implementation
 */
export class RabbitMQProvider implements IMQProvider {
    private connection: any | null = null;
    private channel: any | null = null;
    private connectionParams: RabbitMQConnectionProfile['connectionParams'] | null = null;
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

            // Get all queues from the server
            const response = await fetch(`http://${this.connectionParams?.host}:${this.getManagementPort()}/api/queues${this.connectionParams?.vhost ? '/' + encodeURIComponent(this.connectionParams.vhost) : ''}`, {
                headers: {
                    'Authorization': 'Basic ' + Buffer.from(`${this.connectionParams?.username || 'guest'}:${this.connectionParams?.password || 'guest'}`).toString('base64')
                }
            });

            if (!response.ok) {
                throw new Error(`Failed to list queues: ${response.statusText}`);
            }

            const queues = await response.json() as any[];

            // Convert to QueueInfo objects
            const queueInfos = queues.map(q => ({
                name: q.name,
                depth: q.messages,
                type: q.durable ? 'Durable' : 'Transient',
                description: `${q.messages} messages, ${q.consumers} consumers`
            }));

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
            const response = await fetch(`http://${this.connectionParams?.host}:${this.getManagementPort()}/api/exchanges${this.connectionParams?.vhost ? '/' + encodeURIComponent(this.connectionParams.vhost) : ''}`, {
                headers: {
                    'Authorization': 'Basic ' + Buffer.from(`${this.connectionParams?.username || 'guest'}:${this.connectionParams?.password || 'guest'}`).toString('base64')
                }
            });

            if (!response.ok) {
                throw new Error(`Failed to list exchanges: ${response.statusText}`);
            }

            const exchanges = await response.json() as any[];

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

    /**
     * Browse messages in a queue. RabbitMQ has no true peek: messages are read
     * without acknowledging them and go back to the queue when the channel closes,
     * which marks them as redelivered.
     * @param queueName Name of the queue to browse
     * @param options Options for browsing (limit, filter, etc.)
     */
    public async browseMessages(queueName: string, options?: BrowseOptions): Promise<Message[]> {
        try {
            this.checkConnection();
            this.log(`Browsing messages in queue: ${queueName}`);

            const limit = options?.limit || 10;
            const startPosition = options?.startPosition || 0;

            const messages = await this.withChannel('channel', async channel => {
                const page: Message[] = [];
                const keys = new RabbitKeyAssigner();

                for (let i = 0; i < startPosition + limit; i++) {
                    const msg = await channel.get(queueName, { noAck: false });
                    if (msg === false) {
                        break;
                    }
                    // Every message needs a key, so identical ones are numbered from the start
                    const key = keys.next(msg);
                    if (i >= startPosition) {
                        page.push(this.toMessage(msg, key));
                    }
                }
                return page;
            });

            this.log(`Retrieved ${messages.length} messages from queue: ${queueName}`);
            return messages;
        } catch (error) {
            this.log(`Error browsing messages: ${(error as Error).message}`, true);
            throw error;
        }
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
     * Publish and wait until the broker confirms it has the message
     */
    private async publishConfirmed(exchange: string, routingKey: string, content: Buffer, options: amqplib.Options.Publish): Promise<void> {
        await this.withChannel('confirm', async channel => {
            let returned: string | undefined;
            channel.on('return', (msg: any) => { returned = msg.fields.replyText; });

            channel.publish(exchange, routingKey, content, options);
            await channel.waitForConfirms();

            if (returned) {
                throw new Error(`RabbitMQ could not deliver the message to "${routingKey}": ${returned}. Check that the queue exists.`);
            }
        });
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
            await this.publishConfirmed(topicString, routingKey, content, msgProperties);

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

    /**
     * Delete messages from a queue. RabbitMQ cannot delete by ID, so this reads
     * messages, acknowledges only the selected ones and returns the rest by closing
     * the channel. Nothing is copied: if the connection drops, the broker puts every
     * unacknowledged message back.
     * @param queueName Name of the queue
     * @param messageIds Keys of the messages to delete, or their message_ids
     */
    public async deleteMessages(queueName: string, messageIds: string[]): Promise<void> {
        try {
            this.checkConnection();
            this.log(`Deleting ${messageIds.length} messages from queue: ${queueName}`);

            const selection = new RabbitDeleteSelection(messageIds);
            const { deleted, limitReached } = await this.withChannel('channel', async channel => {
                let deletedCount = 0;
                let held = 0;

                while (!selection.done && held < MAX_MESSAGES_HELD) {
                    const msg = await channel.get(queueName, { noAck: false });
                    if (msg === false) {
                        break;
                    }
                    if (selection.take(msg)) {
                        channel.ack(msg);
                        deletedCount++;
                    } else {
                        held++;
                    }
                }
                return { deleted: deletedCount, limitReached: held >= MAX_MESSAGES_HELD };
            });

            this.log(`Deleted ${deleted} of ${messageIds.length} messages from queue: ${queueName}`);
            const reason = limitReached ? `not found in the first ${MAX_MESSAGES_HELD} messages` : NOT_FOUND;
            assertAllDeleted(deleted, selection.remaining().map(id => ({ messageId: id, reason })));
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
            const response = await fetch(`http://${this.connectionParams?.host}:${this.getManagementPort()}/api/queues/${encodeURIComponent(this.connectionParams?.vhost || '')}/${encodeURIComponent(queueName)}`, {
                headers: {
                    'Authorization': 'Basic ' + Buffer.from(`${this.connectionParams?.username || 'guest'}:${this.connectionParams?.password || 'guest'}`).toString('base64')
                }
            });

            if (!response.ok) {
                throw new Error(`Failed to get queue properties: ${response.statusText}`);
            }

            const queueInfo = await response.json() as any;

            // Convert to QueueProperties
            const properties: QueueProperties = {
                name: queueInfo.name,
                depth: queueInfo.messages,
                maxDepth: queueInfo.max_length || undefined,
                description: `Type: ${queueInfo.durable ? 'Durable' : 'Transient'}`,
                creationTime: new Date(queueInfo.idle_since),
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
            const response = await fetch(`http://${this.connectionParams?.host}:${this.getManagementPort()}/api/queues/${encodeURIComponent(this.connectionParams?.vhost || '')}/${encodeURIComponent(queueName)}`, {
                headers: {
                    'Authorization': 'Basic ' + Buffer.from(`${this.connectionParams?.username || 'guest'}:${this.connectionParams?.password || 'guest'}`).toString('base64')
                }
            });

            if (!response.ok) {
                throw new Error(`Failed to get queue depth: ${response.statusText}`);
            }

            const queueInfo = await response.json() as any;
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
            const response = await fetch(`http://${this.connectionParams?.host}:${this.getManagementPort()}/api/exchanges/${encodeURIComponent(this.connectionParams?.vhost || '')}/${encodeURIComponent(topicName)}`, {
                headers: {
                    'Authorization': 'Basic ' + Buffer.from(`${this.connectionParams?.username || 'guest'}:${this.connectionParams?.password || 'guest'}`).toString('base64')
                }
            });

            if (!response.ok) {
                throw new Error(`Failed to get topic properties: ${response.statusText}`);
            }

            const exchangeInfo = await response.json() as any;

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
     * Get the Management API port (defaults to 15672)
     */
    private getManagementPort(): number {
        return this.connectionParams?.managementPort || 15672;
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
