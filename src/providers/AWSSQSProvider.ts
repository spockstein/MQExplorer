import * as vscode from 'vscode';
import {
    SQSClient,
    ListQueuesCommand,
    GetQueueAttributesCommand,
    ReceiveMessageCommand,
    SendMessageCommand,
    DeleteMessageCommand,
    ChangeMessageVisibilityBatchCommand,
    StartMessageMoveTaskCommand,
    ListMessageMoveTasksCommand,
    CancelMessageMoveTaskCommand,
    PurgeQueueCommand,
    GetQueueUrlCommand,
    Message as SQSMessage,
    MessageAttributeValue
} from '@aws-sdk/client-sqs';
import { defaultProvider } from '@aws-sdk/credential-provider-node';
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
    EntityCounts,
    EntityRef,
    HeldMessage,
    ProviderCapabilities,
    RedriveTask,
    ResendPreview,
    ResendSender,
    SettlementSession
} from './IMQProvider';
import { AWSSQSConnectionProfile } from '../models/connectionProfile';
import { deleteByKeys } from '../core/bulkRunner';
import { getSetting } from '../settings';

/** How long messages stay hidden during a resend or delete. Extended while it runs. */
const HOLD_SECONDS = 120;
const MAX_HELD = 10000;

function isFifo(queueName: string): boolean {
    return queueName.endsWith('.fifo');
}

function nameFromArn(arn: string | undefined): string | undefined {
    return arn?.split(':').pop();
}

function redrivePolicy(attributes: Record<string, string>): { deadLetterTargetArn: string; maxReceiveCount: number | string } | undefined {
    return attributes.RedrivePolicy ? JSON.parse(attributes.RedrivePolicy) : undefined;
}

function toCounts(attributes: Record<string, string>): EntityCounts {
    const count = (name: string) => Number.parseInt(attributes[name] || '0', 10);
    return {
        active: count('ApproximateNumberOfMessages'),
        inFlight: count('ApproximateNumberOfMessagesNotVisible'),
        scheduled: count('ApproximateNumberOfMessagesDelayed'),
        approximate: true
    };
}

function targetOf(message: Message, from: EntityRef, source?: EntityRef): string | undefined {
    const target = message.deadLetter?.source?.name ?? source?.name;
    return target === from.name ? undefined : target;
}

function toMessage(raw: SQSMessage): Message {
    const attributes = (raw.Attributes ?? {}) as Record<string, string>;
    const messageAttributes: Record<string, string> = {};
    for (const [name, value] of Object.entries(raw.MessageAttributes ?? {})) {
        messageAttributes[name] = value.StringValue ?? '[Binary data]';
    }
    const source = nameFromArn(attributes.DeadLetterQueueSourceArn);
    return {
        id: raw.MessageId!,
        key: raw.MessageId!,
        correlationId: messageAttributes.correlationId,
        timestamp: attributes.SentTimestamp ? new Date(Number(attributes.SentTimestamp)) : undefined,
        payload: raw.Body ?? '',
        sizeBytes: Buffer.byteLength(raw.Body ?? ''),
        deadLetter: source ? {
            reason: 'Too many receives',
            description: 'It was received more often than its source queue allows',
            deliveryCount: Number(attributes.ApproximateReceiveCount) || undefined,
            source: { kind: 'queue', name: source }
        } : undefined,
        properties: { messageAttributes, headers: messageAttributes, attributes }
    };
}

/** SQS has no lasting connection, so a call that never got an answer is the only sign. */
function isUnreachable(error: unknown): boolean {
    const { name, code } = error as { name?: string; code?: string };
    return /^(ECONN|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ETIMEDOUT|EPIPE)/.test(code ?? '') || name === 'TimeoutError';
}

function isDenied(error: unknown): boolean {
    return /AccessDenied|NotAuthorized/i.test((error as Error).name);
}

/** Names the missing permission. Other errors are not changed. */
function explain(error: unknown, permission: string): unknown {
    return isDenied(error)
        ? Object.assign(new Error(`Not allowed: this needs the permission "${permission}". ${(error as Error).message}`), { code: 'AccessDenied' })
        : error;
}

