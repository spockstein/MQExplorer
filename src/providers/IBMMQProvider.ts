// Lazy import for IBM MQ to avoid hard dependency
let mq: any = null;
let mqLoadAttempted: boolean = false;
let mqIsRealLibrary: boolean = false;

// Initialize mq with comprehensive mock object to prevent compilation errors
// This mock is only for TypeScript compilation - it will be replaced with real library at runtime
const mockMQC = new Proxy({}, {
    get: () => 0 // Return 0 for any MQC constant access
});

const mockMQ = {
    MQC: mockMQC,
    MQMD: class { constructor() { Object.assign(this, {}); } },
    MQPMO: class { constructor() { Object.assign(this, {}); } },
    MQGMO: class { constructor() { Object.assign(this, {}); } },
    MQOD: class { constructor() { Object.assign(this, {}); } },
    MQCNO: class { constructor() { Object.assign(this, {}); } },
    MQCD: class { constructor() { Object.assign(this, {}); } },
    MQCSP: class { constructor() { Object.assign(this, {}); } },
    MQAttr: class { constructor() { Object.assign(this, arguments[0] || {}); } },
    MQObject: class {},
    Connx: () => {},
    Disc: () => {},
    Open: () => {},
    Close: () => {},
    Put: () => {},
    Get: () => {},
    GetSync: () => 0,
    Inq: () => {},
    Cmit: () => {},
    Back: () => {}
};

// Set initial value to mock for compilation
mq = mockMQ;

import { IMQProvider, QueueInfo, BrowseOptions, Message, MessageProperties, QueueProperties, TopicInfo, TopicProperties, ChannelInfo, ChannelProperties, ChannelStatus } from './IMQProvider';
import { IBMMQConnectionProfile } from '../models/connectionProfile';
import * as vscode from 'vscode';
import { assertAllDeleted, DeleteFailure, NOT_FOUND } from '../core/deleteResult';
import { buildQueueInquiry, parsePcf, PCF, PcfMessage, PcfValue } from '../core/pcf';
import { describeMqQueue, fillTransmissionQueues, toQueueInfo } from '../core/mqQueue';
import { decodeMqText, parseTransmissionHeader, skipMqHeaders } from '../core/xqh';
import { ConnectionManager } from '../services/connectionManager';

/** Reason codes that mean the connection is gone. */
const CONNECTION_LOST = new Set([2009, 2018, 2161, 2162, 2202, 2203]);
const NOT_AUTHORIZED = 2035;
const NO_MESSAGE = 2033;
const TRUNCATED = 2079;
/** Longer messages are cut short when browsing. */
const MAX_BROWSE_BYTES = 4 * 1024 * 1024;
const REPLY_WAIT_MS = 5000;
const REPLY_PREFIX = 'MQEXPLORER.';

/**
 * IBM MQ Provider implementation with PCF-enhanced operations
 * Implements Tasks 1.4 (Message Browsing), 1.5 (Message Putting), 1.6 (Queue Operations)
 */
export class IBMMQProvider implements IMQProvider {
    private connectionHandle: any | null = null;
    private connectionParams: IBMMQConnectionProfile['connectionParams'] | null = null;
    private outputChannel: vscode.OutputChannel;
    private connectionManager: ConnectionManager | null = null;

    constructor() {
        this.outputChannel = vscode.window.createOutputChannel('MQExplorer: IBM MQ');
    }

    /**
     * Lazy load IBM MQ library to avoid hard dependency
     */
    private async loadIBMMQLibrary(): Promise<any> {
        // Only attempt to load once
        if (!mqLoadAttempted) {
            mqLoadAttempted = true;
            try {
                const realMQ = require('ibmmq');
                // Verify it's the real library by checking if MQCNO is a proper constructor
                if (realMQ && typeof realMQ.MQCNO === 'function') {
                    mq = realMQ;
                    mqIsRealLibrary = true;
                    this.log('✅ IBM MQ library loaded successfully');
                } else {
                    throw new Error('IBM MQ library loaded but appears invalid');
                }
            } catch (error) {
                mqIsRealLibrary = false;
                const errorMessage = `IBM MQ library not available: ${(error as Error).message}`;
                this.log(`❌ ${errorMessage}`, true);
                throw new Error(`${errorMessage}\n\nTo use IBM MQ functionality, please install the IBM MQ client libraries:\n1. Download IBM MQ client from IBM website\n2. Install the client libraries\n3. Restart VS Code\n\nAlternatively, you can use other messaging providers like RabbitMQ, Kafka, Azure Service Bus, or AWS SQS.`);
            }
        }

        // If we have the real library, return it
        if (mqIsRealLibrary) {
            return mq;
        }

        // Otherwise throw error
        throw new Error('IBM MQ library not available. Please install IBM MQ client libraries.');
    }

