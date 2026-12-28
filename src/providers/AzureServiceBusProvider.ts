import * as vscode from 'vscode';
import { ServiceBusClient, ServiceBusAdministrationClient, ServiceBusReceiver, ServiceBusSender, ServiceBusMessage, ServiceBusReceivedMessage, RetryOptions } from '@azure/service-bus';
import { ClientSecretCredential, TokenCredential } from '@azure/identity';
import { v4 as uuidv4 } from 'uuid';
import Long from 'long';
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
    EntityCounts,
    EntityRef,
    HeldMessage,
    MessageEdits,
    ProviderCapabilities,
    ResendPreview,
    ResendSender,
    SettlementOptions,
    SettlementSession,
    SubscriptionInfo,
    SubscriptionRule
} from './IMQProvider';
import { AzureServiceBusConnectionProfile } from '../models/connectionProfile';
import { NOT_FOUND } from '../core/deleteResult';
import { deleteByKeys } from '../core/bulkRunner';
import { VsCodeAzureCredential } from './vscodeAzureCredential';

/** Most messages a delete will read to reach the selected ones. */
const MAX_DELETE_SCAN = 1000;
/** Kept on a copy that had to get a new message ID. */
const ORIGINAL_ID = 'mqexplorer-original-message-id';
const EMULATOR_ADMIN_PORT = 5300;
/** The SDK cannot send a longer time to live, and Service Bus uses a huge one for "never". */
const MAX_TTL_MS = 0xffffffff;
const RENEW_EVERY_MS = 10000;
/** Longest wait for giving messages back. After a pause the broker may never answer, and locks end by themselves. */
const RELEASE_MS = 30000;

const LISTING = 'listing queues and reading counts needs the role "Azure Service Bus Data Owner", or a key with Manage. ' +
    'Without it, enter the queue names in the connection profile';

/** The emulator serves the admin API over plain HTTP on its own port. */
const EMULATOR_ADMIN_POLICY = {
    name: 'mqexplorerEmulator',
    sendRequest: (request: any, next: (request: any) => Promise<any>) => {
        const url = new URL(request.url);
        url.protocol = 'http:';
        url.port = String(EMULATOR_ADMIN_PORT);
        request.url = url.toString();
        request.allowInsecureConnection = true;
        return next(request);
    }
};

/**
 * The client looks for a session receiver when a message has a session ID, and so
 * cannot settle dead letters of session queues. This view of it has none.
 */
function settleable(message: ServiceBusReceivedMessage): ServiceBusReceivedMessage {
    return Object.create(message, { sessionId: { value: undefined } });
}

function isDenied(error: unknown): boolean {
    const { statusCode, code } = error as { statusCode?: number; code?: string };
    return statusCode === 401 || statusCode === 403 || code === 'UnauthorizedAccess' || code === 'UnauthorizedRequestError';
}

/** Says which right is missing. Other errors are not changed. */
function explain(error: unknown, needs: string): unknown {
    return isDenied(error) ? Object.assign(new Error(`Not allowed: ${needs}.`), { code: 'UnauthorizedAccess' }) : error;
}

function toCounts(p: { activeMessageCount: number; deadLetterMessageCount: number; scheduledMessageCount?: number }): EntityCounts {
    return { active: p.activeMessageCount, deadLetter: p.deadLetterMessageCount, scheduled: p.scheduledMessageCount };
}

function pathOf(ref: EntityRef): string {
    return (ref.topicName ? `${ref.topicName}/${ref.name}` : ref.name) + (ref.subQueue ? '/$dlq' : '');
}