/** The user has to sign in with the AWS CLI. The connect command offers to do that. */
export class SsoExpiredError extends Error {
    constructor(public readonly profile: string) {
        super(`The AWS sign-in for profile "${profile}" has expired. Run: aws sso login --profile ${profile}`);
        this.name = 'SsoExpiredError';
    }
}

export function explainSignIn(error: unknown, profile: string | undefined): unknown {
    const { name, message } = error as Error;
    // The last one is a session that was ended in AWS while the saved copy still looks valid
    if ((/sso/i.test(message) && /expired|invalid|not found|aws sso login|refresh/i.test(message)) || /session token not found or invalid/i.test(message)) {
        return new SsoExpiredError(profile ?? process.env.AWS_PROFILE ?? 'default');
    }
    if (name === 'CredentialsProviderError') {
        return new Error(profile
            ? `AWS profile "${profile}" gave no credentials: ${message}`
            : `No AWS credentials were found in the environment, the shared config files or a role: ${message}`);
    }
    if (/ExpiredToken/i.test(name)) {
        return new Error('The AWS session token has expired. Get new temporary credentials.');
    }
    if (/InvalidClientTokenId|UnrecognizedClient|SignatureDoesNotMatch|InvalidAccessKeyId/i.test(name)) {
        return new Error(`AWS refused the access key: ${message}`);
    }
    return error;
}

async function askForMfaCode(device: string): Promise<string> {
    const code = await vscode.window.showInputBox({ title: 'AWS sign-in', prompt: `MFA code for ${device}`, ignoreFocusOut: true });
    if (!code) {
        throw new Error('Sign-in was cancelled, because no MFA code was entered.');
    }
    return code.trim();
}

/** Runs work on every item, ten at a time. */
async function inParallel<T>(items: T[], work: (item: T) => Promise<void>): Promise<void> {
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(10, items.length) }, async () => {
        while (next < items.length) {
            await work(items[next++]);
        }
    }));
}

/**
 * AWS SQS Provider implementation
 */
export class AWSSQSProvider implements IMQProvider {
    private sqsClient: SQSClient | null = null;
    private connectionParams: AWSSQSConnectionProfile['connectionParams'] | null = null;
    private outputChannel: vscode.OutputChannel;
    /** Messages shown on earlier pages, by cursor. SQS itself has no position. */
    private shown: Map<string, Set<string>> = new Map();
    private context: vscode.ExtensionContext | undefined;
    /** Set when a call during a run got no answer. */
    private unreachable = false;
    private connected: boolean = false;
    private queueUrls: Map<string, string> = new Map(); // Map of queue name to queue URL

    constructor() {
        this.outputChannel = vscode.window.createOutputChannel('MQExplorer: AWS SQS Provider');
    }

    /**
     * Connect to AWS SQS
     * @param connectionParams Connection parameters
     * @param context VS Code extension context
     */
    public async connect(connectionParams: Record<string, any>, context?: vscode.ExtensionContext): Promise<void> {
        try {
            this.log(`Connecting to AWS SQS in region: ${connectionParams.region}`);
            this.context = context;
            this.connectionParams = connectionParams as AWSSQSConnectionProfile['connectionParams'];

            // Create SQS client options
            const clientOptions: any = {
                region: this.connectionParams.region
            };

            const { credentials, profile } = this.connectionParams;
            const method = this.connectionParams.authMethod ?? (credentials ? 'keys' : profile ? 'profile' : 'default');
            if (method === 'keys') {
                if (!credentials?.accessKeyId || !credentials.secretAccessKey) {
                    throw new Error('Enter the access key ID and the secret access key.');
                }
                clientOptions.credentials = {
                    accessKeyId: credentials.accessKeyId,
                    secretAccessKey: credentials.secretAccessKey,
                    sessionToken: credentials.sessionToken || undefined
                };
            } else {
                // Covers shared config files, IAM Identity Center (SSO), roles and environment variables
                clientOptions.credentials = defaultProvider({
                    profile: method === 'profile' ? profile || 'default' : undefined,
                    mfaCodeProvider: askForMfaCode
                });
            }

            // Add custom endpoint if provided
            if (this.connectionParams.endpoint) {
                clientOptions.endpoint = this.connectionParams.endpoint;
            }

            // Add retry options if provided
            if (this.connectionParams.maxRetries !== undefined) {
                clientOptions.maxAttempts = this.connectionParams.maxRetries;
            }

            if (this.connectionParams.retryMode) {
                clientOptions.retryMode = this.connectionParams.retryMode;
            }

            // Create SQS client
            this.sqsClient = new SQSClient(clientOptions);
            await this.checkSignIn(method === 'profile' ? profile || 'default' : undefined);
            this.connected = true;
            this.log('Successfully connected to AWS SQS');
        } catch (error) {
            this.log(`Error connecting to AWS SQS: ${(error as Error).message}`, true);
            await this.disconnect();
            throw error;
        }
    }