    /**
     * Get IBM MQ library (synchronous version for cases where we know it's already loaded)
     */
    private getMQLibrary(): any {
        if (!mqIsRealLibrary) {
            throw new Error('IBM MQ library not loaded. Call loadIBMMQLibrary() first.');
        }
        return mq;
    }

    setConnectionManager(connectionManager: ConnectionManager): void {
        this.connectionManager = connectionManager;
    }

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

    async connect(connectionParams: IBMMQConnectionProfile['connectionParams'], context?: vscode.ExtensionContext): Promise<void> {
        try {
            this.log(`🔗 Connecting to queue manager ${connectionParams.queueManager} at ${connectionParams.host}:${connectionParams.port}`);

            // Lazy load IBM MQ library
            const mqLib = await this.loadIBMMQLibrary();

            this.connectionParams = connectionParams;

            const mqConnOpts: any = new mqLib.MQCNO();
            mqConnOpts.Options = mqLib.MQC.MQCNO_CLIENT_BINDING;

            const mqCd: any = new mqLib.MQCD();
            mqCd.ConnectionName = `${connectionParams.host}(${connectionParams.port})`;
            mqCd.ChannelName = connectionParams.channel;
            mqConnOpts.ClientConn = mqCd;

            if (connectionParams.username && connectionParams.password) {
                const mqCsp: any = new mqLib.MQCSP();
                mqCsp.UserId = connectionParams.username;
                mqCsp.Password = connectionParams.password;
                mqConnOpts.SecurityParms = mqCsp;
            }

            this.connectionHandle = await new Promise<any>((resolve, reject) => {
                const callback = function(err: any, qmgr: any) {
                    if (err) {
                        reject(new Error(`Error connecting to queue manager: ${err.message}`));
                    } else {
                        resolve(qmgr);
                    }
                };

                // @ts-ignore - IBM MQ types are incorrect
                mqLib.Connx(connectionParams.queueManager, mqConnOpts, callback);
            });

            this.log(`✅ Connected to queue manager ${connectionParams.queueManager}`);
        } catch (error) {
            this.log(`❌ Error connecting to queue manager: ${(error as Error).message}`, true);
            throw error;
        }
    }

    async disconnect(): Promise<void> {
        try {
            if (this.connectionHandle) {
                this.log('🔌 Disconnecting from queue manager');

                await new Promise<void>((resolve, reject) => {
                    const callback = function(err: any) {
                        if (err) {
                            reject(new Error(`Error disconnecting from queue manager: ${err.message}`));
                        } else {
                            resolve();
                        }
                    };

                    // @ts-ignore - IBM MQ types are incorrect
                    // Ensure IBM MQ library is loaded (it should be since we're connected)
                    if (mq) {
                        mq.Disc(this.connectionHandle, callback);
                    } else {
                        reject(new Error('IBM MQ library not available'));
                    }
                });

                this.connectionHandle = null;
                this.connectionParams = null;
                this.log('✅ Disconnected from queue manager');
            }
        } catch (error) {
            this.log(`❌ Error disconnecting from queue manager: ${(error as Error).message}`, true);
            throw error;
        }
    }

    isConnected(): boolean {
        return this.connectionHandle !== null;
    }

    /**
     * List queues of every type. A queue whose details cannot be read is listed with
     * the reason, never left out.
     */
    async listQueues(filter?: string): Promise<QueueInfo[]> {
        this.requireConnection();
        try {
            const known = this.connectionParams?.knownQueues ?? [];
            const queues: QueueInfo[] = [];
            if (known.length > 0) {
                for (const name of known) {
                    queues.push(await this.describeQueue(name));
                }
            } else {
                queues.push(...await this.inquireAllQueues());
            }
            fillTransmissionQueues(queues);

            const wanted = filter?.toLowerCase();
            return queues
                .filter(queue => !wanted || queue.name.toLowerCase().includes(wanted))
                .sort((a, b) => a.name.localeCompare(b.name));
        } catch (error) {
            this.log(`Error listing queues: ${(error as Error).message}`, true);
            if ((error as any).mqrc === NOT_AUTHORIZED) {
                throw new Error('This user may not list queues. Ask for access to SYSTEM.ADMIN.COMMAND.QUEUE and ' +
                    'SYSTEM.DEFAULT.MODEL.QUEUE, or enter the queue names under Known Queues in the connection profile.');
            }
            throw error;
        }
    }

