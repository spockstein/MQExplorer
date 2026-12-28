import * as vscode from 'vscode';
import * as stompit from 'stompit';
import { v4 as uuidv4 } from 'uuid';
import type {
    BrowseOptions, IMQProvider, Message, MessageProperties, QueueInfo, QueueProperties, TopicInfo, TopicProperties
} from './IMQProvider';
import type { ActiveMQConnectionProfile } from '../models/connectionProfile';

/** How long the broker may be silent before a list counts as complete. */
const LIST_QUIET_MS = 700;
/** How long to wait for the first or next message of a browse. */
const BROWSE_QUIET_MS = 3000;

type Headers = Record<string, string>;

/**
 * ActiveMQ over STOMP. STOMP has no management commands, so queue names come from
 * the broker's advisory messages, and there are no counts and no clear.
 */
export class ActiveMQProvider implements IMQProvider {
    private client: stompit.Client | null = null;
    private connectionParams: ActiveMQConnectionProfile['connectionParams'] | null = null;
    private readonly outputChannel = vscode.window.createOutputChannel('MQExplorer: ActiveMQ Provider');

    /** STOMP has no way to remove a single message, or to purge a queue. */
    public readonly supportsMessageDelete = false;
    public readonly supportsClear = false;

    public async connect(connectionParams: Record<string, any>, _context?: vscode.ExtensionContext): Promise<void> {
        this.log(`Connecting to ActiveMQ at ${connectionParams.host}:${connectionParams.port}`);
        this.connectionParams = connectionParams as ActiveMQConnectionProfile['connectionParams'];
        const client = await this.open();
        client.on('error', error => {
            this.log(`ActiveMQ connection lost: ${error.message}`, true);
            if (this.client === client) {
                this.client = null;
            }
        });
        this.client = client;
        this.log('Successfully connected to ActiveMQ');
    }

    private open(): Promise<stompit.Client> {
        const params = this.connectionParams!;
        const servers: stompit.ConnectOptions[] = [{
            host: params.host,
            port: params.port,
            ssl: params.ssl || false,
            connectHeaders: params.connectHeaders || {},
            connectTimeout: params.connectTimeout || 10000
        }];
        const reconnect = params.reconnectOpts || {
            maxReconnects: 10, initialReconnectDelay: 1000, maxReconnectDelay: 30000, useExponentialBackOff: true, maxReconnectAttempts: 10
        };
        return new Promise((resolve, reject) => {
            new stompit.ConnectFailover(servers, reconnect).connect((error, client) => {
                if (error) {
                    this.log(`Error connecting to ActiveMQ: ${error.message}`, true);
                    reject(error);
                } else {
                    resolve(client);
                }
            });
        });
    }

    public async disconnect(): Promise<void> {
        const client = this.client;
        this.client = null;
        client?.disconnect();
        this.log('Disconnected from ActiveMQ');
    }

    public isConnected(): boolean {
        return this.client !== null;
    }

    public async listQueues(filter?: string): Promise<QueueInfo[]> {
        const names = await this.listNames('Queue', filter);
        return names.map(name => ({ name, type: 'Queue', description: `ActiveMQ Queue: ${name}` }));
    }

    public async listTopics(filter?: string): Promise<TopicInfo[]> {
        const names = await this.listNames('Topic', filter);
        return names.map(name => ({ name, topicString: name, type: 'Topic', description: `ActiveMQ Topic: ${name}`, status: 'Active' }));
    }

    /** The broker answers a new subscription to this topic with every destination it has. */
    private async listNames(kind: 'Queue' | 'Topic', filter = ''): Promise<string[]> {
        this.checkConnection();
        const names = new Set<string>();
        await this.collect({
            destination: `/topic/ActiveMQ.Advisory.${kind}`, ack: 'auto', transformation: 'jms-advisory-json'
        }, LIST_QUIET_MS, (_headers, body) => {
            const info = JSON.parse(body.toString('utf8')).DestinationInfo;
            const name = info?.destination?.string;
            // 1 means the destination was removed
            if (name && info.operationType === 1) {
                names.delete(name);
            } else if (name && !name.startsWith('ActiveMQ.Advisory.')) {
                names.add(name);
            }
            return false;
        });
        this.log(`Found ${names.size} ${kind.toLowerCase()}s`);
        return [...names].filter(name => name.toLowerCase().includes(filter.toLowerCase())).sort();
    }

    /**
     * Looks at messages without taking them. The `browser` header asks for that, and
     * nothing is acknowledged, so a broker that ignores the header keeps them as well.
     */
    public async browseMessages(queueName: string, options?: BrowseOptions): Promise<Message[]> {
        this.checkConnection();
        const start = options?.startPosition || 0;
        const wanted = start + (options?.limit || 10);
        const messages: Message[] = [];
        await this.collect({
            destination: `/queue/${queueName}`, ack: 'client-individual', browser: 'true', 'activemq.prefetchSize': String(wanted),
        }, BROWSE_QUIET_MS, (headers, body) => {
            if (headers.browser === 'end') {
                return true;
            }
            messages.push(toMessage(headers, body));
            return messages.length >= wanted;
        });
        const page = messages.slice(start);
        this.log(`Browsed ${page.length} messages from queue: ${queueName}`);
        return page;
    }

