/**
 * Interface for Message Queue providers
 * This will be implemented by specific providers like IBMMQProvider, RabbitMQProvider, etc.
 */
export interface IMQProvider {
    /**
     * False if the broker cannot remove individual messages. The UI then hides
     * Delete. Left out means it is supported.
     */
    readonly supportsMessageDelete?: boolean;

    /** False if the broker cannot empty a queue, so the action is hidden. */
    readonly supportsClear?: boolean;

    /**
     * Connect to the message queue system
     * @param connectionParams Connection parameters specific to the provider
     * @param context Optional VS Code extension context
     * @returns Promise that resolves when connected
     */
    connect(connectionParams: Record<string, any>, context?: any): Promise<void>;

    /**
     * Disconnect from the message queue system
     * @returns Promise that resolves when disconnected
     */
    disconnect(): Promise<void>;

    /**
     * Check if currently connected
     */
    isConnected(): boolean;

    /**
     * List queues in the connected system
     * @param filter Optional filter to limit returned queues
     * @returns Promise that resolves with an array of queue information
     */
    listQueues(filter?: string): Promise<QueueInfo[]>;

    /**
     * List topics in the connected system
     * @param filter Optional filter to limit returned topics
     * @returns Promise that resolves with an array of topic information
     */
    listTopics?(filter?: string): Promise<TopicInfo[]>;

    /**
     * Browse messages in a queue (non-destructive peek)
     * @param queueName Name of the queue to browse
     * @param options Options for browsing (limit, filter, etc.)
     * @returns Promise that resolves with an array of messages
     */
    browseMessages(queueName: string, options?: BrowseOptions): Promise<Message[]>;

    /**
     * Put a message to a queue
     * @param queueName Name of the queue
     * @param payload Message payload
     * @param properties Optional message properties
     * @returns Promise that resolves when message is put
     */
    putMessage(queueName: string, payload: string | Buffer, properties?: MessageProperties): Promise<void>;

    /**
     * Publish a message to a topic
     * @param topicString Topic string to publish to
     * @param payload Message payload (string or Buffer)
     * @param properties Optional message properties
     * @returns Promise that resolves when the message is published
     */
    publishMessage?(topicString: string, payload: string | Buffer, properties?: MessageProperties): Promise<void>;

    /**
     * Clear all messages from a queue
     * @param queueName Name of the queue to clear
     * @returns Promise that resolves when queue is cleared
     */
    clearQueue(queueName: string): Promise<void>;

    /**
     * Delete a specific message from a queue
     * @param queueName Name of the queue
     * @param messageId key of the message to delete, or its id if it has no key
     * @returns Promise that resolves when message is deleted
     */
    deleteMessage(queueName: string, messageId: string): Promise<void>;

    /**
     * Delete multiple messages from a queue
     * @param queueName Name of the queue
     * @param messageIds keys of the messages to delete, or ids where there is no key
     * @returns Promise that resolves only if every message was deleted; otherwise it
     *          rejects with a PartialDeleteError
     */
    deleteMessages(queueName: string, messageIds: string[]): Promise<void>;

    /**
     * Get properties of a queue
     * @param queueName Name of the queue
     * @returns Promise that resolves with queue properties
     */
    getQueueProperties(queueName: string): Promise<QueueProperties>;

    /**
     * Get the current depth of a queue
     * @param queueName Name of the queue
     * @returns Promise that resolves to the current depth of the queue
     */
    getQueueDepth(queueName: string): Promise<number>;

    /**
     * Get properties of a topic
     * @param topicName Name of the topic
     * @returns Promise that resolves with topic properties
     */
    getTopicProperties?(topicName: string): Promise<TopicProperties>;

    /**
     * List subscriptions for a topic (ASB specific)
     * @param topicName Name of the topic
     * @returns Promise that resolves with an array of subscription information
     */
    listSubscriptions?(topicName: string): Promise<SubscriptionInfo[]>;

    /**
     * Get subscription info including rules (ASB specific)
     * @param topicName Name of the topic
     * @param subscriptionName Name of the subscription
     * @returns Promise that resolves with subscription information
     */
    getSubscriptionInfo?(topicName: string, subscriptionName: string): Promise<SubscriptionInfo | undefined>;

    /**
     * Browse messages in a subscription (ASB specific)
     * @param topicName Name of the topic
     * @param subscriptionName Name of the subscription
     * @param options Options for browsing
     * @returns Promise that resolves with an array of messages
     */
    browseSubscriptionMessages?(topicName: string, subscriptionName: string, options?: BrowseOptions): Promise<Message[]>;

    /**
     * List channels in the connected system
     * @param filter Optional filter to limit returned channels
     * @returns Promise that resolves with an array of channel information
     */
    listChannels?(filter?: string): Promise<ChannelInfo[]>;