    /**
     * Browse without changing the queue. Opens for browse only, so it also works
     * while a channel holds a transmission queue for exclusive input.
     */
    async browseMessages(queueName: string, options?: BrowseOptions): Promise<Message[]> {
        this.requireConnection();
        const limit = options?.limit || 10;
        const skip = options?.startPosition || 0;
        const messages: Message[] = [];
        const { hObj } = await this.openQueue(queueName, mq.MQC.MQOO_BROWSE | mq.MQC.MQOO_FAIL_IF_QUIESCING);

        try {
            const buffer = Buffer.alloc(MAX_BROWSE_BYTES);
            for (let i = 0; i < skip + limit; i++) {
                const mqmd = new mq.MQMD();
                const gmo = new mq.MQGMO();
                gmo.Options = (i === 0 ? mq.MQC.MQGMO_BROWSE_FIRST : mq.MQC.MQGMO_BROWSE_NEXT) |
                    mq.MQC.MQGMO_NO_WAIT | mq.MQC.MQGMO_FAIL_IF_QUIESCING | mq.MQC.MQGMO_ACCEPT_TRUNCATED_MSG;
                gmo.MatchOptions = mq.MQC.MQMO_NONE;

                // A skipped message needs no body
                const target = i < skip ? buffer.subarray(0, 1) : buffer;
                const read = this.getMessage(hObj, mqmd, gmo, target);
                if (!read) {
                    break;
                }
                if (i >= skip) {
                    messages.push(this.toMessage(mqmd, Buffer.from(buffer.subarray(0, read.length)), read.truncated));
                }
                if (i % 100 === 99) {
                    // Each get blocks, so let the rest of the extension run
                    await new Promise(resolve => setImmediate(resolve));
                }
            }
        } finally {
            await this.closeObject(hObj, queueName).catch(() => undefined);
        }
        this.log(`Browsed ${messages.length} messages in queue: ${queueName}`);
        return messages;
    }

    private toMessage(mqmd: any, data: Buffer, truncated: boolean): Message {
        const messageId = mqmd.MsgId.toString('hex').toUpperCase();
        const correlationId = mqmd.CorrelId.toString('hex').toUpperCase();
        const format = String(mqmd.Format ?? '').trim();
        const header = format === 'MQXMIT' ? parseTransmissionHeader(data) : undefined;

        const properties: MessageProperties = {
            format,
            persistence: mqmd.Persistence,
            priority: mqmd.Priority,
            messageId,
            replyToQueue: String(mqmd.ReplyToQ ?? '').trim(),
            replyToQueueManager: String(mqmd.ReplyToQMgr ?? '').trim(),
            putDate: mqmd.PutDate,
            putTime: mqmd.PutTime,
            encoding: mqmd.Encoding,
            codedCharSetId: mqmd.CodedCharSetId,
            ...(truncated ? { truncated: `only the first ${MAX_BROWSE_BYTES} bytes are shown` } : {})
        };
        if (header) {
            properties.targetQueue = header.targetQueue;
            properties.targetQueueManager = header.targetQueueManager;
            properties.original = header.original;
        }
        const inner = header
            ? skipMqHeaders(header.body, header.original.format, header.original.codedCharSetId)
            : skipMqHeaders(data, format, mqmd.CodedCharSetId);
        Object.assign(properties, inner.headers);
        const payload = header || inner.format === 'MQSTR' ? decodeMqText(inner.body, inner.codedCharSetId) : inner.body.toString('utf8');

        return {
            id: messageId,
            key: `${messageId}:${correlationId}`,
            correlationId: /^0*$/.test(correlationId) ? '' : correlationId,
            timestamp: this.convertMQMDTimestamp(mqmd.PutDate, mqmd.PutTime),
            payload,
            properties
        };
    }

    /** One get. Returns undefined if there is no message. */
    private getMessage(hObj: any, mqmd: any, gmo: any, buffer: Buffer): { length: number; truncated: boolean } | undefined {
        try {
            const length = mq.GetSync(hObj, mqmd, gmo, buffer) as unknown as number;
            return { length: Math.min(length, buffer.length), truncated: false };
        } catch (error) {
            const mqrc = (error as any).mqrc;
            if (mqrc === NO_MESSAGE) {
                return undefined;
            }
            if (mqrc === TRUNCATED) {
                return { length: buffer.length, truncated: true };
            }
            throw this.mqError('Reading a message failed', error);
        }
    }