    /** One cheap call, because creating a client connects to nothing. */
    private async checkSignIn(profile: string | undefined): Promise<void> {
        try {
            // On its own, because a refused role or MFA code looks like a missing right to list
            await this.sqsClient!.config.credentials();
        } catch (error) {
            throw explainSignIn(error, profile);
        }
        try {
            await this.sqsClient!.send(new ListQueuesCommand({ MaxResults: 1 }));
        } catch (error) {
            // Signed in, but not allowed to list. Queues can still be used by name
            if (!isDenied(error)) {
                throw explainSignIn(error, profile);
            }
        }
    }

    /**
     * Disconnect from AWS SQS
     */
    public async disconnect(): Promise<void> {
        try {
            this.log('Disconnecting from AWS SQS');
            this.sqsClient?.destroy();
            this.sqsClient = null;
            this.connected = false;
            this.shown.clear();
            this.queueUrls.clear();
            this.log('Successfully disconnected from AWS SQS');
        } catch (error) {
            this.log(`Error disconnecting from AWS SQS: ${(error as Error).message}`, true);
            throw error;
        }
    }

    /**
     * Check if connected to AWS SQS
     */
    public isConnected(): boolean {
        return this.connected && this.sqsClient !== null;
    }

    /**
     * List queues in AWS SQS
     * @param filter Optional filter to limit returned queues
     */
    public async listQueues(filter?: string): Promise<QueueInfo[]> {
        try {
            this.checkConnection();
            this.log('Listing queues');

            const urls: string[] = [];
            try {
                let NextToken: string | undefined;
                do {
                    const page = await this.sqsClient!.send(new ListQueuesCommand({ MaxResults: 1000, NextToken }));
                    urls.push(...page.QueueUrls ?? []);
                    NextToken = page.NextToken;
                } while (NextToken);
            } catch (error) {
                const known = this.connectionParams?.knownQueues ?? [];
                if (!isDenied(error) || known.length === 0) {
                    throw explain(error, 'sqs:ListQueues');
                }
                for (const name of known) {
                    urls.push(await this.getQueueUrl(name));
                }
            }

            const queueInfos: QueueInfo[] = [];
            const sources = new Map<string, string[]>();
            const targets = new Map<string, string>();
            await inParallel(urls, async url => {
                const name = url.split('/').pop() || '';
                this.queueUrls.set(name, url);
                try {
                    const attributes = await this.readAttributes(name);
                    const counts = toCounts(attributes);
                    queueInfos.push({ name, depth: counts.active, type: 'Queue', description: `AWS SQS Queue: ${name}`, counts });
                    const target = nameFromArn(redrivePolicy(attributes)?.deadLetterTargetArn);
                    if (target) {
                        targets.set(name, target);
                        sources.set(target, [...sources.get(target) ?? [], name]);
                    }
                } catch (error) {
                    this.log(`Error getting attributes for queue ${name}: ${(error as Error).message}`, true);
                    queueInfos.push({ name, type: 'Queue', unreadable: (explain(error, 'sqs:GetQueueAttributes') as Error).message });
                }
            });
            for (const queue of queueInfos) {
                const target = targets.get(queue.name);
                const found = queueInfos.find(q => q.name === target);
                queue.deadLetterOf = sources.get(queue.name)?.sort();
                if (target && found) {
                    queue.deadLetters = [{ ref: { kind: 'queue', name: target }, count: found.depth, sharedBy: sources.get(target)! }];
                    queue.counts!.deadLetter = found.depth;
                }
            }
            queueInfos.sort((a, b) => a.name.localeCompare(b.name));

            if (filter) {
                return queueInfos.filter(queue => queue.name.toLowerCase().includes(filter.toLowerCase()));
            }
            this.log(`Found ${queueInfos.length} queues`);
            return queueInfos;
        } catch (error) {
            this.log(`Error listing queues: ${(error as Error).message}`, true);
            throw error;
        }
    }