    /** Subscribes on a connection of its own, so closing it ends the subscription for sure. */
    private async collect(headers: Headers, quietMs: number, onMessage: (headers: Headers, body: Buffer) => boolean): Promise<void> {
        const client = await this.open();
        try {
            await new Promise<void>((resolve, reject) => {
                let timer = setTimeout(resolve, Math.max(quietMs, 2000));
                const fail = (error: Error) => { clearTimeout(timer); reject(error); };
                client.on('error', fail);
                let done = false;
                client.subscribe(headers as any, (error, message) => {
                    if (error) {
                        fail(error);
                        return;
                    }
                    const chunks: Buffer[] = [];
                    message.on('data', (chunk: Buffer) => chunks.push(chunk));
                    message.on('error', fail);
                    message.on('end', () => {
                        if (done) {
                            return;
                        }
                        clearTimeout(timer);
                        try {
                            done = onMessage(message.headers as Headers, Buffer.concat(chunks));
                        } catch (failure) {
                            fail(failure as Error);
                            return;
                        }
                        if (done) {
                            resolve();
                        } else {
                            timer = setTimeout(resolve, quietMs);
                        }
                    });
                });
            });
        } finally {
            client.removeAllListeners('error');
            client.on('error', () => undefined);
            client.destroy();
        }
    }

    public putMessage(queueName: string, payload: string | Buffer, properties?: MessageProperties): Promise<void> {
        return this.send(`/queue/${queueName}`, payload, properties);
    }

    public publishMessage(topicString: string, payload: string | Buffer, properties?: MessageProperties): Promise<void> {
        return this.send(`/topic/${topicString}`, payload, properties);
    }

    /** Resolves once the broker has confirmed the message. */
    private async send(destination: string, payload: string | Buffer, properties: MessageProperties = {}): Promise<void> {
        this.checkConnection();
        const client = this.client!;
        const body = Buffer.from(payload as string);
        const headers: Headers = { 'content-type': properties.contentType || 'text/plain' };
        const optional: Array<[string, unknown]> = [
            ['correlation-id', properties.correlationId], ['reply-to', properties.replyTo], ['type', properties.type],
            ['expires', properties.expiration], ['priority', properties.priority],
            ['persistent', properties.deliveryMode === undefined ? undefined : properties.deliveryMode === 2]
        ];
        for (const [name, value] of [...optional, ...Object.entries(properties.headers ?? {})]) {
            if (value !== undefined && value !== '') {
                headers[name] = String(value);
            }
        }
        headers.destination = destination;
        // With a length the broker stores bytes, without one it stores text
        if (!body.equals(Buffer.from(body.toString('utf8')))) {
            headers['content-length'] = String(body.length);
        }
        await new Promise<void>((resolve, reject) => {
            const lost = (error?: Error) => reject(error ?? new Error('The connection to ActiveMQ was lost while sending'));
            client.once('error', lost);
            client.send(headers, { onReceipt: () => { client.removeListener('error', lost); resolve(); } } as any).end(body);
        });
        this.log(`Sent a message to ${destination}`);
    }

    public async clearQueue(_queueName: string): Promise<void> {
        throw new Error('MQ Explorer cannot clear ActiveMQ queues. Use Purge in the ActiveMQ web console.');
    }

    public async deleteMessage(_queueName: string, _messageId: string): Promise<void> {
        throw new Error('MQ Explorer cannot delete individual messages from ActiveMQ');
    }

    public async deleteMessages(_queueName: string, _messageIds: string[]): Promise<void> {
        throw new Error('MQ Explorer cannot delete individual messages from ActiveMQ');
    }

    public async getQueueProperties(queueName: string): Promise<QueueProperties> {
        this.checkConnection();
        return { name: queueName, description: 'ActiveMQ does not give message counts over STOMP. See the ActiveMQ web console.' };
    }

    public async getQueueDepth(_queueName: string): Promise<number> {
        throw new Error('ActiveMQ does not give message counts over STOMP');
    }

    public async getTopicProperties(topicName: string): Promise<TopicProperties> {
        this.checkConnection();
        return { name: topicName, topicString: topicName, type: 'Topic', status: 'Active', description: `ActiveMQ Topic: ${topicName}` };
    }

    private checkConnection(): void {
        if (!this.isConnected()) {
            throw new Error('Not connected to ActiveMQ');
        }
    }

    private log(message: string, isError = false): void {
        const line = `[${new Date().toISOString()}] ${message}`;
        this.outputChannel.appendLine(line);
        (isError ? console.error : console.log)(line);
    }
}

function toMessage(headers: Headers, body: Buffer): Message {
    return {
        id: headers['message-id'] || uuidv4(),
        correlationId: headers['correlation-id'],
        timestamp: headers.timestamp ? new Date(Number(headers.timestamp)) : undefined,
        payload: body,
        properties: {
            contentType: headers['content-type'],
            replyTo: headers['reply-to'],
            type: headers.type,
            expiration: headers.expires && headers.expires !== '0' ? headers.expires : undefined,
            priority: headers.priority ? Number(headers.priority) : undefined,
            deliveryMode: headers.persistent === 'true' ? 2 : 1,
            headers: { ...headers }
        }
    };
}