/** Where a message is resent to: a queue or a topic. */
function targetOf(from: EntityRef, message?: Message): string | undefined {
    if (from.subQueue) {
        return from.topicName ?? from.name;
    }
    // A normal queue that dead letters are forwarded to. The source can be topic/Subscriptions/name
    const source = message?.properties.deadLetterSource as string | undefined;
    return source?.split(/\/subscriptions\//i)[0];
}

/** Runs work on every item, a few at a time. Returns how many failed. */
async function inChunks<T>(items: T[], work: (item: T) => Promise<unknown>): Promise<number> {
    let failed = 0;
    for (let i = 0; i < items.length; i += 100) {
        const results = await Promise.allSettled(items.slice(i, i + 100).map(work));
        failed += results.filter(result => result.status === 'rejected').length;
    }
    return failed;
}

function toResend(raw: ServiceBusReceivedMessage, newId: boolean, edits?: MessageEdits): ServiceBusMessage {
    const { DeadLetterReason: _reason, DeadLetterErrorDescription: _description, ...properties } =
        { ...raw.applicationProperties } as NonNullable<ServiceBusMessage['applicationProperties']>;
    for (const [name, value] of Object.entries(edits?.headers ?? {})) {
        if (value === null) {
            delete properties[name];
        } else {
            properties[name] = value;
        }
    }
    if (newId && raw.messageId !== undefined && properties[ORIGINAL_ID] === undefined) {
        properties[ORIGINAL_ID] = String(raw.messageId);
    }
    const message: ServiceBusMessage & { _rawAmqpMessage?: unknown } = {
        body: raw.body,
        messageId: newId ? uuidv4() : raw.messageId,
        contentType: raw.contentType,
        correlationId: raw.correlationId,
        partitionKey: raw.partitionKey,
        replyTo: raw.replyTo,
        replyToSessionId: raw.replyToSessionId,
        sessionId: raw.sessionId,
        subject: raw.subject,
        to: raw.to,
        timeToLive: raw.timeToLive && raw.timeToLive < MAX_TTL_MS ? raw.timeToLive : undefined,
        applicationProperties: properties
    };
    if (edits?.body !== undefined) {
        message.body = Buffer.from(edits.body, 'utf8');
    } else {
        // Tells the SDK which AMQP section the body belongs in
        message._rawAmqpMessage = { bodyType: raw._rawAmqpMessage.bodyType };
    }
    return message;
}

function toMessage(raw: ServiceBusReceivedMessage, ref: EntityRef): Message {
    const { body } = raw;
    const payload = typeof body === 'string' || Buffer.isBuffer(body) ? body
        : body === undefined || body === null ? '' : JSON.stringify(body);
    const sizeBytes = Buffer.byteLength(payload);
    const isDeadLetter = ref.subQueue === 'deadLetter' || !!raw.deadLetterSource;
    return {
        id: String(raw.messageId ?? `no-id-${raw.sequenceNumber}`),
        key: `seq:${raw.sequenceNumber}`,
        correlationId: raw.correlationId !== undefined ? String(raw.correlationId) : undefined,
        timestamp: raw.enqueuedTimeUtc,
        payload,
        sizeBytes,
        deadLetter: isDeadLetter ? {
            reason: raw.deadLetterReason,
            description: raw.deadLetterErrorDescription,
            deliveryCount: raw.deliveryCount
        } : undefined,
        properties: {
            contentType: raw.contentType,
            subject: raw.subject,
            to: raw.to,
            replyTo: raw.replyTo,
            replyToSessionId: raw.replyToSessionId,
            sessionId: raw.sessionId,
            partitionKey: raw.partitionKey,
            timeToLive: raw.timeToLive ? `${raw.timeToLive} ms` : undefined,
            enqueuedTime: raw.enqueuedTimeUtc,
            expiresAt: raw.expiresAtUtc,
            scheduledEnqueueTime: raw.scheduledEnqueueTimeUtc,
            deliveryCount: raw.deliveryCount,
            sequenceNumber: raw.sequenceNumber?.toString(),
            enqueuedSequenceNumber: raw.enqueuedSequenceNumber?.toString(),
            state: raw.state,
            deadLetterSource: raw.deadLetterSource,
            deadLetterReason: raw.deadLetterReason,
            deadLetterErrorDescription: raw.deadLetterErrorDescription,
            messageSize: `${sizeBytes} bytes`,
            ...(ref.topicName ? { topicName: ref.topicName, subscriptionName: ref.name } : {}),
            applicationProperties: raw.applicationProperties
        }
    };
}

/**
 * Azure Service Bus Provider implementation
 */
export class AzureServiceBusProvider implements IMQProvider {
    private serviceBusClient: ServiceBusClient | null = null;
    private adminClient: ServiceBusAdministrationClient | null = null;
    private connectionParams: AzureServiceBusConnectionProfile['connectionParams'] | null = null;
    private outputChannel: vscode.OutputChannel;
    private context: vscode.ExtensionContext | undefined;
    private connected: boolean = false;
    private senders: Map<string, ServiceBusSender> = new Map();

    constructor() {
        this.outputChannel = vscode.window.createOutputChannel('MQExplorer: Azure Service Bus Provider');
    }

    /**
     * Connect to Azure Service Bus
     * @param connectionParams Connection parameters
     * @param context VS Code extension context
     */
    public async connect(connectionParams: Record<string, any>, context?: vscode.ExtensionContext): Promise<void> {
        try {
            this.log(`Connecting to Azure Service Bus...`);
            this.context = context;
            this.connectionParams = connectionParams as AzureServiceBusConnectionProfile['connectionParams'];

            // Create retry options if provided
            let retryOptions: RetryOptions | undefined;
            if (this.connectionParams.retryOptions) {
                retryOptions = {
                    maxRetries: this.connectionParams.retryOptions.maxRetries || 3,
                    maxRetryDelayInMs: this.connectionParams.retryOptions.maxRetryDelayInMs || 30000,
                    retryDelayInMs: this.connectionParams.retryOptions.retryDelayInMs || 1000
                };
            }

            const params = this.connectionParams;
            const method = params.authMethod ?? (params.useAadAuth ? 'clientSecret' : 'connectionString');
            if (method === 'connectionString') {
                if (!params.connectionString) {
                    throw new Error('Enter a connection string.');
                }
                this.serviceBusClient = new ServiceBusClient(params.connectionString, { retryOptions });
                this.adminClient = new ServiceBusAdministrationClient(params.connectionString);
                if (/UseDevelopmentEmulator=true/i.test(params.connectionString)) {
                    // The client drops the additionalPolicies option
                    this.adminClient.pipeline.addPolicy(EMULATOR_ADMIN_POLICY);
                }
            } else {
                if (!params.fullyQualifiedNamespace) {
                    throw new Error('Enter the namespace, such as my-namespace.servicebus.windows.net.');
                }
                const credential = await this.createCredential(method);
                this.serviceBusClient = new ServiceBusClient(params.fullyQualifiedNamespace, credential, { retryOptions });
                this.adminClient = new ServiceBusAdministrationClient(params.fullyQualifiedNamespace, credential);
            }

            this.connected = true;
            this.log('Successfully connected to Azure Service Bus');
        } catch (error) {
            this.log(`Error connecting to Azure Service Bus: ${(error as Error).message}`, true);
            await this.disconnect();
            throw error;
        }
    }

    private async createCredential(method: 'clientSecret' | 'vscode'): Promise<TokenCredential> {
        const { tenantId, clientId, clientSecret } = this.connectionParams!.credential ?? {};
        if (method === 'vscode') {
            const credential = new VsCodeAzureCredential(this.connectionParams!.tenantId);
            await credential.signIn();
            return credential;
        }
        if (!tenantId || !clientId || !clientSecret) {
            throw new Error('Enter the tenant ID, client ID and client secret.');
        }
        return new ClientSecretCredential(tenantId, clientId, clientSecret);
    }

    /**
     * Disconnect from Azure Service Bus
     */
    public async disconnect(): Promise<void> {
        try {
            this.log('Disconnecting from Azure Service Bus');

            // Close all senders
            for (const [queueName, sender] of this.senders.entries()) {
                try {
                    await sender.close();
                    this.log(`Closed sender for ${queueName}`);
                } catch (error) {
                    this.log(`Error closing sender for ${queueName}: ${(error as Error).message}`, true);
                }
            }
            this.senders.clear();

            // Close the Service Bus client
            if (this.serviceBusClient) {
                await this.serviceBusClient.close();
                this.serviceBusClient = null;
            }

            this.adminClient = null;
            this.connected = false;
            this.log('Successfully disconnected from Azure Service Bus');
        } catch (error) {
            this.log(`Error disconnecting from Azure Service Bus: ${(error as Error).message}`, true);
            throw error;
        }
    }

    /**
     * Check if connected to Azure Service Bus
     */
    public isConnected(): boolean {
        return this.connected && this.serviceBusClient !== null;
    }

    /**
     * List queues in Azure Service Bus
     * @param filter Optional filter to limit returned queues
     */
    public async listQueues(filter?: string): Promise<QueueInfo[]> {
        try {
            this.checkConnection();
            this.log('Listing queues');

            const queues: QueueInfo[] = [];
            const addName = (name: string) => queues.push({
                name, type: 'Queue', deadLetters: [{ ref: { kind: 'queue', name, subQueue: 'deadLetter' }, sharedBy: [name] }]
            });
            try {
                // Paged calls that return the counts too
                for await (const queue of this.adminClient!.listQueuesRuntimeProperties()) {
                    const ref: EntityRef = { kind: 'queue', name: queue.name };
                    queues.push({
                        name: queue.name,
                        depth: queue.activeMessageCount,
                        type: 'Queue',
                        description: `${queue.activeMessageCount} messages`,
                        counts: toCounts(queue),
                        deadLetters: [{ ref: { ...ref, subQueue: 'deadLetter' }, count: queue.deadLetterMessageCount, sharedBy: [queue.name] }]
                    });
                }
            } catch (error) {
                queues.length = 0;
                const known = this.connectionParams?.knownQueues ?? [];
                if ((error as { code?: string }).code === 'PARSE_ERROR') {
                    // The emulator leaves out the counts, which the client cannot parse
                    for await (const queue of this.adminClient!.listQueues()) {
                        addName(queue.name);
                    }
                } else if (isDenied(error) && known.length > 0) {
                    // Listing needs more rights than using a queue, so names can be typed in
                    known.forEach(addName);
                } else {
                    throw explain(error, LISTING);
                }
            }

            // Apply filter if provided
            const filteredQueues = filter
                ? queues.filter(q => q.name.toLowerCase().includes(filter.toLowerCase()))
                : queues;

            this.log(`Found ${filteredQueues.length} queues`);
            return filteredQueues;
        } catch (error) {
            this.log(`Error listing queues: ${(error as Error).message}`, true);
            throw error;
        }
    }

    /**
     * List topics in Azure Service Bus
     * @param filter Optional filter to limit returned topics
     */
    public async listTopics(filter?: string): Promise<TopicInfo[]> {
        try {
            this.checkConnection();
            this.log('Listing topics');

            const topics: TopicInfo[] = [];

            try {
                for await (const topic of this.adminClient!.listTopicsRuntimeProperties()) {
                    topics.push({
                        name: topic.name,
                        topicString: topic.name,
                        type: 'Topic',
                        description: `${topic.subscriptionCount ?? 0} subscriptions`,
                        status: 'Active',
                        subscriptionCount: topic.subscriptionCount ?? 0
                    });
                }
            } catch (error) {
                const known = this.knownSubscriptions();
                if (!isDenied(error) || (known.length === 0 && !this.connectionParams?.knownQueues?.length)) {
                    throw explain(error, LISTING);
                }
                for (const name of new Set(known.map(([topic]) => topic))) {
                    topics.push({ name, topicString: name, type: 'Topic', status: 'Active', subscriptionCount: known.filter(([t]) => t === name).length });
                }
            }

            // Apply filter if provided
            const filteredTopics = filter
                ? topics.filter(t => t.name.toLowerCase().includes(filter.toLowerCase()))
                : topics;

            this.log(`Found ${filteredTopics.length} topics`);
            return filteredTopics;
        } catch (error) {
            this.log(`Error listing topics: ${(error as Error).message}`, true);
            throw error;
        }
    }

    /** Names typed into the profile as topic/subscription. */
    private knownSubscriptions(): Array<[string, string]> {
        return (this.connectionParams?.knownSubscriptions ?? [])
            .map(text => text.split('/').map(part => part.trim()) as [string, string])
            .filter(([topic, subscription]) => topic && subscription);
    }

    public getCapabilities(): ProviderCapabilities {
        return { browse: 'safe', deadLetters: true, resend: true, redrive: false };
    }

    public async getCounts(ref: EntityRef): Promise<EntityCounts> {
        this.checkConnection();
        try {
            return toCounts(ref.topicName
                ? await this.adminClient!.getSubscriptionRuntimeProperties(ref.topicName, ref.name)
                : await this.adminClient!.getQueueRuntimeProperties(ref.name));
        } catch (error) {
            throw explain(error, LISTING);
        }
    }

    public async browseMessages(queueName: string, options?: BrowseOptions): Promise<Message[]> {
        return this.browseFrom({ kind: 'queue', name: queueName }, options);
    }

    private async browseFrom(ref: EntityRef, options?: BrowseOptions): Promise<Message[]> {
        const skip = options?.startPosition || 0;
        const { messages } = await this.browse(ref, { limit: skip + (options?.limit || 10) });
        return messages.slice(skip);
    }

    /** Peeks, which changes nothing. The cursor is the next sequence number. */
    public async browse(ref: EntityRef, options: BrowsePageOptions): Promise<BrowsePage> {
        this.checkConnection();
        const receiver = this.createReceiver(ref);
        try {
            const messages: Message[] = [];
            let from = Long.fromString(options.cursor ?? '0');
            while (messages.length < options.limit) {
                // One peek can return fewer messages than asked for
                const page = await receiver.peekMessages(options.limit - messages.length, { fromSequenceNumber: from });
                if (page.length === 0) {
                    break;
                }
                messages.push(...page.map(message => toMessage(message, ref)));
                from = page[page.length - 1].sequenceNumber!.add(1);
            }
            this.log(`Retrieved ${messages.length} messages from ${pathOf(ref)}`);
            return { messages, nextCursor: messages.length === options.limit ? from.toString() : undefined };
        } catch (error) {
            this.log(`Error browsing messages: ${(error as Error).message}`, true);
            throw explain(error, 'reading needs the role "Azure Service Bus Data Receiver", or a key with Listen');
        } finally {
            await receiver.close();
        }
    }

    /** Bodies and dates are left as they are, so a resend cannot change them. */
    private createReceiver(ref: EntityRef): ServiceBusReceiver {
        const options = { receiveMode: 'peekLock' as const, subQueueType: ref.subQueue, skipParsingBodyAsJson: true, skipConvertingDate: true };
        return ref.topicName
            ? this.serviceBusClient!.createReceiver(ref.topicName, ref.name, options)
            : this.serviceBusClient!.createReceiver(ref.name, options);
    }

    /**
     * Locks messages, and holds the ones that are not selected until the end. So each
     * is received once, and its delivery count goes up by one at most.
     */
    public async openSettlement(ref: EntityRef, options: SettlementOptions): Promise<SettlementSession> {
        this.checkConnection();
        const client = this.serviceBusClient;
        const held = new Map<string, ServiceBusReceivedMessage>();
        const reasons = new Map<string, string>();
        // Dead letters are never dead-lettered again. On a normal queue, reading can do that
        let left = Number.POSITIVE_INFINITY;
        const receiver = this.createReceiver(ref);
        if (!ref.subQueue) {
            try {
                left = await this.checkDeleteIsSafe(receiver, ref, options.keys ?? [], reasons);
            } catch (error) {
                await receiver.close();
                throw error;
            }
        }

        return {
            isConnected: () => this.serviceBusClient === client && !receiver.isClosed,
            missingReason: key => reasons.get(key) ?? 'message is locked by another receiver or no longer on the queue',
            receive: async max => {
                const wanted = Math.min(max, left);
                let batch: ServiceBusReceivedMessage[] = [];
                for (let tries = 0; wanted > 0 && batch.length === 0 && tries < 4 && !receiver.isClosed; tries++) {
                    // Nothing can also mean a slow broker, so only stop at once when a peek shows nothing more
                    if (tries > 0 && !await this.hasMore(receiver, held)) {
                        break;
                    }
                    batch = await receiver.receiveMessages(wanted, { maxWaitTimeInMs: 3000 });
                }
                left -= batch.length;
                return batch.map((raw): HeldMessage => {
                    const message = toMessage(raw, ref);
                    held.set(message.key!, raw);
                    return { key: message.key!, message, raw };
                });
            },
            remove: async message => {
                await receiver.completeMessage(settleable(message.raw as ServiceBusReceivedMessage));
                held.delete(message.key);
            },
            keepAliveMs: RENEW_EVERY_MS,
            keepAlive: async () => {
                const soon = Date.now() + 3 * RENEW_EVERY_MS;
                await inChunks([...held.values()].filter(m => m.lockedUntilUtc && m.lockedUntilUtc.getTime() < soon),
                    // The client saves the new time on the view, not on the message
                    async message => { message.lockedUntilUtc = await receiver.renewMessageLock(settleable(message)); });
            },
            close: async () => {
                const locked = [...held.values()].filter(m => !m.lockedUntilUtc || m.lockedUntilUtc.getTime() > Date.now());
                let timer: NodeJS.Timeout | undefined;
                const tooLong = new Promise<undefined>(resolve => { timer = setTimeout(resolve, RELEASE_MS, undefined); });
                const notReleased = await Promise.race([inChunks(locked, message => receiver.abandonMessage(settleable(message))), tooLong]);
                clearTimeout(timer);
                if (notReleased !== 0) {
                    this.log(`${notReleased ?? 'Some'} messages could not be released now; they return when their lock expires`);
                }
                await receiver.close();
            }
        };
    }

    /** Whether the queue has messages that this session does not hold. */
    private async hasMore(receiver: ServiceBusReceiver, held: Map<string, ServiceBusReceivedMessage>): Promise<boolean> {
        const page = await receiver.peekMessages(Math.min(held.size + 1, 250), { fromSequenceNumber: Long.fromNumber(0) });
        const ours = new Set([...held.values()].map(m => m.sequenceNumber!.toString()));
        // A full page of our own messages does not say what comes after it
        return page.some(m => !ours.has(m.sequenceNumber!.toString())) || page.length === 250;
    }

    /**
     * A dead letter of a queue goes back to the queue. One of a subscription goes to
     * its topic, because a subscription cannot be sent to.
     */
    public async openSender(from: EntityRef): Promise<ResendSender> {
        this.checkConnection();
        const senders = new Map<string, Promise<{ sender: ServiceBusSender; mayDiscard: boolean }>>();
        const open = (target: string) => {
            let opened = senders.get(target);
            if (!opened) {
                opened = this.describeTarget(target).then(({ mayDiscard }) =>
                    ({ sender: this.serviceBusClient!.createSender(target), mayDiscard }));
                senders.set(target, opened);
            }
            return opened;
        };
        const own = targetOf(from);
        const { sessions } = own ? await this.describeTarget(own) : { sessions: true };
        return {
            concurrency: sessions ? 1 : 10,
            send: async (held, edits) => {
                const target = targetOf(from, held.message);
                if (!target) {
                    throw new Error('the message does not say which queue it came from');
                }
                const { sender, mayDiscard } = await open(target);
                await sender.sendMessages(toResend(held.raw as ServiceBusReceivedMessage, mayDiscard, edits));
            },
            close: async () => {
                await Promise.allSettled([...senders.values()].map(async opened => (await opened).sender.close()));
            }
        };
    }

    public async previewResend(from: EntityRef, messages: Message[]): Promise<ResendPreview> {
        const counts = new Map<string, number>();
        const warnings: string[] = [];
        for (const message of messages) {
            const target = targetOf(from, message);
            if (target) {
                counts.set(target, (counts.get(target) ?? 0) + 1);
            }
        }
        const unknown = messages.length - [...counts.values()].reduce((sum, n) => sum + n, 0);
        if (unknown > 0) {
            warnings.push(`${unknown} messages do not say which queue they came from and will fail.`);
        }
        if (from.topicName) {
            warnings.push(`Messages go to the topic "${from.topicName}", so every matching subscription receives a copy.`);
        }
        for (const target of counts.keys()) {
            if ((await this.describeTarget(target)).mayDiscard) {
                warnings.push(`"${target}" may discard messages with an ID it has seen, so each copy gets a new message ID. The old one is kept in ${ORIGINAL_ID}.`);
            }
        }
        return { targets: [...counts].map(([name, count]) => ({ name, count })), warnings };
    }

    /**
     * With duplicate detection a resend can be confirmed and then discarded. If the
     * settings cannot be read, assume that it is on.
     */
    private async describeTarget(name: string): Promise<{ mayDiscard: boolean; sessions: boolean }> {
        try {
            const queue = await this.adminClient!.getQueue(name);
            return { mayDiscard: queue.requiresDuplicateDetection, sessions: queue.requiresSession };
        } catch {
            try {
                const topic = await this.adminClient!.getTopic(name);
                return { mayDiscard: topic.requiresDuplicateDetection, sessions: false };
            } catch {
                return { mayDiscard: true, sessions: false };
            }
        }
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

            // Get or create a sender for the queue
            let sender = this.senders.get(queueName);
            if (!sender) {
                sender = this.serviceBusClient!.createSender(queueName);
                this.senders.set(queueName, sender);
            }

            // Create the message with full ASB system properties support
            const message: ServiceBusMessage = {
                // A string would be sent as JSON, with quotes around it
                body: Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8'),
                messageId: properties?.messageId || uuidv4(),

                // Content properties
                contentType: properties?.contentType,
                subject: properties?.subject || properties?.label, // Support both 'subject' and legacy 'label'

                // Routing properties
                to: properties?.to,
                replyTo: properties?.replyTo,
                replyToSessionId: properties?.replyToSessionId,
                correlationId: properties?.correlationId,

                // Session and partition properties
                sessionId: properties?.sessionId,
                partitionKey: properties?.partitionKey,

                // Timing properties
                timeToLive: properties?.timeToLive ? parseInt(properties.timeToLive, 10) : undefined,
                scheduledEnqueueTimeUtc: properties?.scheduledEnqueueTime ? new Date(properties.scheduledEnqueueTime) : undefined,

                // Application properties (custom user properties)
                applicationProperties: properties?.applicationProperties || {}
            };

            // Add custom properties if provided via headers
            if (properties?.headers) {
                for (const [key, value] of Object.entries(properties.headers)) {
                    if (message.applicationProperties) {
                        message.applicationProperties[key] = typeof value === 'string' ? value : String(value);
                    }
                }
            }

            // Send the message
            await sender.sendMessages(message);

            this.log(`Successfully put message to queue: ${queueName} with messageId: ${message.messageId}`);

        } catch (error) {
            this.log(`Error putting message: ${(error as Error).message}`, true);
            throw explain(error, 'sending needs the role "Azure Service Bus Data Sender", or a key with Send');
        }
    }

    /**
     * Publish a message to a topic
     * @param topicName Topic name to publish to
     * @param payload Message payload
     * @param properties Optional message properties
     */
    public async publishMessage(topicName: string, payload: string | Buffer, properties?: MessageProperties): Promise<void> {
        try {
            this.checkConnection();
            this.log(`Publishing message to topic: ${topicName}`);

            // Get or create a sender for the topic
            let sender = this.senders.get(topicName);
            if (!sender) {
                sender = this.serviceBusClient!.createSender(topicName);
                this.senders.set(topicName, sender);
            }

            // Create the message with full ASB system properties support
            const message: ServiceBusMessage = {
                // A string would be sent as JSON, with quotes around it
                body: Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8'),
                messageId: properties?.messageId || uuidv4(),

                // Content properties
                contentType: properties?.contentType,
                subject: properties?.subject || properties?.label, // Support both 'subject' and legacy 'label'

                // Routing properties
                to: properties?.to,
                replyTo: properties?.replyTo,
                replyToSessionId: properties?.replyToSessionId,
                correlationId: properties?.correlationId,

                // Session and partition properties
                sessionId: properties?.sessionId,
                partitionKey: properties?.partitionKey,

                // Timing properties
                timeToLive: properties?.timeToLive ? parseInt(properties.timeToLive, 10) : undefined,
                scheduledEnqueueTimeUtc: properties?.scheduledEnqueueTime ? new Date(properties.scheduledEnqueueTime) : undefined,

                // Application properties (custom user properties)
                applicationProperties: properties?.applicationProperties || {}
            };

            // Add custom properties if provided via headers
            if (properties?.headers) {
                for (const [key, value] of Object.entries(properties.headers)) {
                    if (message.applicationProperties) {
                        message.applicationProperties[key] = typeof value === 'string' ? value : String(value);
                    }
                }
            }

            // Send the message
            await sender.sendMessages(message);

            this.log(`Successfully published message to topic: ${topicName}`);
        } catch (error) {
            this.log(`Error publishing message: ${(error as Error).message}`, true);
            throw explain(error, 'sending needs the role "Azure Service Bus Data Sender", or a key with Send');
        }
    }

    /**
     * List subscriptions for a topic
     * @param topicName Name of the topic
     */
    public async listSubscriptions(topicName: string): Promise<SubscriptionInfo[]> {
        try {
            this.checkConnection();
            this.log(`Listing subscriptions for topic: ${topicName}`);

            const found: SubscriptionInfo[] = [];
            try {
                for await (const sub of this.adminClient!.listSubscriptionsRuntimeProperties(topicName)) {
                    found.push({
                        name: sub.subscriptionName,
                        topicName,
                        messageCount: sub.activeMessageCount,
                        deadLetterMessageCount: sub.deadLetterMessageCount,
                        status: 'Active',
                        description: `${sub.activeMessageCount} messages`
                    });
                }
            } catch (error) {
                const known = this.knownSubscriptions().filter(([topic]) => topic === topicName);
                if (!isDenied(error) || known.length === 0) {
                    throw explain(error, LISTING);
                }
                return known.map(([, name]) => ({ name, topicName, status: 'Active' }));
            }
            const subscriptions = await Promise.all(found.map(async sub => ({ ...sub, rules: await this.readRules(topicName, sub.name) })));

            this.log(`Found ${subscriptions.length} subscriptions for topic: ${topicName}`);
            return subscriptions;
        } catch (error) {
            this.log(`Error listing subscriptions: ${(error as Error).message}`, true);
            throw error;
        }
    }

    private async readRules(topicName: string, subscriptionName: string): Promise<SubscriptionRule[]> {
        const rules: SubscriptionRule[] = [];
        try {
            for await (const rule of this.adminClient!.listRules(topicName, subscriptionName)) {
                const { sqlExpression, applicationProperties, ...fields } = (rule.filter ?? {}) as Record<string, any>;
                const sql = sqlExpression as string | undefined;
                const parts = Object.entries({ ...fields, ...applicationProperties })
                    .filter(([, value]) => value !== undefined && value !== '' && typeof value !== 'object')
                    .map(([name, value]) => `${name}=${value}`);
                rules.push({
                    name: rule.name,
                    filterType: sql ? 'sql' : parts.length > 0 ? 'correlation' : 'true',
                    filter: sql ?? (parts.join(', ') || undefined),
                    action: (rule.action as Record<string, any> | undefined)?.sqlExpression
                });
            }
        } catch (error) {
            this.log(`Could not read the rules of ${topicName}/${subscriptionName}: ${(error as Error).message}`);
        }
        return rules;
    }

    /**
     * Get subscription info including rules
     * @param topicName Name of the topic
     * @param subscriptionName Name of the subscription
     */
    public async getSubscriptionInfo(topicName: string, subscriptionName: string): Promise<SubscriptionInfo | undefined> {
        try {
            this.checkConnection();
            this.log(`Getting subscription info: ${topicName}/${subscriptionName}`);

            // Get all subscriptions for the topic and find the one we want
            const subscriptions = await this.listSubscriptions(topicName);
            return subscriptions.find(s => s.name === subscriptionName);
        } catch (error) {
            this.log(`Error getting subscription info: ${(error as Error).message}`, true);
            throw error;
        }
    }

    /**
     * Browse messages in a subscription (non-destructive peek)
     * @param topicName Name of the topic
     * @param subscriptionName Name of the subscription
     * @param options Options for browsing
     */
    public async browseSubscriptionMessages(topicName: string, subscriptionName: string, options?: BrowseOptions): Promise<Message[]> {
        return this.browseFrom({ kind: 'subscription', topicName, name: subscriptionName }, options);
    }

    /**
     * Clear all messages from a queue
     * @param queueName Name of the queue to clear
     */
    public async clearQueue(queueName: string): Promise<void> {
        try {
            this.checkConnection();
            this.log(`Clearing queue: ${queueName}`);

            // Get a receiver for the queue
            const receiver = this.serviceBusClient!.createReceiver(queueName, { receiveMode: 'receiveAndDelete' });

            // Receive and delete all messages
            let messagesReceived = 0;
            let batch;

            do {
                batch = await receiver.receiveMessages(100, { maxWaitTimeInMs: 5000 });
                messagesReceived += batch.length;
                this.log(`Received and deleted ${batch.length} messages`);
            } while (batch.length > 0);

            // Close the receiver
            await receiver.close();

            this.log(`Successfully cleared queue: ${queueName}, removed ${messagesReceived} messages`);
        } catch (error) {
            this.log(`Error clearing queue: ${(error as Error).message}`, true);
            throw error;
        }
    }

    /** Delete one message, given its key. */
    public async deleteMessage(queueName: string, messageId: string): Promise<void> {
        await this.deleteMessages(queueName, [messageId]);
    }

    /** Service Bus cannot delete by sequence number, so see openSettlement. */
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
     * Peek first, which changes nothing, to see which messages a delete must read.
     * Refuses the delete if it would push another message over its delivery limit.
     * @param reasons Filled with why selected messages cannot be deleted
     * @returns How many messages have to be received to reach the last selected one
     */
    private async checkDeleteIsSafe(receiver: ServiceBusReceiver, ref: EntityRef, keys: string[], reasons: Map<string, string>): Promise<number> {
        const wanted = new Map(keys.filter(key => key.startsWith('seq:')).map(key => [key.slice('seq:'.length), key]));
        keys.filter(key => !key.startsWith('seq:')).forEach(key => reasons.set(key, 'message has not been browsed'));
        const located = new Set<string>();
        let atRisk = 0;
        let pendingAtRisk = 0;
        let active = 0;
        let messagesToRead = 0;
        let from = Long.fromNumber(0);

        let maxDeliveryCount: number | undefined;
        let sessions = false;
        try {
            ({ maxDeliveryCount, requiresSession: sessions } = ref.topicName
                ? await this.adminClient!.getSubscription(ref.topicName, ref.name)
                : await this.adminClient!.getQueue(ref.name));
        } catch (error) {
            this.log(`Could not read the maximum delivery count: ${(error as Error).message}`);
        }
        if (sessions) {
            throw new Error(`${pathOf(ref)} uses sessions, which are not supported yet. Its dead letters still work.`);
        }

        while (located.size < wanted.size && active < MAX_DELETE_SCAN) {
            const page = await receiver.peekMessages(100, { fromSequenceNumber: from });
            if (page.length === 0) {
                break;
            }
            for (const message of page) {
                const sequenceNumber = message.sequenceNumber!.toString();
                const isWanted = wanted.has(sequenceNumber);
                if (isWanted) {
                    located.add(sequenceNumber);
                }
                if (message.state && message.state !== 'active') {
                    if (isWanted) {
                        reasons.set(wanted.get(sequenceNumber)!, `${message.state} messages cannot be deleted here`);
                        wanted.delete(sequenceNumber);
                        located.delete(sequenceNumber);
                    }
                    continue;
                }
                active++;
                if (isWanted) {
                    messagesToRead = active;
                    atRisk = pendingAtRisk;
                } else if (maxDeliveryCount === undefined || (message.deliveryCount || 0) + 1 >= maxDeliveryCount) {
                    pendingAtRisk++;
                }
            }
            from = page[page.length - 1].sequenceNumber!.add(1);
        }

        for (const [sequenceNumber, id] of [...wanted]) {
            if (!located.has(sequenceNumber)) {
                const reason = active >= MAX_DELETE_SCAN ? `not found in the first ${MAX_DELETE_SCAN} messages` : NOT_FOUND;
                reasons.set(id, reason);
                wanted.delete(sequenceNumber);
            }
        }

        if (atRisk > 0 && maxDeliveryCount === undefined) {
            throw new Error(
                `Nothing was deleted. The delivery limit of ${pathOf(ref)} could not be read, ` +
                `so reading past the ${atRisk} message(s) in front could move them to the dead-letter queue.`
            );
        }
        if (atRisk > 0) {
            throw new Error(
                `Nothing was deleted. ${atRisk} other message(s) in front are one delivery from the limit of ${maxDeliveryCount}, ` +
                'and reading past them would move them to the dead-letter queue.'
            );
        }
        return messagesToRead;
    }

    /**
     * Get properties of a queue
     * @param queueName Name of the queue
     */
    public async getQueueProperties(queueName: string): Promise<QueueProperties> {
        try {
            this.checkConnection();
            this.log(`Getting properties for queue: ${queueName}`);

            // Get queue properties from Azure Service Bus
            const [queueProperties, runtime] = await Promise.all([
                this.adminClient!.getQueue(queueName), this.adminClient!.getQueueRuntimeProperties(queueName)
            ]);

            // Convert to our QueueProperties format
            const properties: QueueProperties = {
                name: queueProperties.name,
                depth: runtime.activeMessageCount,
                deadLetterMessages: runtime.deadLetterMessageCount,
                scheduledMessages: runtime.scheduledMessageCount,
                description: queueProperties.userMetadata || `Azure Service Bus Queue: ${queueProperties.name}`,
                maxSizeInMegabytes: queueProperties.maxSizeInMegabytes,
                lockDuration: queueProperties.lockDuration?.toString(),
                requiresDuplicateDetection: queueProperties.requiresDuplicateDetection,
                requiresSession: queueProperties.requiresSession,
                defaultMessageTimeToLive: queueProperties.defaultMessageTimeToLive?.toString(),
                deadLetteringOnMessageExpiration: queueProperties.deadLetteringOnMessageExpiration,
                duplicateDetectionHistoryTimeWindow: queueProperties.duplicateDetectionHistoryTimeWindow?.toString(),
                maxDeliveryCount: queueProperties.maxDeliveryCount,
                status: queueProperties.status,
                enableBatchedOperations: queueProperties.enableBatchedOperations,
                autoDeleteOnIdle: queueProperties.autoDeleteOnIdle?.toString(),
                enablePartitioning: queueProperties.enablePartitioning,
                forwardTo: queueProperties.forwardTo,
                forwardDeadLetteredMessagesTo: queueProperties.forwardDeadLetteredMessagesTo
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
            this.log(`Getting queue depth for: ${queueName}`);

            // Use getQueueRuntimeProperties to get the actual message count
            const runtimeProps = await this.adminClient!.getQueueRuntimeProperties(queueName);
            return runtimeProps.activeMessageCount || 0;
        } catch (error) {
            this.log(`Error getting queue depth: ${(error as Error).message}`, true);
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

            // Get topic properties from Azure Service Bus
            const topicProperties = await this.adminClient!.getTopic(topicName);

            // Get subscriptions for this topic
            const subscriptions: string[] = [];
            for await (const subscription of this.adminClient!.listSubscriptions(topicName)) {
                if (subscription.subscriptionName) {
                    subscriptions.push(subscription.subscriptionName);
                }
            }

            // Convert to our TopicProperties format
            const properties: TopicProperties = {
                name: topicProperties.name,
                topicString: topicProperties.name,
                description: topicProperties.userMetadata || `Azure Service Bus Topic: ${topicProperties.name}`,
                type: 'Topic',
                status: topicProperties.status,
                maxSizeInMegabytes: topicProperties.maxSizeInMegabytes,
                requiresDuplicateDetection: topicProperties.requiresDuplicateDetection,
                defaultMessageTimeToLive: topicProperties.defaultMessageTimeToLive?.toString(),
                duplicateDetectionHistoryTimeWindow: topicProperties.duplicateDetectionHistoryTimeWindow?.toString(),
                enableBatchedOperations: topicProperties.enableBatchedOperations,
                autoDeleteOnIdle: topicProperties.autoDeleteOnIdle?.toString(),
                enablePartitioning: topicProperties.enablePartitioning,
                subscriptionCount: subscriptions.length,
                subscriptions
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
            throw new Error('Not connected to Azure Service Bus');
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