    /**
     * List topics in AWS SQS (not directly supported)
     * @param filter Optional filter to limit returned topics
     */
    public async listTopics(filter?: string): Promise<TopicInfo[]> {
        // SQS doesn't have topics, but we can return an empty array
        return [];
    }

    /**
     * Get queue URL for a queue name
     * @param queueName Name of the queue
     */
    private async getQueueUrl(queueName: string): Promise<string> {
        // Check if we already have the queue URL
        if (this.queueUrls.has(queueName)) {
            return this.queueUrls.get(queueName)!;
        }

        // If not, get it from AWS SQS
        try {
            // Try to use the queue URL prefix if provided
            if (this.connectionParams?.queueUrlPrefix) {
                const queueUrl = `${this.connectionParams.queueUrlPrefix}/${queueName}`;
                this.queueUrls.set(queueName, queueUrl);
                return queueUrl;
            }

            // Otherwise, get it from AWS SQS
            const command = new GetQueueUrlCommand({
                QueueName: queueName
            });

            const response = await this.sqsClient!.send(command);

            if (!response.QueueUrl) {
                throw new Error(`Queue URL not found for queue: ${queueName}`);
            }

            // Store queue URL for later use
            this.queueUrls.set(queueName, response.QueueUrl);

            return response.QueueUrl;
        } catch (error) {
            this.log(`Error getting queue URL for ${queueName}: ${(error as Error).message}`, true);
            throw error;
        }
    }

    private async readAttributes(queueName: string): Promise<Record<string, string>> {
        const response = await this.sqsClient!.send(new GetQueueAttributesCommand({
            QueueUrl: await this.getQueueUrl(queueName), AttributeNames: ['All']
        }));
        return response.Attributes ?? {};
    }

    public getCapabilities(): ProviderCapabilities {
        return { browse: 'hides', deadLetters: true, resend: true, redrive: true };
    }

    public async getCounts(ref: EntityRef): Promise<EntityCounts> {
        this.checkConnection();
        try {
            return toCounts(await this.readAttributes(ref.name));
        } catch (error) {
            throw explain(error, 'sqs:GetQueueAttributes');
        }
    }

    public async browseMessages(queueName: string, options?: BrowseOptions): Promise<Message[]> {
        const skip = options?.startPosition || 0;
        const { messages } = await this.browse({ kind: 'queue', name: queueName }, { limit: skip + (options?.limit || 10) });
        return messages.slice(skip);
    }

