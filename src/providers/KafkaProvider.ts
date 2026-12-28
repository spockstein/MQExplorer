import * as vscode from 'vscode';
import { Kafka, Producer, Admin, KafkaMessage } from 'kafkajs';
import { v4 as uuidv4 } from 'uuid';
import {
    IMQProvider,
    QueueInfo,
    TopicInfo,
    BrowseOptions,
    Message,
    MessageProperties,
    QueueProperties,
    TopicProperties
} from './IMQProvider';
import { KafkaConnectionProfile } from '../models/connectionProfile';

/** Joining a new consumer group takes the broker some seconds. */
const BROWSE_START_MS = 15000;
const BROWSE_QUIET_MS = 2000;

/**
 * Kafka Provider implementation
 * Note: Kafka has a different model than traditional message queues.
 * - Topics in Kafka are similar to queues in other MQ systems
 * - Consumer groups allow multiple consumers to read from a topic
 * - Messages are retained for a configurable period
 * - Messages are not deleted when consumed
 */
export class KafkaProvider implements IMQProvider {
    private kafka: Kafka | null = null;
    private admin: Admin | null = null;
    private producer: Producer | null = null;
    private connectionParams: KafkaConnectionProfile['connectionParams'] | null = null;
    private outputChannel: vscode.OutputChannel;
    private context: vscode.ExtensionContext | undefined;
    private consumerGroup: string = 'mqexplorer-consumer';
    private connected: boolean = false;

    constructor() {
        this.outputChannel = vscode.window.createOutputChannel('MQExplorer: Kafka Provider');
    }

    /**
     * Connect to Kafka
     * @param connectionParams Connection parameters
     * @param context VS Code extension context
     */
    public async connect(connectionParams: Record<string, any>, context?: vscode.ExtensionContext): Promise<void> {
        try {
            this.log(`Connecting to Kafka brokers: ${(connectionParams.brokers as string[]).join(', ')}`);
            this.context = context;
            this.connectionParams = connectionParams as KafkaConnectionProfile['connectionParams'];

            // Create Kafka client
            const kafkaConfig: any = {
                clientId: this.connectionParams.clientId || 'mqexplorer',
                brokers: this.connectionParams.brokers,
                connectionTimeout: this.connectionParams.connectionTimeout || 30000,
                authenticationTimeout: this.connectionParams.authenticationTimeout || 10000,
            };

            // Add SSL if enabled
            if (this.connectionParams.ssl) {
                kafkaConfig.ssl = true;
            }

            // Add SASL if provided
            if (this.connectionParams.sasl) {
                kafkaConfig.sasl = {
                    mechanism: this.connectionParams.sasl.mechanism,
                    username: this.connectionParams.sasl.username,
                    password: this.connectionParams.sasl.password
                };
            }

            // Create Kafka instance
            this.kafka = new Kafka(kafkaConfig);

            // Create admin client
            this.admin = this.kafka.admin();
            await this.admin.connect();

            // Create producer
            this.producer = this.kafka.producer();
            await this.producer.connect();

            this.connected = true;
            this.log('Successfully connected to Kafka');
        } catch (error) {
            this.log(`Error connecting to Kafka: ${(error as Error).message}`, true);
            await this.disconnect();
            throw error;
        }
    }

    /**
     * Disconnect from Kafka
     */
    public async disconnect(): Promise<void> {
        try {
            this.log('Disconnecting from Kafka');

            if (this.producer) {
                await this.producer.disconnect();
                this.producer = null;
            }

            if (this.admin) {
                await this.admin.disconnect();
                this.admin = null;
            }

            this.kafka = null;
            this.connected = false;
            this.log('Successfully disconnected from Kafka');
        } catch (error) {
            this.log(`Error disconnecting from Kafka: ${(error as Error).message}`, true);
            throw error;
        }
    }

    /**
     * Check if connected to Kafka
     */
    public isConnected(): boolean {
        return this.connected;
    }

