import { createHash } from 'crypto';

/** The parts of an AMQP delivery that identify a message. */
export interface RabbitDelivery {
    content: Buffer;
    fields: { exchange?: string; routingKey?: string };
    properties: Record<string, any>;
}

function canonical(value: any): any {
    if (Buffer.isBuffer(value)) {
        return { $buffer: value.toString('base64') };
    }
    if (typeof value === 'bigint') {
        return { $bigint: value.toString() };
    }
    if (Array.isArray(value)) {
        return value.map(canonical);
    }
    if (value && typeof value === 'object') {
        return Object.keys(value).sort().map(key => [key, canonical(value[key])]);
    }
    return value;
}

/**
 * Hash that identifies a RabbitMQ message. RabbitMQ has no built-in message
 * key and message_id is optional and need not be unique. The broker changes
 * the delivery counters of quorum queues on every read, so they are left out.
 */
export function rabbitMessageHash(delivery: RabbitDelivery): string {
    const { headers, ...properties } = delivery.properties;
    const stableHeaders = { ...(headers || {}) };
    delete stableHeaders['x-delivery-count'];
    delete stableHeaders['x-acquired-count'];

    return createHash('sha256')
        .update(JSON.stringify(canonical([
            delivery.fields.exchange || '',
            delivery.fields.routingKey || '',
            properties,
            stableHeaders
        ])))
        .update('\0')
        .update(delivery.content)
        .digest('hex');
}

/** Gives identical messages different keys: hash#1, hash#2 and so on. */
export class RabbitKeyAssigner {
    private readonly seen = new Map<string, number>();

    public next(delivery: RabbitDelivery): string {
        const hash = rabbitMessageHash(delivery);
        const occurrence = (this.seen.get(hash) || 0) + 1;
        this.seen.set(hash, occurrence);
        return `${hash}#${occurrence}`;
    }
}

/**
 * Tracks which messages a delete still has to find. Identical messages are
 * interchangeable, so for those only the number removed matters.
 */
export class RabbitDeleteSelection {
    private readonly keysByHash = new Map<string, string[]>();
    private readonly ids = new Set<string>();

    constructor(keysOrIds: string[]) {
        for (const value of new Set(keysOrIds)) {
            const match = /^([0-9a-f]{64})#\d+$/.exec(value);
            if (match) {
                const keys = this.keysByHash.get(match[1]) || [];
                keys.push(value);
                this.keysByHash.set(match[1], keys);
            } else {
                this.ids.add(value);
            }
        }
    }

    /** True if this message was selected. Each selection matches once. */
    public take(delivery: RabbitDelivery): boolean {
        const hash = rabbitMessageHash(delivery);
        const keys = this.keysByHash.get(hash);
        if (keys) {
            keys.pop();
            if (keys.length === 0) {
                this.keysByHash.delete(hash);
            }
            return true;
        }
        const id = delivery.properties.messageId;
        return id !== undefined && this.ids.delete(id);
    }

    public remaining(): string[] {
        return [...this.ids, ...[...this.keysByHash.values()].flat()];
    }

    public get done(): boolean {
        return this.ids.size === 0 && this.keysByHash.size === 0;
    }
}
