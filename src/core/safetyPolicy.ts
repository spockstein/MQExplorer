import type { ConnectionProfile } from '../models/connectionProfile';

/**
 * What an operation does to the broker.
 * - browse: reads, but on some brokers changes the messages it reads
 * - destructive: removes one message
 * - bulkDestructive: removes many, so the queue name must be typed
 */
export type OperationClass = 'read' | 'browse' | 'write' | 'destructive' | 'bulkDestructive';

const OPERATIONS: Record<string, OperationClass> = {
    connect: 'read',
    disconnect: 'read',
    isConnected: 'read',
    listQueues: 'read',
    listTopics: 'read',
    listSubscriptions: 'read',
    listChannels: 'read',
    listBindings: 'read',
    getSubscriptionInfo: 'read',
    getQueueProperties: 'read',
    getTopicProperties: 'read',
    getChannelProperties: 'read',
    getChannelStatus: 'read',
    getQueueDepth: 'read',
    getCapabilities: 'read',
    getCounts: 'read',
    previewResend: 'read',
    browse: 'browse',
    browseMessages: 'browse',
    browseSubscriptionMessages: 'browse',
    putMessage: 'write',
    publishMessage: 'write',
    startChannel: 'write',
    stopChannel: 'write',
    deleteMessage: 'destructive',
    deleteMessages: 'bulkDestructive',
    clearQueue: 'bulkDestructive',
    startRedrive: 'write',
    bulkResend: 'write',
    bulkDelete: 'bulkDestructive'
};

/** Reading from these requeues (RabbitMQ) or hides (SQS) the messages. */
const BROWSE_CHANGES_MESSAGES = new Set(['rabbitmq', 'awssqs']);

/** A method that is not listed counts as a write, so a new one cannot slip through. */
export function classify(method: string, args: unknown[] = []): OperationClass {
    if ((method === 'deleteMessages' || method === 'bulkDelete') && Array.isArray(args[1]) && args[1].length <= 1) {
        return 'destructive';
    }
    return Object.prototype.hasOwnProperty.call(OPERATIONS, method) ? OPERATIONS[method] : 'write';
}

export function browseChangesMessages(profile: ConnectionProfile): boolean {
    return BROWSE_CHANGES_MESSAGES.has(profile.providerType);
}

export function isReadOnly(profile: ConnectionProfile): boolean {
    return profile.readOnly ?? profile.environment === 'prod';
}

export type Decision =
    | { action: 'allow' }
    | { action: 'block'; reason: string }
    | { action: 'confirm' }
    | { action: 'typeName' };

export function decide(profile: ConnectionProfile, unlocked: boolean, method: string, args: unknown[] = []): Decision {
    const operation = classify(method, args);
    if (operation === 'read') {
        return { action: 'allow' };
    }

    const locked = isReadOnly(profile) && !unlocked;
    if (operation === 'browse') {
        if (locked && browseChangesMessages(profile) && !profile.allowBrowseWithSideEffects) {
            const effect = profile.providerType === 'rabbitmq'
                ? 'returns messages to the queue marked as redelivered'
                : 'hides messages from consumers and raises their receive count';
            return {
                action: 'block',
                reason: `"${profile.name}" is read-only, and browsing this broker ${effect}. ` +
                    'Unlock the profile, or allow this browse in the profile settings.'
            };
        }
        return { action: 'allow' };
    }

    if (locked) {
        return { action: 'block', reason: `"${profile.name}" is read-only. Use "Unlock for Changes" on the profile first.` };
    }
    if (operation === 'destructive') {
        return { action: 'confirm' };
    }
    return operation === 'bulkDestructive' ? { action: 'typeName' } : { action: 'allow' };
}

/** Unlocks live in memory only, so a window reload locks everything again. */
export class UnlockState {
    private readonly expiry = new Map<string, number>();

    constructor(private readonly now: () => number = Date.now) {}

    unlock(profileId: string, minutes: number): void {
        this.expiry.set(profileId, this.now() + minutes * 60000);
    }

    lock(profileId: string): void {
        this.expiry.delete(profileId);
    }

    /** When the unlock ends, or undefined if the profile is locked. */
    until(profileId: string): number | undefined {
        const end = this.expiry.get(profileId);
        if (end !== undefined && end <= this.now()) {
            this.expiry.delete(profileId);
            return undefined;
        }
        return end;
    }
}