    /**
     * SQS has no peek. This receives messages, which hides them and raises their
     * receive count, and makes them visible again as soon as the page is read.
     */
    public async browse(ref: EntityRef, options: BrowsePageOptions): Promise<BrowsePage> {
        this.checkConnection();
        const url = await this.getQueueUrl(ref.name);
        const shown = new Set(options.cursor ? this.shown.get(options.cursor) : undefined);
        const received = new Map<string, SQSMessage>();
        const messages: Message[] = [];

        try {
            for (let nothingNew = 0; messages.length < options.limit && nothingNew < 2;) {
                const batch = await this.receive(url, getSetting('sqs.browseVisibilitySeconds'), 10);
                const fresh = batch.filter(raw => !received.has(raw.MessageId!));
                batch.forEach(raw => received.set(raw.MessageId!, raw));
                nothingNew = fresh.length === 0 ? nothingNew + 1 : 0;
                messages.push(...fresh.filter(raw => !shown.has(raw.MessageId!)).map(toMessage));
            }
        } catch (error) {
            this.log(`Error browsing messages: ${(error as Error).message}`, true);
            throw explain(error, 'sqs:ReceiveMessage');
        } finally {
            await this.setVisibility(url, [...received.values()], 0);
        }

        const page = messages.slice(0, options.limit);
        page.forEach(message => shown.add(message.key!));
        let nextCursor: string | undefined;
        if (page.length === options.limit) {
            const cursor: string = uuidv4();
            this.shown.set(cursor, shown);
            nextCursor = cursor;
            // Only recent pages are worth going back to
            if (this.shown.size > 100) {
                this.shown.delete(this.shown.keys().next().value!);
            }
        }
        this.log(`Retrieved ${page.length} messages from queue: ${ref.name}`);
        return { messages: page, nextCursor, warnings: await this.browseWarnings(ref.name, page) };
    }

    private async browseWarnings(queueName: string, messages: Message[]): Promise<string[]> {
        const warnings: string[] = [];
        const policy = redrivePolicy(await this.readAttributes(queueName).catch(() => ({})));
        const max = Number(policy?.maxReceiveCount);
        const near = messages.filter(message => Number(message.properties.attributes.ApproximateReceiveCount) >= max).length;
        if (near > 0) {
            warnings.push(`${near} messages have reached the receive limit of ${max}. The next read, including a browse, moves them to the dead-letter queue.`);
        }
        if (isFifo(queueName)) {
            warnings.push('A FIFO queue gives out at most 10 messages of a group at a time, so more may be waiting.');
        }
        return warnings;
    }

    private async receive(url: string, visibilitySeconds: number, max: number): Promise<SQSMessage[]> {
        const response = await this.sqsClient!.send(new ReceiveMessageCommand({
            QueueUrl: url,
            MaxNumberOfMessages: Math.min(max, 10), // the most SQS allows
            VisibilityTimeout: visibilitySeconds,
            AttributeNames: ['All'],
            MessageAttributeNames: ['All'],
            WaitTimeSeconds: 1 // asks every server, so few messages are missed
        }));
        return response.Messages ?? [];
    }

    /** Never fails: messages that cannot be changed come back when their timeout ends. */
    private async setVisibility(url: string, messages: SQSMessage[], seconds: number): Promise<void> {
        const batches: SQSMessage[][] = [];
        for (let i = 0; i < messages.length; i += 10) {
            batches.push(messages.slice(i, i + 10));
        }
        await inParallel(batches, async batch => {
            try {
                await this.sqsClient!.send(new ChangeMessageVisibilityBatchCommand({
                    QueueUrl: url,
                    Entries: batch.map((raw, i) => ({ Id: String(i), ReceiptHandle: raw.ReceiptHandle!, VisibilityTimeout: seconds }))
                }));
            } catch (error) {
                this.log(`Could not change when messages are visible: ${(error as Error).message}`, true);
            }
        });
    }