    /**
     * TASK 1.5: Message Putting (IBM MQ)
     * Full implementation with MQMD properties support
     */
    async putMessage(queueName: string, payload: string | Buffer, properties?: MessageProperties): Promise<void> {
        if (!this.isConnected()) {
            throw new Error('Not connected to Queue Manager');
        }

        // Ensure IBM MQ library is loaded
        const mqLib = this.getMQLibrary();

        try {
            this.log(`📤 Putting message to queue: ${queueName}`);

            // Open queue for output
            const mqOd = new mqLib.MQOD();
            mqOd.ObjectName = queueName;
            mqOd.ObjectType = mqLib.MQC.MQOT_Q;

            const openOptions = mqLib.MQC.MQOO_OUTPUT | mqLib.MQC.MQOO_FAIL_IF_QUIESCING;

            const hObj = await new Promise<any>((resolve, reject) => {
                // @ts-ignore - IBM MQ types are incorrect
                mqLib.Open(this.connectionHandle!, mqOd, openOptions, (err: any, obj: any) => {
                    if (err) {
                        reject(this.mqError(`Cannot open ${queueName} to send`, err));
                    } else {
                        resolve(obj);
                    }
                });
            });

            try {
                // Set up message descriptor
                const mqMd = new mqLib.MQMD();
                mqMd.Format = properties?.format || mqLib.MQC.MQFMT_STRING;
                mqMd.Persistence = properties?.persistence || mqLib.MQC.MQPER_PERSISTENT;
                mqMd.Priority = properties?.priority ?? 5;

                if (properties?.correlationId) {
                    mqMd.CorrelId = this.toCorrelationId(properties.correlationId);
                }
                if (properties?.replyToQueue) {
                    mqMd.ReplyToQ = properties.replyToQueue;
                }
                if (properties?.replyToQueueManager) {
                    mqMd.ReplyToQMgr = properties.replyToQueueManager;
                }

                // Set up put message options
                const mqPmo = new mq.MQPMO();
                // Try with syncpoint first to ensure message is committed
                mqPmo.Options = mq.MQC.MQPMO_SYNCPOINT | mq.MQC.MQPMO_NEW_MSG_ID |
                    (properties?.correlationId ? 0 : mq.MQC.MQPMO_NEW_CORREL_ID);

                // Convert payload to buffer if needed
                const messageBuffer = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload;

                this.log(`📤 Putting message (${messageBuffer.length} bytes)`);

                // Put the message
                await new Promise<void>((resolve, reject) => {
                    // @ts-ignore - IBM MQ types are incorrect
                    mq.Put(hObj, mqMd, mqPmo, messageBuffer, function(err: any) {
                        if (err) {
                            reject(new Error(`Error putting message: ${err.message}`));
                        } else {
                            resolve();
                        }
                    });
                });

                this.log(`✅ Successfully put message to queue: ${queueName}`);

                // Commit the transaction since we used MQPMO_SYNCPOINT
                this.log(`🔄 Committing transaction...`);
                await new Promise<void>((resolve, reject) => {
                    // @ts-ignore - IBM MQ types are incorrect
                    mq.Cmit(this.connectionHandle!, function(err: any) {
                        if (err) {
                            reject(new Error(`Error committing transaction: ${err.message}`));
                        } else {
                            resolve();
                        }
                    });
                });
                this.log(`✅ Transaction committed successfully`);

                // Emit queue updated event for UI refresh
                this.connectionManager?.emit('queueUpdated', queueName);
            } finally {
                // Close the queue
                await new Promise<void>((resolve) => {
                    // @ts-ignore - IBM MQ types are incorrect
                    mq.Close(hObj, 0, function(err: any) {
                        if (err) {
                            console.error(`Warning: Error closing queue after put: ${err.message}`);
                        }
                        resolve();
                    });
                });
            }
        } catch (error) {
            this.log(`❌ Error putting message: ${(error as Error).message}`, true);

            // Rollback transaction if there was an error
            try {
                this.log(`🔄 Rolling back transaction due to error...`);
                await new Promise<void>((resolve) => {
                    // @ts-ignore - IBM MQ types are incorrect
                    mq.Back(this.connectionHandle!, function(err: any) {
                        if (err) {
                            console.error(`Warning: Error rolling back transaction: ${err.message}`);
                        }
                        resolve();
                    });
                });
                this.log(`✅ Transaction rolled back`);
            } catch (rollbackError) {
                this.log(`⚠️ Error during rollback: ${(rollbackError as Error).message}`);
            }

            throw error;
        }
    }

    /**
     * TASK 1.6: Basic Queue Operations - Clear Queue
     */
    async clearQueue(queueName: string): Promise<void> {
        if (!this.isConnected()) {
            throw new Error('Not connected to Queue Manager');
        }

        try {
            this.log(`🧹 Clearing queue: ${queueName}`);

            await this.refuseTransmissionQueue(queueName);
            const { hObj } = await this.openQueue(queueName, mq.MQC.MQOO_INPUT_AS_Q_DEF | mq.MQC.MQOO_FAIL_IF_QUIESCING);

            try {
                let messagesCleared = 0;
                while (this.removeMessage(hObj, new mq.MQMD(), mq.MQC.MQMO_NONE)) {
                    messagesCleared++;
                    if (messagesCleared % 100 === 0) {
                        // Each get blocks, so let the rest of the extension run
                        await new Promise(resolve => setImmediate(resolve));
                    }
                }

                this.log(`✅ Cleared ${messagesCleared} messages from queue: ${queueName}`);

                // Emit queue updated event for UI refresh
                if (this.connectionManager) {
                    this.connectionManager.emit('queueUpdated', queueName);
                }
            } finally {
                // Close the queue
                await new Promise<void>((resolve) => {
                    // @ts-ignore - IBM MQ types are incorrect
                    mq.Close(hObj, 0, function(err: any) {
                        if (err) {
                            console.error(`Warning: Error closing queue after clear: ${err.message}`);
                        }
                        resolve();
                    });
                });
            }
        } catch (error) {
            this.log(`❌ Error clearing queue: ${(error as Error).message}`, true);
            throw error;
        }
    }

