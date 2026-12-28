import type { DeadLetterInfo } from '../providers/IMQProvider';

type Json = Record<string, any>;

const REASONS: Record<string, string> = {
    rejected: 'A consumer rejected it',
    expired: 'Its time to live ran out',
    maxlen: 'The queue was full',
    delivery_limit: 'It was delivered too many times'
};

/** Headers the broker adds when it dead-letters or routes a message. */
export function withoutBrokerHeaders(headers: Json | undefined): Json {
    return Object.fromEntries(Object.entries(headers ?? {}).filter(([name]) =>
        !/^x-(first|last)-death-/.test(name) && !['x-death', 'x-delivery-count', 'x-acquired-count', 'CC', 'BCC'].includes(name)));
}

/** Reads the x-death header, which lists the newest event first. */
export function readDeathHistory(headers: Json | undefined): DeadLetterInfo | undefined {
    const deaths = headers?.['x-death'];
    if (!Array.isArray(deaths) || deaths.length === 0) {
        return undefined;
    }
    const time = (value: any) => {
        const seconds = Number(value?.value ?? value);
        return seconds ? new Date(seconds * 1000) : undefined;
    };
    const count = Number(headers?.['x-delivery-count']);
    return {
        reason: deaths[0].reason,
        description: REASONS[deaths[0].reason],
        deliveryCount: Number.isFinite(count) ? count : undefined,
        deadLetteredAt: time(deaths[0].time),
        source: deaths[0].queue ? { kind: 'queue', name: deaths[0].queue } : undefined,
        history: deaths.map((d: Json) => ({ queue: d.queue, reason: d.reason, count: Number(d.count ?? 1), time: time(d.time) }))
    };
}

export interface DeadLetterRoute {
    queues: string[];
    warning?: string;
}

/**
 * Finds where each queue's dead letters go, from the answers of the management
 * API. Queues without a dead-letter exchange are not in the result.
 */
export function findDeadLetterQueues(queues: Json[], exchanges: Json[], bindings: Json[]): Map<string, DeadLetterRoute> {
    const names = new Set(queues.map(q => q.name));
    const types = new Map(exchanges.map(e => [e.name, e.type]));
    const result = new Map<string, DeadLetterRoute>();

    for (const queue of queues) {
        const policy = queue.effective_policy_definition ?? {};
        // Arguments win over policies
        const exchange = queue.arguments?.['x-dead-letter-exchange'] ?? policy['dead-letter-exchange'];
        const key = queue.arguments?.['x-dead-letter-routing-key'] ?? policy['dead-letter-routing-key'];
        if (exchange === undefined) {
            continue;
        }
        if (exchange === '') {
            const target = key ?? queue.name;
            result.set(queue.name, names.has(target) ? { queues: [target] }
                : { queues: [], warning: `Dead letters are lost: there is no queue "${target}"` });
            continue;
        }
        if (!types.has(exchange)) {
            result.set(queue.name, { queues: [], warning: `Dead letters are lost: there is no exchange "${exchange}"` });
            continue;
        }
        const found = new Set<string>();
        const visited = new Set<string>();
        const follow = (name: string) => {
            if (visited.has(name)) {
                return;
            }
            visited.add(name);
            for (const binding of bindings.filter(b => b.source === name)) {
                // Without a fixed key each message keeps its own, so any binding may match
                if (key !== undefined && !matches(types.get(name), binding.routing_key, key)) {
                    continue;
                }
                if (binding.destination_type === 'queue') {
                    found.add(binding.destination);
                } else {
                    follow(binding.destination);
                }
            }
        };
        follow(exchange);
        result.set(queue.name, found.size > 0 ? { queues: [...found].sort() }
            : { queues: [], warning: `Dead letters are lost: exchange "${exchange}" has no matching queue` });
    }
    return result;
}

function matches(type: string | undefined, pattern: string, key: string): boolean {
    if (type === 'direct') {
        return pattern === key;
    }
    return type !== 'topic' || topicMatches(pattern.split('.'), key.split('.'));
}

function topicMatches(pattern: string[], words: string[]): boolean {
    if (pattern.length === 0) {
        return words.length === 0;
    }
    if (pattern[0] === '#') {
        return topicMatches(pattern.slice(1), words) || (words.length > 0 && topicMatches(pattern, words.slice(1)));
    }
    return words.length > 0 && (pattern[0] === '*' || pattern[0] === words[0]) && topicMatches(pattern.slice(1), words.slice(1));
}
