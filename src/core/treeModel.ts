import type { BindingInfo, EntityRef, ProviderCapabilities, QueueInfo, SubscriptionInfo } from '../providers/IMQProvider';
import { describeMqQueue } from './mqQueue';

/** What the menus offer on a queue. Written into the tree item's context value. */
export type QueueAction = 'browse' | 'put' | 'clear' | 'delete' | 'deadletters' | 'xmit' | 'target' | 'redrive' | 'pin' | 'send';

const n = (count: number | undefined) => count === undefined ? '?' : String(count);

/** "12 · 3 DL". A count that is not known is never shown as 0. */
export function queueDescription(queue: QueueInfo): string {
    if (queue.queueKind || queue.unreadable) {
        return describeMqQueue(queue);
    }
    const parts: string[] = [];
    if (queue.depth !== undefined) {
        parts.push(String(queue.depth));
    }
    const dead = deadLetterTotal(queue);
    if (dead) {
        parts.push(`${dead} DL`);
    }
    if (queue.deadLetterOf?.length) {
        parts.push(`dead letters of ${shared(queue.deadLetterOf)}`);
    }
    if (queue.deadLetterWarning) {
        parts.push('dead letters are lost');
    }
    return parts.join(' · ');
}

export function deadLetterTotal(queue: QueueInfo): number | undefined {
    const counts = queue.deadLetters?.map(d => d.count).filter((c): c is number => c !== undefined);
    return counts?.length ? counts.reduce((sum, count) => sum + count, 0) : undefined;
}

function shared(names: string[]): string {
    return names.length === 1 ? names[0] : `${names.length} queues`;
}

/** The Dead letters children. One with a count of 0 is left out; one with no known count is not. */
export function deadLetterNodes(queue: QueueInfo): Array<{ ref: EntityRef; label: string; description: string }> {
    const several = (queue.deadLetters?.length ?? 0) > 1;
    return (queue.deadLetters ?? []).filter(d => d.count !== 0).map(d => ({
        ref: d.ref,
        label: several ? `Dead letters: ${d.ref.name}` : 'Dead letters',
        description: [
            n(d.count),
            d.ref.subQueue || several ? '' : d.ref.name,
            // The count is not for this queue alone
            d.sharedBy.length > 1 ? `shared by ${d.sharedBy.length} queues` : ''
        ].filter(Boolean).join(' · ')
    }));
}

export function subscriptionDescription(sub: SubscriptionInfo): string {
    const rules = sub.rules?.map(rule => rule.filterType === 'sql' ? `SQL: ${rule.filter}` : rule.filterType).join(', ');
    return [
        sub.messageCount !== undefined ? String(sub.messageCount) : '',
        sub.deadLetterMessageCount ? `${sub.deadLetterMessageCount} DL` : '',
        rules ? `Rules: ${rules}` : ''
    ].filter(Boolean).join(' · ') || (sub.status ?? '');
}

/** What can be done with a queue, and why the rest cannot. */
export function queueActions(queue: QueueInfo, can: ProviderCapabilities | undefined, canClear = true): { actions: QueueAction[]; why?: string } {
    switch (queue.queueKind) {
        case 'remote':
            return {
                actions: ['put', ...(queue.remote?.xmitQueue ? ['xmit' as const] : []), 'target'],
                why: 'Messages are not stored here, so there is nothing to browse, delete or clear. ' +
                    'They wait on the transmission queue and then go to the target queue manager.'
            };
        case 'model':
            return { actions: [], why: 'A model queue is a template. It never holds messages.' };
        case 'cluster':
            return { actions: ['put'], why: 'This queue is on another queue manager of the cluster. Messages can only be put here.' };
        case 'alias':
            return { actions: ['browse', 'put'], why: 'This is another name for a queue. Clear the queue it points to instead.' };
    }
    if (queue.isTransmission) {
        return { actions: ['browse'], why: 'Messages here are waiting to be sent to another queue manager. They can only be looked at.' };
    }
    return {
        actions: [
            'browse', 'put', ...(canClear ? ['clear' as const] : []),
            ...(can?.redrive && queue.deadLetterOf?.length ? ['redrive' as const] : []),
            ...(can ? ['pin' as const] : [])
        ]
    };
}

export function contextValue(type: string, actions: QueueAction[]): string {
    return [type, ...actions].join(';');
}

export function bindingDescription(binding: BindingInfo): string {
    const args = Object.keys(binding.arguments ?? {}).length ? ` ${JSON.stringify(binding.arguments)}` : '';
    return `${binding.destinationType === 'exchange' ? 'exchange · ' : ''}${binding.routingKey ? `key "${binding.routingKey}"` : 'no routing key'}${args}`;
}