    /**
     * Delete a specific message from a queue using destructive get (FIXED implementation)
     */
    async deleteMessage(queueName: string, messageId: string): Promise<void> {
        await this.deleteMessages(queueName, [messageId]);
    }

    /**
     * Delete messages by message ID and correlation ID. A message that is gone is
     * reported; no other message is touched.
     */
    async deleteMessages(queueName: string, messageIds: string[]): Promise<void> {
        if (!this.isConnected()) {
            throw new Error('Not connected to Queue Manager');
        }

        this.log(`Deleting ${messageIds.length} messages from queue: ${queueName}`);

        await this.refuseTransmissionQueue(queueName);
        const failures: DeleteFailure[] = [];
        let deleted = 0;
        const openedQ = await this.openQueue(queueName, mq.MQC.MQOO_INPUT_SHARED | mq.MQC.MQOO_FAIL_IF_QUIESCING);

        try {
            for (const messageId of new Set(messageIds)) {
                try {
                    if (this.deleteByKey(openedQ.hObj, messageId)) {
                        deleted++;
                    } else {
                        failures.push({ messageId, reason: NOT_FOUND });
                    }
                } catch (error) {
                    failures.push({ messageId, reason: (error as Error).message });
                }
            }
        } finally {
            try {
                await this.closeObject(openedQ.hObj, queueName);
            } catch (closeErr) {
                this.log(`Error closing queue ${queueName} after delete: ${(closeErr as Error).message}`);
            }
        }

        this.log(`Deleted ${deleted} of ${messageIds.length} messages from queue: ${queueName}`);

        // Emit queue updated event for UI refresh if any messages were deleted
        if (deleted > 0 && this.connectionManager) {
            this.connectionManager.emit('queueUpdated', queueName);
        }

        assertAllDeleted(deleted, failures);
    }

    /**
     * Remove the one message that matches a key from browseMessages
     * @returns false if no message matches
     */
    private deleteByKey(hObj: mq.MQObject, key: string): boolean {
        const match = /^([0-9A-F]{48}):([0-9A-F]{48})$/.exec(key);
        if (!match) {
            throw new Error('message has no usable message ID');
        }

        const mqmd = new mq.MQMD();
        mqmd.MsgId = Buffer.from(match[1], 'hex');
        mqmd.CorrelId = Buffer.from(match[2], 'hex');

        return this.removeMessage(hObj, mqmd, mq.MQC.MQMO_MATCH_MSG_ID | mq.MQC.MQMO_MATCH_CORREL_ID);
    }

    /**
     * Remove the next message that matches. Returns false when there is none.
     */
    private removeMessage(hObj: mq.MQObject, mqmd: mq.MQMD, matchOptions: number): boolean {
        const gmo = new mq.MQGMO();
        gmo.Options = mq.MQC.MQGMO_NO_SYNCPOINT | mq.MQC.MQGMO_NO_WAIT |
            mq.MQC.MQGMO_FAIL_IF_QUIESCING | mq.MQC.MQGMO_ACCEPT_TRUNCATED_MSG;
        gmo.MatchOptions = matchOptions;

        try {
            // The body is not needed, so a tiny buffer is enough
            // @ts-ignore - IBM MQ types are incorrect
            mq.GetSync(hObj, mqmd, gmo, Buffer.alloc(1));
            return true;
        } catch (error) {
            const mqrc = (error as any).mqrc;
            if (mqrc === 2079) { // MQRC_TRUNCATED_MSG_ACCEPTED: removed, body cut short
                return true;
            }
            if (mqrc === 2033) { // MQRC_NO_MSG_AVAILABLE
                return false;
            }
            throw error;
        }
    }

    async getQueueProperties(queueName: string): Promise<QueueProperties> {
        this.requireConnection();
        const values = await this.inquireQueue(queueName);
        const queue = toQueueInfo(values);
        const local = queue.queueKind === 'local';
        return {
            name: queueName,
            type: queue.type,
            description: queue.description,
            ...(local ? {
                depth: queue.depth,
                maxDepth: values.get(PCF.IA_MAX_Q_DEPTH) as number,
                usage: queue.isTransmission ? 'Transmission' : 'Normal'
            } : {}),
            ...(queue.remote ? {
                remoteQueue: queue.remote.queue,
                remoteQueueManager: queue.remote.queueManager,
                transmissionQueue: queue.remote.xmitQueue ?? 'default'
            } : {}),
            ...(queue.aliasTarget ? { targetQueue: queue.aliasTarget } : {}),
            defaultPersistence: values.get(PCF.IA_DEF_PERSISTENCE) === 1 ? 'Persistent' : 'Not persistent',
            defaultPriority: values.get(PCF.IA_DEF_PRIORITY)
        };
    }

