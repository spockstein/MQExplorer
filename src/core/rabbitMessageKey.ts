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