    /**
     * List queues (topics) in Kafka
     * @param filter Optional filter to limit returned queues
     */
    public async listQueues(filter?: string): Promise<QueueInfo[]> {
        try {
            this.checkConnection();
            this.log('Listing topics (queues)');

            // Get all topics from Kafka
            const topics = await this.admin!.listTopics();

            // Convert to QueueInfo objects
            const queueInfos = await Promise.all(topics.map(async (topicName) => {
                // Get topic metadata
                const metadata = await this.admin!.fetchTopicMetadata({ topics: [topicName] });
                const topicMetadata = metadata.topics[0];

                // Get topic offsets
                const partitionOffsets = await this.admin!.fetchTopicOffsets(topicName);

                // Calculate total messages (approximate)
                let totalMessages = 0;
                for (const partition of partitionOffsets) {
                    totalMessages += parseInt(partition.high) - parseInt(partition.low);
                }

                return {
                    name: topicName,
                    depth: totalMessages,
                    type: 'Topic',
                    description: `Partitions: ${topicMetadata.partitions.length}`
                };
            }));

            // Apply filter if provided
            const filteredQueues = filter
                ? queueInfos.filter(q => q.name.toLowerCase().includes(filter.toLowerCase()))
                : queueInfos;

            this.log(`Found ${filteredQueues.length} topics (queues)`);
            return filteredQueues;
        } catch (error) {
            this.log(`Error listing topics: ${(error as Error).message}`, true);
            throw error;
        }
    }

    /**
     * List topics in Kafka (same as listQueues for Kafka)
     * @param filter Optional filter to limit returned topics
     */
    public async listTopics(filter?: string): Promise<TopicInfo[]> {
        try {
            this.checkConnection();
            this.log('Listing topics');

            // Get all topics from Kafka
            const topics = await this.admin!.listTopics();

            // Convert to TopicInfo objects
            const topicInfos = await Promise.all(topics.map(async (topicName) => {
                // Get topic metadata
                const metadata = await this.admin!.fetchTopicMetadata({ topics: [topicName] });
                const topicMetadata = metadata.topics[0];

                return {
                    name: topicName,
                    topicString: topicName,
                    type: 'Kafka Topic',
                    description: `Partitions: ${topicMetadata.partitions.length}`,
                    status: 'Active'
                };
            }));

            // Apply filter if provided
            const filteredTopics = filter
                ? topicInfos.filter(t => t.name.toLowerCase().includes(filter.toLowerCase()))
                : topicInfos;

            this.log(`Found ${filteredTopics.length} topics`);
            return filteredTopics;
        } catch (error) {
            this.log(`Error listing topics: ${(error as Error).message}`, true);
            throw error;
        }
    }