    async getQueueDepth(queueName: string): Promise<number> {
        this.requireConnection();
        const queue = toQueueInfo(await this.inquireQueue(queueName));
        if (queue.depth === undefined) {
            throw new Error(`${queueName} has no depth, because it is ${describeMqQueue(queue)}`);
        }
        return queue.depth;
    }

    /** Messages on a transmission queue belong to a channel, so they are never removed here. */
    private async refuseTransmissionQueue(queueName: string): Promise<void> {
        let queue: QueueInfo;
        try {
            queue = toQueueInfo(await this.inquireQueue(queueName));
        } catch (error) {
            if ((error as any).mqrc === NOT_AUTHORIZED) {
                return; // Removing messages needs no right to inquire
            }
            throw error;
        }
        if (queue.isTransmission) {
            throw new Error(`${queueName} is a transmission queue. Its messages are on their way to another queue manager, so MQ Explorer does not delete them.`);
        }
    }

    private requireConnection(): void {
        if (!this.isConnected()) {
            throw new Error('Not connected to Queue Manager');
        }
    }

    /** IBM MQ's error with a readable message. Marks the connection as gone if it is. */
    private mqError(what: string, error: any): Error {
        const mqrc = error?.mqrc;
        let reason = `${error?.message ?? error}`;
        if (CONNECTION_LOST.has(mqrc)) {
            this.connectionHandle = null;
            reason = 'Connection to the queue manager has been lost. Disconnect and connect again';
        } else if (mqrc === NOT_AUTHORIZED) {
            reason = 'this user is not authorised';
        } else if (mqrc === 2045) {
            reason = 'IBM MQ does not allow this on a remote queue. Browse its transmission queue, or open the target queue on its own queue manager';
        } else if (mqrc === 2085) {
            reason = 'the queue does not exist';
        }
        return Object.assign(new Error(`${what}: ${reason}${mqrc ? ` (reason ${mqrc})` : ''}`), { mqcc: error?.mqcc, mqrc });
    }

    /** Correlation IDs are 24 bytes: either given as hex, or as text that is padded. */
    private toCorrelationId(value: string): Buffer {
        const bytes = /^[0-9a-f]{48}$/i.test(value) ? Buffer.from(value, 'hex') : Buffer.from(value, 'utf8');
        const id = Buffer.alloc(24);
        bytes.copy(id);
        return id;
    }

    private openQueue(queueName: string, openOptions: number): Promise<{ hObj: any; name: string }> {
        return new Promise((resolve, reject) => {
            const od = new mq.MQOD();
            od.ObjectName = queueName;
            od.ObjectType = mq.MQC.MQOT_Q;
            mq.Open(this.connectionHandle!, od, openOptions, (err: any, hObj: any) => {
                if (err) {
                    reject(this.mqError(`Cannot open ${queueName}`, err));
                } else {
                    resolve({ hObj, name: queueName });
                }
            });
        });
    }

    /**
     * Close an MQ object - from reference implementation
     */
    private async closeObject(hObj: mq.MQObject, objectNameHint: string = "object"): Promise<void> {
        return new Promise((resolve, reject) => {
            // @ts-ignore - IBM MQ types are incorrect
            mq.Close(hObj, 0, (err: any) => {
                if (err) {
                    this.log(`⚠️ Close ${objectNameHint} failed: MQCC=${err.mqcc}, MQRC=${err.mqrc}, Message=${err.message}`);
                    reject(new Error(`Close ${objectNameHint} failed: MQCC=${err.mqcc}, MQRC=${err.mqrc}, Message=${err.message}`));
                } else {
                    this.log(`✅ ${objectNameHint} closed successfully`);
                    resolve();
                }
            });
        });
    }