    /**
     * Get properties of a channel
     * @param channelName Name of the channel
     * @returns Promise that resolves with channel properties
     */
    getChannelProperties?(channelName: string): Promise<ChannelProperties>;

    /**
     * Start a channel
     * @param channelName Name of the channel to start
     * @returns Promise that resolves when the channel is started
     */
    startChannel?(channelName: string): Promise<void>;

    /**
     * Stop a channel
     * @param channelName Name of the channel to stop
     * @returns Promise that resolves when the channel is stopped
     */
    stopChannel?(channelName: string): Promise<void>;

    /** Where an exchange sends its messages (RabbitMQ). */
    listBindings?(exchange: string): Promise<BindingInfo[]>;

    /** What the UI may offer. Left out means only the basic operations. */
    getCapabilities?(): ProviderCapabilities;

    /** Counts without receiving any message. */
    getCounts?(ref: EntityRef): Promise<EntityCounts>;

    /** One page of messages, from a queue, a subscription or its dead letters. */
    browse?(ref: EntityRef, options: BrowsePageOptions): Promise<BrowsePage>;

    /** Where these messages would be resent, and what the user should know first. */
    previewResend?(from: EntityRef, messages: Message[], source?: EntityRef): Promise<ResendPreview>;

    /**
     * Holds messages so they can be removed one by one. Only runBulk may use this
     * and openSender; the safety guard blocks direct calls.
     */
    openSettlement?(ref: EntityRef, options: SettlementOptions): Promise<SettlementSession>;
    openSender?(from: EntityRef, source?: EntityRef): Promise<ResendSender>;

    /** Resend or delete many messages. The safety guard adds this to every provider. */
    runBulk?(request: BulkRequest, hooks?: BulkHooks): Promise<BulkReport>;

    /** Lets the broker move every dead letter back to its source (SQS). */
    startRedrive?(ref: EntityRef, options?: { maxPerSecond?: number }): Promise<RedriveTask>;
}

export interface BindingInfo {
    destination: string;
    destinationType: 'queue' | 'exchange';
    routingKey: string;
    arguments?: Record<string, unknown>;
}

export interface ProviderCapabilities {
    /** What browsing does to messages. */
    browse: 'safe' | 'requeues' | 'hides';
    deadLetters: boolean;
    resend: boolean;
    redrive: boolean;
}

export interface EntityRef {
    kind: 'queue' | 'subscription';
    name: string;
    topicName?: string;
    /** Service Bus keeps dead letters in a subqueue. Other brokers use a normal queue. */
    subQueue?: 'deadLetter';
}

export interface EntityCounts {
    active: number;
    deadLetter?: number;
    /** Service Bus scheduled, SQS delayed. */
    scheduled?: number;
    /** RabbitMQ unacknowledged, SQS not visible. */
    inFlight?: number;
    approximate?: boolean;
}

export interface BrowsePageOptions {
    limit: number;
    cursor?: string;
}

export interface BrowsePage {
    messages: Message[];
    /** Left out on the last page. */
    nextCursor?: string;
    warnings?: string[];
}

export interface DeadLetterInfo {
    reason?: string;
    description?: string;
    deliveryCount?: number;
    deadLetteredAt?: Date;
    source?: EntityRef;
    /** Newest first. */
    history?: Array<{ queue: string; reason: string; count: number; time?: Date }>;
}

export interface HeldMessage {
    key: string;
    message: Message;
    /** The broker library's own message. */
    raw: unknown;
}

export interface SettlementOptions {
    keys?: string[];
    /** Without keys: how many messages will be taken. */
    limit?: number;
}

export interface SettlementSession {
    /** An empty array means nothing is left. */
    receive(max: number): Promise<HeldMessage[]>;
    /** Resolves once the broker has removed the message. */
    remove(held: HeldMessage): Promise<void>;
    isConnected(): boolean;
    keepAliveMs?: number;
    keepAlive?(): Promise<void>;
    /** Why selected messages were not found, if there is more to say than "gone". */
    missingReason?(key: string): string | undefined;
    /** Returns everything that was not removed. */
    close(): Promise<void>;
}

/** Changes made to one message before it is resent. */
export interface MessageEdits {
    body?: string;
    /** Headers, application properties or attributes to set. Null removes one. */
    headers?: Record<string, string | number | boolean | null>;
}

export interface ResendSender {
    /** How many sends may run at once. 1 keeps the order. */
    concurrency: number;
    /** Resolves only when the broker has confirmed that it stored the message. */
    send(held: HeldMessage, edits?: MessageEdits): Promise<void>;
    close(): Promise<void>;
}

export interface ResendPreview {
    targets: Array<{ name: string; count: number }>;
    warnings: string[];
}