    /**
     * Reads with a consumer group of its own that commits nothing, so no other
     * consumer is affected. The order is by time over all partitions, which keeps
     * pages the same from one call to the next.
     */
    public async browseMessages(topicName: string, options?: BrowseOptions): Promise<Message[]> {
        this.checkConnection();
        const start = options?.startPosition || 0;
        const wanted = start + (options?.limit || 10);
        const found: Array<{ time: number; partition: number; offset: bigint; message: Message }> = [];
        // Partitions that still have messages to read: the last offset, and how many were read
        const open = new Map<number, { last: bigint; read: number }>();
        for (const p of await this.admin!.fetchTopicOffsets(topicName)) {
            if (BigInt(p.high) > BigInt(p.low)) {
                open.set(p.partition, { last: BigInt(p.high) - 1n, read: 0 });
            }
        }
        if (open.size === 0) {
            return [];
        }

        const groupId = `${this.consumerGroup}-${uuidv4()}`;
        const consumer = this.kafka!.consumer({ groupId, allowAutoTopicCreation: false, maxWaitTimeInMs: 250 });
        try {
            await consumer.connect();
            await consumer.subscribe({ topic: topicName, fromBeginning: true });
            await new Promise<void>((resolve, reject) => {
                let timer = setTimeout(resolve, BROWSE_START_MS);
                consumer.on(consumer.events.CRASH, ({ payload }) => { clearTimeout(timer); reject(payload.error); });
                consumer.run({
                    autoCommit: false,
                    eachBatch: async ({ batch }) => {
                        const state = open.get(batch.partition);
                        if (!state) {
                            return;
                        }
                        for (const message of batch.messages.slice(0, wanted - state.read)) {
                            state.read++;
                            found.push({
                                time: Number(message.timestamp), partition: batch.partition, offset: BigInt(message.offset),
                                message: toMessage(message, batch.partition)
                            });
                        }
                        if (state.read >= wanted || BigInt(batch.lastOffset()) >= state.last) {
                            open.delete(batch.partition);
                            consumer.pause([{ topic: topicName, partitions: [batch.partition] }]);
                        }
                        clearTimeout(timer);
                        // The last offsets can be markers that are never delivered, so silence ends it too
                        timer = setTimeout(resolve, open.size === 0 ? 0 : BROWSE_QUIET_MS);
                    }
                }).catch(reject);
            });
        } finally {
            // Not from inside the handler, because the consumer waits for that to end
            await consumer.disconnect().catch(() => undefined);
            await this.admin?.deleteGroups([groupId]).catch(() => undefined);
        }
        found.sort((a, b) => a.time - b.time || a.partition - b.partition || (a.offset < b.offset ? -1 : 1));
        const page = found.slice(start, wanted).map(f => f.message);
        this.log(`Browsed ${page.length} messages from topic: ${topicName}`);
        return page;
    }

    /**
     * Put a message to a topic
     * @param topicName Name of the topic
     * @param payload Message payload
     * @param properties Optional message properties
     */
    public async putMessage(topicName: string, payload: string | Buffer, properties?: MessageProperties): Promise<void> {
        try {
            this.checkConnection();
            this.log(`Putting message to topic: ${topicName}`);

            // Convert string payload to Buffer if needed
            const value = typeof payload === 'string' ? Buffer.from(payload) : payload;

            // Prepare message properties
            const key = properties?.key ? Buffer.from(properties.key) : null;
            const headers: Record<string, Buffer> = {};

            // Convert headers to Buffer values
            if (properties?.headers) {
                for (const [headerKey, headerValue] of Object.entries(properties.headers)) {
                    headers[headerKey] = typeof headerValue === 'string'
                        ? Buffer.from(headerValue)
                        : Buffer.from(String(headerValue));
                }
            }

            // Add correlation ID if provided
            if (properties?.correlationId) {
                headers.correlationId = Buffer.from(properties.correlationId);
            }

            // Send the message
            await this.producer!.send({
                topic: topicName,
                messages: [
                    {
                        key,
                        value,
                        headers
                    }
                ]
            });

            this.log(`Successfully put message to topic: ${topicName}`);
        } catch (error) {
            this.log(`Error putting message: ${(error as Error).message}`, true);
            throw error;
        }
    }

    /**
     * Publish a message to a topic (same as putMessage for Kafka)
     * @param topicString Topic string to publish to
     * @param payload Message payload
     * @param properties Optional message properties
     */
    public async publishMessage(topicString: string, payload: string | Buffer, properties?: MessageProperties): Promise<void> {
        return this.putMessage(topicString, payload, properties);
    }

    /** Kafka removes messages by its retention rules, not on request. */
    public readonly supportsClear = false;

    public async clearQueue(_topicName: string): Promise<void> {
        throw new Error('MQ Explorer cannot clear Kafka topics. Kafka removes messages by the retention settings of the topic.');
    }

    /** Kafka has no way to remove a single message. */
    public readonly supportsMessageDelete = false;

    public async deleteMessage(topicName: string, messageId: string): Promise<void> {
        throw new Error('MQ Explorer cannot delete individual messages from Kafka');
    }

    public async deleteMessages(topicName: string, messageIds: string[]): Promise<void> {
        throw new Error('MQ Explorer cannot delete individual messages from Kafka');
    }