    /**
     * Convert IBM MQ MQMD PutDate and PutTime to JavaScript Date
     * MQMD.PutDate format: YYYYMMDD (e.g., 20241206)
     * MQMD.PutTime format: HHMMSSTH (e.g., 15301234 = 15:30:12.34)
     */
    private convertMQMDTimestamp(putDate: string, putTime: string): Date {
        try {
            // Handle empty or invalid dates
            if (!putDate || !putTime || putDate === '        ' || putTime === '        ') {
                this.log(`⚠️ Invalid MQMD timestamp data: PutDate='${putDate}', PutTime='${putTime}', using current time`);
                return new Date();
            }

            // Parse date: YYYYMMDD
            const dateStr = putDate.trim();
            if (dateStr.length !== 8) {
                this.log(`⚠️ Invalid PutDate format: '${dateStr}', expected YYYYMMDD`);
                return new Date();
            }

            const year = parseInt(dateStr.substring(0, 4), 10);
            const month = parseInt(dateStr.substring(4, 6), 10) - 1; // JavaScript months are 0-based
            const day = parseInt(dateStr.substring(6, 8), 10);

            // Parse time: HHMMSSTH (where T is tenths, H is hundredths)
            const timeStr = putTime.trim();
            if (timeStr.length !== 8) {
                this.log(`⚠️ Invalid PutTime format: '${timeStr}', expected HHMMSSTH`);
                return new Date();
            }

            const hours = parseInt(timeStr.substring(0, 2), 10);
            const minutes = parseInt(timeStr.substring(2, 4), 10);
            const seconds = parseInt(timeStr.substring(4, 6), 10);
            const tenths = parseInt(timeStr.substring(6, 7), 10);
            const hundredths = parseInt(timeStr.substring(7, 8), 10);

            // Convert tenths and hundredths to milliseconds
            const milliseconds = (tenths * 100) + (hundredths * 10);

            // Create the date object
            const timestamp = new Date(year, month, day, hours, minutes, seconds, milliseconds);

            // Validate the created date
            if (isNaN(timestamp.getTime())) {
                this.log(`⚠️ Invalid timestamp created from PutDate='${putDate}', PutTime='${putTime}', using current time`);
                return new Date();
            }

            this.log(`📅 Converted MQMD timestamp: ${putDate} ${putTime} -> ${timestamp.toISOString()}`);
            return timestamp;

        } catch (error) {
            this.log(`❌ Error converting MQMD timestamp: ${(error as Error).message}, using current time`);
            return new Date();
        }
    }



    // Remaining interface methods (placeholder implementations)
    async listTopics(filter?: string): Promise<TopicInfo[]> {
        this.log('List topics not implemented in this PCF-only version');
        return [];
    }

    async getTopicProperties(topicName: string): Promise<TopicProperties> {
        throw new Error('Topic properties not implemented in this PCF-only version');
    }

    async listChannels(filter?: string): Promise<ChannelInfo[]> {
        this.log('List channels not implemented in this PCF-only version');
        return [];
    }

    async getChannelProperties(channelName: string): Promise<ChannelProperties> {
        throw new Error('Channel properties not implemented in this PCF-only version');
    }

    async getChannelStatus(channelName: string): Promise<ChannelStatus> {
        throw new Error('Channel status not implemented in this PCF-only version');
    }



    /** Reads a queue by opening it, which needs no admin rights. */
    private async inquireQueue(queueName: string): Promise<Map<number, PcfValue>> {
        const { hObj } = await this.openQueue(queueName, mq.MQC.MQOO_INQUIRE | mq.MQC.MQOO_FAIL_IF_QUIESCING);
        try {
            const inquire = async (ids: number[]) => {
                const found = await new Promise<any[]>((resolve, reject) => {
                    mq.Inq(hObj, ids.map(id => new mq.MQAttr(id)), (err: any, attributes: any[]) =>
                        err ? reject(this.mqError(`Cannot read the attributes of ${queueName}`, err)) : resolve(attributes));
                });
                return found.map(a => [a.selector, a.value] as [number, PcfValue]);
            };

            // The type decides which attributes exist, and asking for others fails
            const values = new Map(await inquire([PCF.IA_Q_TYPE, PCF.CA_Q_NAME, PCF.CA_Q_DESC, PCF.IA_DEF_PERSISTENCE, PCF.IA_DEF_PRIORITY]));
            const type = values.get(PCF.IA_Q_TYPE);
            if (type === PCF.QT_LOCAL && String(values.get(PCF.CA_Q_NAME)).trim() !== queueName) {
                // Opening a model queue creates a temporary queue from it
                values.set(PCF.IA_Q_TYPE, PCF.QT_MODEL);
            } else {
                const more = type === PCF.QT_LOCAL ? [PCF.IA_CURRENT_Q_DEPTH, PCF.IA_MAX_Q_DEPTH, PCF.IA_USAGE]
                    : type === PCF.QT_REMOTE ? [PCF.CA_REMOTE_Q_NAME, PCF.CA_REMOTE_Q_MGR_NAME, PCF.CA_XMIT_Q_NAME]
                    : type === PCF.QT_ALIAS ? [PCF.CA_BASE_Q_NAME] : [];
                (more.length > 0 ? await inquire(more) : []).forEach(([id, value]) => values.set(id, value));
            }
            values.set(PCF.CA_Q_NAME, queueName);
            return values;
        } finally {
            await this.closeObject(hObj, queueName).catch(() => undefined);
        }
    }

    /** Like inquireQueue, but a queue that cannot be read is described by the reason. */
    private async describeQueue(name: string): Promise<QueueInfo> {
        try {
            return toQueueInfo(await this.inquireQueue(name));
        } catch (error) {
            if (!this.isConnected()) {
                throw error;
            }
            const mqrc = (error as any).mqrc;
            return { name, unreadable: mqrc === 2085 ? 'does not exist (reason 2085)' : mqrc === NOT_AUTHORIZED ? 'not authorised (reason 2035)' : `cannot be read (reason ${mqrc ?? 'unknown'})` };
        }
    }

