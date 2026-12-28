import type { QueueInfo } from '../providers/IMQProvider';
import { PCF, PcfValue } from './pcf';

const KINDS: Record<number, NonNullable<QueueInfo['queueKind']>> = {
    [PCF.QT_LOCAL]: 'local',
    [PCF.QT_MODEL]: 'model',
    [PCF.QT_ALIAS]: 'alias',
    [PCF.QT_REMOTE]: 'remote',
    [PCF.QT_CLUSTER]: 'cluster'
};

/** Describes a queue from its attributes, however they were read. */
export function toQueueInfo(values: Map<number, PcfValue>): QueueInfo {
    const text = (id: number) => String(values.get(id) ?? '').trim();
    const kind = KINDS[values.get(PCF.IA_Q_TYPE) as number] ?? 'local';
    const info: QueueInfo = {
        name: text(PCF.CA_Q_NAME),
        type: kind[0].toUpperCase() + kind.slice(1),
        queueKind: kind,
        description: text(PCF.CA_Q_DESC) || undefined
    };

    if (kind === 'local') {
        info.depth = values.get(PCF.IA_CURRENT_Q_DEPTH) as number | undefined;
        info.isTransmission = values.get(PCF.IA_USAGE) === PCF.US_TRANSMISSION;
    } else if (kind === 'remote') {
        info.remote = {
            queue: text(PCF.CA_REMOTE_Q_NAME),
            queueManager: text(PCF.CA_REMOTE_Q_MGR_NAME),
            xmitQueue: text(PCF.CA_XMIT_Q_NAME) || undefined
        };
    } else if (kind === 'alias') {
        info.aliasTarget = text(PCF.CA_BASE_Q_NAME) || undefined;
    }
    return info;
}

/**
 * A remote queue that names no transmission queue uses the one named after its
 * queue manager. If that does not exist, the queue manager's default is used.
 */
export function fillTransmissionQueues(queues: QueueInfo[]): void {
    const transmission = new Set(queues.filter(q => q.isTransmission).map(q => q.name));
    for (const { remote } of queues) {
        if (remote && !remote.xmitQueue && transmission.has(remote.queueManager)) {
            remote.xmitQueue = remote.queueManager;
        }
    }
}

/** What the tree shows beside an IBM MQ queue name. */
export function describeMqQueue(queue: QueueInfo): string {
    if (queue.unreadable) {
        return queue.unreadable;
    }
    switch (queue.queueKind) {
        case 'remote': {
            const { queue: target, queueManager, xmitQueue } = queue.remote!;
            // Without a queue name the definition is an alias for a queue manager
            return `Remote → ${target || '(any queue)'} @ ${queueManager || 'this queue manager'} via ${xmitQueue || 'default'}`;
        }
        case 'alias': return `Alias → ${queue.aliasTarget ?? 'unknown'}`;
        case 'model': return 'Model';
        case 'cluster': return 'Cluster';
        default: return `${queue.isTransmission ? 'Transmission · ' : ''}${queue.depth ?? '?'}`;
    }
}