    /**
     * Get properties of a topic
     * @param topicName Name of the topic
     */
    public async getQueueProperties(topicName: string): Promise<QueueProperties> {
        try {
            this.checkConnection();
            this.log(`Getting properties for topic: ${topicName}`);

            // Get topic metadata
            const metadata = await this.admin!.fetchTopicMetadata({ topics: [topicName] });
            const topicMetadata = metadata.topics[0];

            // Get topic offsets
            const partitionOffsets = await this.admin!.fetchTopicOffsets(topicName);

            // Calculate total messages (approximate)
            let totalMessages = 0;
            for (const partition of partitionOffsets) {
                totalMessages += parseInt(partition.high) - parseInt(partition.low);
            }

            // Convert to QueueProperties
            const properties: QueueProperties = {
                name: topicName,
                depth: totalMessages,
                description: `Kafka Topic with ${topicMetadata.partitions.length} partitions`,
                partitionCount: topicMetadata.partitions.length,
                partitions: topicMetadata.partitions.map(p => ({
                    id: p.partitionId,
                    leader: p.leader,
                    replicas: p.replicas,
                    isr: p.isr
                })),
                offsets: partitionOffsets.map(p => ({
                    partition: p.partition,
                    low: p.low,
                    high: p.high
                }))
            };

            this.log(`Retrieved properties for topic: ${topicName}`);
            return properties;
        } catch (error) {
            this.log(`Error getting topic properties: ${(error as Error).message}`, true);
            throw error;
        }
    }

    /**
     * Get the current depth of a topic
     * @param topicName Name of the topic
     */
    public async getQueueDepth(topicName: string): Promise<number> {
        try {
            this.checkConnection();

            // Get topic offsets
            const partitionOffsets = await this.admin!.fetchTopicOffsets(topicName);

            // Calculate total messages (approximate)
            let totalMessages = 0;
            for (const partition of partitionOffsets) {
                totalMessages += parseInt(partition.high) - parseInt(partition.low);
            }

            return totalMessages;
        } catch (error) {
            this.log(`Error getting topic depth: ${(error as Error).message}`, true);
            throw error;
        }
    }

    /**
     * Get properties of a topic
     * @param topicName Name of the topic
     */
    public async getTopicProperties(topicName: string): Promise<TopicProperties> {
        try {
            this.checkConnection();
            this.log(`Getting properties for topic: ${topicName}`);

            // Get topic metadata
            const metadata = await this.admin!.fetchTopicMetadata({ topics: [topicName] });
            const topicMetadata = metadata.topics[0];

            // Get topic offsets
            const partitionOffsets = await this.admin!.fetchTopicOffsets(topicName);

            // Calculate total messages (approximate)
            let totalMessages = 0;
            for (const partition of partitionOffsets) {
                totalMessages += parseInt(partition.high) - parseInt(partition.low);
            }

            // Convert to TopicProperties
            const properties: TopicProperties = {
                name: topicName,
                topicString: topicName,
                description: `Kafka Topic with ${topicMetadata.partitions.length} partitions`,
                type: 'Kafka Topic',
                status: 'Active',
                partitionCount: topicMetadata.partitions.length,
                messageCount: totalMessages,
                partitions: topicMetadata.partitions.map(p => ({
                    id: p.partitionId,
                    leader: p.leader,
                    replicas: p.replicas,
                    isr: p.isr
                })),
                offsets: partitionOffsets.map(p => ({
                    partition: p.partition,
                    low: p.low,
                    high: p.high
                }))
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
            throw new Error('Not connected to Kafka');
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

function toMessage(message: KafkaMessage, partition: number): Message {
    const headers = Object.fromEntries(Object.entries(message.headers ?? {}).map(([name, value]) => [name, String(value)]));
    return {
        id: `${partition}:${message.offset}`,
        correlationId: headers.correlationId,
        timestamp: message.timestamp ? new Date(Number(message.timestamp)) : undefined,
        payload: message.value ?? Buffer.alloc(0),
        properties: { headers, partition, offset: message.offset, key: message.key?.toString(), timestamp: message.timestamp }
    };
}