export interface BulkRequest {
    action: 'resend' | 'delete';
    from: EntityRef;
    /** The queue the user came from, used when a message does not name its source. */
    source?: EntityRef;
    /** Keys of the selected messages. Left out means the first messages up to limit. */
    keys?: string[];
    limit?: number;
    removeOriginal?: boolean;
    edits?: MessageEdits;
    /** Goes to the audit log. */
    note?: string;
}

export interface BulkHooks {
    signal?: AbortSignal;
    onProgress?(finished: number, total: number): void;
}

export interface BulkFailure {
    id: string;
    reason: string;
}

export interface BulkReport {
    action: 'resend' | 'delete';
    from: EntityRef;
    ok: number;
    failed: BulkFailure[];
    /** Resent, but the original could not be removed. These also count as ok. */
    notRemoved: BulkFailure[];
    skipped: BulkFailure[];
    cancelled: boolean;
    connectionLost: boolean;
    originalsRemoved: boolean;
    startedAt: string;
    finishedAt: string;
}

export interface RedriveTask {
    /** A task that is not running any more is done, cancelled or failed. */
    status(): Promise<{ running: boolean; moved: number; total?: number; failure?: string }>;
    cancel(): Promise<void>;
}

/**
 * Information about a queue
 */
export interface QueueInfo {
    name: string;
    depth?: number;
    type?: string;
    description?: string;
    counts?: EntityCounts;
    /** Where this queue's dead letters are. */
    deadLetters?: Array<{ ref: EntityRef; count?: number; sharedBy: string[] }>;
    /** Set if dead letters are being lost. */
    deadLetterWarning?: string;
    /** Set on a dead-letter queue: the queues that send to it. */
    deadLetterOf?: string[];
    /** IBM MQ only. */
    queueKind?: 'local' | 'remote' | 'alias' | 'model' | 'cluster';
    remote?: { queue: string; queueManager: string; xmitQueue?: string };
    aliasTarget?: string;
    isTransmission?: boolean;
    /** Why the details are missing, such as a reason code. */
    unreadable?: string;
}

/**
 * Information about a topic
 */
export interface TopicInfo {
    name: string;
    topicString: string;
    type?: string;
    description?: string;
    status?: string;
    subscriptionCount?: number;
}

/**
 * Information about a subscription (for ASB topics)
 */
export interface SubscriptionInfo {
    name: string;
    topicName: string;
    messageCount?: number;
    deadLetterMessageCount?: number;
    status?: string;
    description?: string;
    rules?: SubscriptionRule[];
}

/**
 * Information about a subscription rule/filter
 */
export interface SubscriptionRule {
    name: string;
    filterType: 'sql' | 'correlation' | 'true';
    filter?: string;
    action?: string;
}

/**
 * Information about a channel
 */
export interface ChannelInfo {
    name: string;
    type?: string;
    connectionName?: string;
    status?: ChannelStatus;
    description?: string;
}

/**
 * Channel status enum
 */
export enum ChannelStatus {
    INACTIVE = 'Inactive',
    RUNNING = 'Running',
    STARTING = 'Starting',
    STOPPING = 'Stopping',
    RETRYING = 'Retrying',
    STOPPED = 'Stopped',
    UNKNOWN = 'Unknown'
}

/**
 * Options for browsing messages
 */
export interface BrowseOptions {
    limit?: number;
    startPosition?: number;
    filter?: {
        messageId?: string;    // Message ID in hex format
        correlationId?: string; // Correlation ID in hex format
        [key: string]: any;    // Other filter criteria
    };
}

/**
 * Represents a message in a queue
 */
export interface Message {
    /** Shown to the user. Not always unique. */
    id: string;
    /** Identifies exactly this message for delete. Use id if it is not set. */
    key?: string;
    correlationId?: string;
    timestamp?: Date;
    payload: string | Buffer;
    properties: MessageProperties;
    sizeBytes?: number;
    deadLetter?: DeadLetterInfo;
}

/**
 * Properties of a message
 */
export interface MessageProperties {
    [key: string]: any;
}

/**
 * Properties of a queue
 */
export interface QueueProperties {
    name: string;
    depth?: number;
    maxDepth?: number;
    description?: string;
    creationTime?: Date;
    [key: string]: any;
}

/**
 * Properties of a topic
 */
export interface TopicProperties {
    name: string;
    topicString: string;
    description?: string;
    creationTime?: Date;
    type?: string;
    status?: string;
    publishCount?: number;
    subscriptionCount?: number;
    [key: string]: any;
}

/**
 * Properties of a channel
 */
export interface ChannelProperties {
    name: string;
    type?: string;
    connectionName?: string;
    status?: ChannelStatus;
    description?: string;
    maxMessageLength?: number;
    heartbeatInterval?: number;
    batchSize?: number;
    creationTime?: Date;
    lastStartTime?: Date;
    lastUsedTime?: Date;
    [key: string]: any;
}