    /**
     * Receives messages again and matches them by ID, because a receipt handle from a
     * browse is no longer valid. Messages stay hidden until the session closes.
     */
    public async openSettlement(ref: EntityRef): Promise<SettlementSession> {
        this.checkConnection();
        const url = await this.getQueueUrl(ref.name);
        const client = this.sqsClient;
        const held = new Map<string, SQSMessage>();
        this.unreachable = false;
        return {
            isConnected: () => this.sqsClient === client && this.connected && !this.unreachable,
            missingReason: () => held.size >= MAX_HELD ? `not found in the first ${MAX_HELD} messages`
                : isFifo(ref.name) ? 'not received; a FIFO queue gives out at most 10 messages of a group at a time' : undefined,
            receive: async max => {
                const batch = new Map<string, SQSMessage>();
                for (let empty = 0; batch.size < max && empty < 2 && held.size < MAX_HELD;) {
                    // Several at once, as each call returns only a few
                    const calls = isFifo(ref.name) ? 1 : Math.min(5, Math.ceil((max - batch.size) / 10));
                    const results = await Promise.allSettled(Array.from({ length: calls }, (_, i) =>
                        this.receive(url, HOLD_SECONDS, Math.min(10, max - batch.size - i * 10))));
                    let fresh = 0;
                    for (const result of results) {
                        for (const raw of result.status === 'fulfilled' ? result.value : []) {
                            fresh += held.has(raw.MessageId!) ? 0 : 1;
                            held.set(raw.MessageId!, raw);
                            batch.set(raw.MessageId!, raw);
                        }
                    }
                    const failed = results.find(result => result.status === 'rejected') as PromiseRejectedResult | undefined;
                    if (failed && fresh === 0) {
                        this.unreachable ||= isUnreachable(failed.reason);
                        throw explain(failed.reason, 'sqs:ReceiveMessage');
                    }
                    empty = fresh === 0 ? empty + 1 : 0;
                }
                return [...batch.values()].map((raw): HeldMessage => ({ key: raw.MessageId!, message: toMessage(raw), raw }));
            },
            remove: async message => {
                const { ReceiptHandle } = held.get(message.key)!;
                await this.sqsClient!.send(new DeleteMessageCommand({ QueueUrl: url, ReceiptHandle }))
                    .catch(error => {
                        this.unreachable ||= isUnreachable(error);
                        throw explain(error, 'sqs:DeleteMessage');
                    });
                held.delete(message.key);
            },
            keepAliveMs: HOLD_SECONDS * 1000 / 3,
            keepAlive: () => this.setVisibility(url, [...held.values()], HOLD_SECONDS),
            close: () => this.sqsClient ? this.setVisibility(url, [...held.values()], 0) : Promise.resolve()
        };
    }

    /** Sends a copy to the queue each message was dead-lettered from. */
    public async openSender(from: EntityRef, source?: EntityRef): Promise<ResendSender> {
        this.checkConnection();
        return {
            // Sending one at a time keeps the order
            concurrency: isFifo(from.name) ? 1 : 10,
            send: async (held, edits) => {
                const target = targetOf(held.message, from, source);
                if (!target) {
                    throw new Error('the message does not say which queue it came from');
                }
                const raw = held.raw as SQSMessage;
                const attributes = { ...raw.MessageAttributes };
                for (const [name, value] of Object.entries(edits?.headers ?? {})) {
                    if (value === null) {
                        delete attributes[name];
                    } else {
                        attributes[name] = { DataType: attributes[name]?.DataType ?? 'String', StringValue: String(value) };
                    }
                }
                const system = raw.Attributes as Record<string, string> | undefined;
                await this.sqsClient!.send(new SendMessageCommand({
                    QueueUrl: await this.getQueueUrl(target),
                    MessageBody: edits?.body ?? raw.Body,
                    MessageAttributes: Object.keys(attributes).length > 0 ? attributes : undefined,
                    MessageGroupId: system?.MessageGroupId,
                    // The old ID could make SQS confirm the message and then discard it
                    MessageDeduplicationId: isFifo(target) ? uuidv4() : undefined,
                    MessageSystemAttributes: system?.AWSTraceHeader
                        ? { AWSTraceHeader: { DataType: 'String', StringValue: system.AWSTraceHeader } } : undefined
                })).catch(error => {
                    this.unreachable ||= isUnreachable(error);
                    throw explain(error, 'sqs:SendMessage');
                });
            },
            close: async () => undefined
        };
    }

    public async previewResend(from: EntityRef, messages: Message[], source?: EntityRef): Promise<ResendPreview> {
        const counts = new Map<string, number>();
        let unknown = 0;
        for (const message of messages) {
            const target = targetOf(message, from, source);
            if (target) {
                counts.set(target, (counts.get(target) ?? 0) + 1);
            } else {
                unknown++;
            }
        }
        return {
            targets: [...counts].map(([name, count]) => ({ name, count })),
            warnings: [
                ...unknown > 0 ? [`${unknown} messages do not say which queue they came from and will fail.`] : [],
                ...isFifo(from.name) ? ['Copies get a new deduplication ID, so that SQS does not discard them. Only the first 10 messages of a group can be resent at a time.'] : []
            ]
        };
    }