    /** Asks the command server for every queue. Its own SYSTEM queues are left out. */
    private async inquireAllQueues(): Promise<QueueInfo[]> {
        const queues = new Map<string, QueueInfo>();
        for (const reply of await this.sendCommand(buildQueueInquiry(PCF.CMD_INQUIRE_Q, '*'))) {
            if (reply.compCode === 0 && reply.values.has(PCF.IA_Q_TYPE)) {
                const queue = toQueueInfo(reply.values);
                queues.set(queue.name, queue);
            }
        }
        // Names need fewer rights than details, so this finds the queues left out above
        for (const reply of await this.sendCommand(buildQueueInquiry(PCF.CMD_INQUIRE_Q_NAMES, '*'))) {
            for (const name of (reply.values.get(PCF.CACF_Q_NAMES) as string[] | undefined) ?? []) {
                if (!queues.has(name) && !name.startsWith('SYSTEM.') && !name.startsWith(REPLY_PREFIX)) {
                    queues.set(name, await this.describeQueue(name));
                }
            }
        }
        return [...queues.values()].filter(({ name }) => !name.startsWith('SYSTEM.') && !name.startsWith(REPLY_PREFIX));
    }

    /** Sends an admin command and collects its replies up to the last one. */
    private async sendCommand(command: Buffer): Promise<PcfMessage[]> {
        const output = mq.MQC.MQOO_OUTPUT | mq.MQC.MQOO_FAIL_IF_QUIESCING;
        const commandQueue = await this.openQueue('SYSTEM.ADMIN.COMMAND.QUEUE', output);
        let replyQueue: any;
        try {
            const od: any = new mq.MQOD();
            od.ObjectName = 'SYSTEM.DEFAULT.MODEL.QUEUE';
            od.DynamicQName = `${REPLY_PREFIX}*`;
            od.ObjectType = mq.MQC.MQOT_Q;
            replyQueue = await new Promise<any>((resolve, reject) =>
                mq.Open(this.connectionHandle!, od, mq.MQC.MQOO_INPUT_EXCLUSIVE, (err: any, hObj: any) =>
                    err ? reject(this.mqError('Cannot create a reply queue', err)) : resolve(hObj)));

            const mqmd: any = new mq.MQMD();
            mqmd.Format = mq.MQC.MQFMT_ADMIN;
            mqmd.MsgType = mq.MQC.MQMT_REQUEST;
            mqmd.Encoding = mq.MQC.MQENC_INTEGER_NORMAL; // the command is big-endian
            mqmd.ReplyToQ = od.ObjectName.trim();
            mqmd.Persistence = mq.MQC.MQPER_NOT_PERSISTENT;
            const pmo = new mq.MQPMO();
            pmo.Options = mq.MQC.MQPMO_NO_SYNCPOINT | mq.MQC.MQPMO_FAIL_IF_QUIESCING;
            await new Promise<void>((resolve, reject) =>
                mq.Put(commandQueue.hObj, mqmd, pmo, command, (err: any) =>
                    err ? reject(this.mqError('Cannot send a command to the queue manager', err)) : resolve()));

            return await this.readReplies(replyQueue);
        } finally {
            if (replyQueue) {
                await this.closeObject(replyQueue, 'reply queue').catch(() => undefined);
            }
            await this.closeObject(commandQueue.hObj, 'command queue').catch(() => undefined);
        }
    }

    private async readReplies(replyQueue: any): Promise<PcfMessage[]> {
        const buffer = Buffer.alloc(MAX_BROWSE_BYTES);
        const replies: PcfMessage[] = [];
        let deadline = Date.now() + REPLY_WAIT_MS;
        for (;;) {
            const gmo = new mq.MQGMO();
            gmo.Options = mq.MQC.MQGMO_NO_WAIT | mq.MQC.MQGMO_NO_SYNCPOINT | mq.MQC.MQGMO_CONVERT | mq.MQC.MQGMO_FAIL_IF_QUIESCING;
            const read = this.getMessage(replyQueue, new mq.MQMD(), gmo, buffer);
            if (read) {
                const reply = parsePcf(buffer.subarray(0, read.length));
                replies.push(reply);
                if (reply.last) {
                    return replies;
                }
                deadline = Date.now() + REPLY_WAIT_MS;
            } else if (Date.now() > deadline) {
                throw new Error('The queue manager did not answer. Check that its command server is running, or enter the queue names under Known Queues in the connection profile.');
            } else {
                // A get that waits would block the whole extension host
                await new Promise(resolve => setTimeout(resolve, 20));
            }
        }
    }
}