    /** AWS moves every dead letter back to its source queue. It moves them, so no original is kept. */
    public async startRedrive(ref: EntityRef, options?: { maxPerSecond?: number }): Promise<RedriveTask> {
        this.checkConnection();
        const SourceArn = (await this.readAttributes(ref.name)).QueueArn;
        const { TaskHandle } = await this.sqsClient!.send(new StartMessageMoveTaskCommand({
            SourceArn, MaxNumberOfMessagesPerSecond: options?.maxPerSecond
        }))
            .catch(error => { throw explain(error, 'sqs:StartMessageMoveTask'); });
        let moved = 0;
        let total: number | undefined;
        return {
            status: async () => {
                // Newest first. Some emulators forget a task once it is done
                const [task] = (await this.sqsClient!.send(new ListMessageMoveTasksCommand({ SourceArn, MaxResults: 1 }))).Results ?? [];
                moved = Number(task?.ApproximateNumberOfMessagesMoved ?? moved);
                total = task?.ApproximateNumberOfMessagesToMove ?? total;
                const running = task?.Status === 'RUNNING' || task?.Status === 'CANCELLING';
                return { running, moved, total, failure: task?.Status === 'FAILED' ? task.FailureReason ?? 'AWS gave no reason' : undefined };
            },
            cancel: async () => {
                await this.sqsClient!.send(new CancelMessageMoveTaskCommand({ TaskHandle }))
                    .catch(error => { throw explain(error, 'sqs:CancelMessageMoveTask'); });
            }
        };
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

            // Get queue URL
            const queueUrl = await this.getQueueUrl(queueName);

            // Convert Buffer payload to string
            const messageBody = typeof payload === 'string' ? payload : payload.toString('utf8');

            // Prepare message attributes
            const messageAttributes: Record<string, MessageAttributeValue> = {};

            // Add content type if provided
            if (properties?.contentType) {
                messageAttributes['contentType'] = {
                    DataType: 'String',
                    StringValue: properties.contentType
                };
            }

            // Add correlation ID if provided
            if (properties?.correlationId) {
                messageAttributes['correlationId'] = {
                    DataType: 'String',
                    StringValue: properties.correlationId
                };
            }

            // Add custom headers if provided
            if (properties?.headers) {
                for (const [key, value] of Object.entries(properties.headers)) {
                    messageAttributes[key] = {
                        DataType: typeof value === 'number' ? 'Number' : 'String',
                        StringValue: String(value)
                    };
                }
            }
            if (isFifo(queueName) && !properties?.messageGroupId) {
                throw new Error('A FIFO queue needs a message group ID.');
            }

            // Create send message command
            const command = new SendMessageCommand({
                QueueUrl: queueUrl,
                MessageBody: messageBody,
                MessageAttributes: Object.keys(messageAttributes).length > 0 ? messageAttributes : undefined,
                MessageGroupId: properties?.messageGroupId || undefined,
                MessageDeduplicationId: isFifo(queueName) ? properties?.messageDeduplicationId || uuidv4() : undefined,
                DelaySeconds: properties?.delaySeconds ? parseInt(properties.delaySeconds.toString(), 10) : undefined
            });

            // Send the message
            await this.sqsClient!.send(command);

            this.log(`Successfully put message to queue: ${queueName}`);
        } catch (error) {
            this.log(`Error putting message: ${(error as Error).message}`, true);
            throw explain(error, 'sqs:SendMessage');
        }
    }

    /**
     * Publish a message to a topic (not directly supported in SQS)
     * @param topicString Topic string to publish to
     * @param payload Message payload
     * @param properties Optional message properties
     */
    public async publishMessage(topicString: string, payload: string | Buffer, properties?: MessageProperties): Promise<void> {
        // SQS doesn't have topics, so we'll throw an error
        throw new Error('Publishing to topics is not supported in AWS SQS. Use SNS for topic-based messaging.');
    }

    /**
     * Clear all messages from a queue
     * @param queueName Name of the queue to clear
     */
    public async clearQueue(queueName: string): Promise<void> {
        try {
            this.checkConnection();
            this.log(`Clearing queue: ${queueName}`);

            // Get queue URL
            const queueUrl = await this.getQueueUrl(queueName);

            // Purge the queue
            const command = new PurgeQueueCommand({
                QueueUrl: queueUrl
            });

            await this.sqsClient!.send(command);

            this.log(`Successfully cleared queue: ${queueName}`);
        } catch (error) {
            this.log(`Error clearing queue: ${(error as Error).message}`, true);
            throw error;
        }
    }

    /** Delete one message, given its message ID. */
    public async deleteMessage(queueName: string, messageId: string): Promise<void> {
        await this.deleteMessages(queueName, [messageId]);
    }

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

            // Get queue URL
            const queueUrl = await this.getQueueUrl(queueName);

            // Get queue attributes
            const command = new GetQueueAttributesCommand({
                QueueUrl: queueUrl,
                AttributeNames: ['All']
            });

            const response = await this.sqsClient!.send(command);
            const attributes = response.Attributes || {};

            // Convert to our QueueProperties format
            const properties: QueueProperties = {
                name: queueName,
                depth: parseInt(attributes.ApproximateNumberOfMessages || '0', 10),
                description: `AWS SQS Queue: ${queueName}`,
                url: queueUrl,
                arn: attributes.QueueArn,
                createdTimestamp: attributes.CreatedTimestamp ? new Date(parseInt(attributes.CreatedTimestamp, 10) * 1000) : undefined,
                lastModifiedTimestamp: attributes.LastModifiedTimestamp ? new Date(parseInt(attributes.LastModifiedTimestamp, 10) * 1000) : undefined,
                visibilityTimeout: parseInt(attributes.VisibilityTimeout || '30', 10),
                maximumMessageSize: parseInt(attributes.MaximumMessageSize || '262144', 10),
                messageRetentionPeriod: parseInt(attributes.MessageRetentionPeriod || '345600', 10),
                delaySeconds: parseInt(attributes.DelaySeconds || '0', 10),
                receiveMessageWaitTimeSeconds: parseInt(attributes.ReceiveMessageWaitTimeSeconds || '0', 10),
                approximateNumberOfMessages: parseInt(attributes.ApproximateNumberOfMessages || '0', 10),
                approximateNumberOfMessagesNotVisible: parseInt(attributes.ApproximateNumberOfMessagesNotVisible || '0', 10),
                approximateNumberOfMessagesDelayed: parseInt(attributes.ApproximateNumberOfMessagesDelayed || '0', 10),
                fifoQueue: attributes.FifoQueue === 'true',
                contentBasedDeduplication: attributes.ContentBasedDeduplication === 'true',
                redrivePolicy: attributes.RedrivePolicy,
                deadLetterTargetArn: attributes.RedrivePolicy ? JSON.parse(attributes.RedrivePolicy).deadLetterTargetArn : undefined,
                maxReceiveCount: attributes.RedrivePolicy ? JSON.parse(attributes.RedrivePolicy).maxReceiveCount : undefined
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
            const properties = await this.getQueueProperties(queueName);
            return properties.depth || 0;
        } catch (error) {
            this.log(`Error getting queue depth: ${(error as Error).message}`, true);
            throw error;
        }
    }

    /**
     * Get properties of a topic (not supported in SQS)
     * @param topicName Name of the topic
     */
    public async getTopicProperties(topicName: string): Promise<TopicProperties> {
        // SQS doesn't have topics, so we'll throw an error
        throw new Error('Topics are not supported in AWS SQS. Use SNS for topic-based messaging.');
    }

    /**
     * Check if connected and throw error if not
     */
    private checkConnection(): void {
        if (!this.isConnected()) {
            throw new Error('Not connected to AWS SQS');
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
