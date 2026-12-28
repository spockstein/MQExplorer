import type { BulkHooks, BulkReport, BulkRequest, EntityRef, HeldMessage, IMQProvider, ResendSender } from '../providers/IMQProvider';
import { assertAllDeleted, NOT_FOUND } from './deleteResult';
import { KeySelection } from './selection';

const BATCH = 100;
const NOT_RECEIVED = 'the broker did not hand this message out; it is gone, or another reader has it';

export function entityLabel(ref: EntityRef): string {
    const name = ref.topicName ? `${ref.topicName}/${ref.name}` : ref.name;
    return ref.subQueue ? `${name} (dead letters)` : name;
}

/**
 * Resends or deletes messages one by one. The order never changes: a message is
 * held, then sent and confirmed, and only then is its original removed. So a run
 * that stops anywhere can leave a duplicate, but never loses a message.
 */
export async function runBulk(provider: IMQProvider, request: BulkRequest, hooks: BulkHooks = {}): Promise<BulkReport> {
    if (!provider.openSettlement || (request.action === 'resend' && !provider.openSender)) {
        throw new Error('This broker does not support this action');
    }
    const report: BulkReport = {
        action: request.action, from: request.from, ok: 0, failed: [], notRemoved: [], skipped: [],
        cancelled: false, connectionLost: false, originalsRemoved: request.action === 'delete' || !!request.removeOriginal,
        startedAt: new Date().toISOString(), finishedAt: ''
    };
    const total = request.keys ? new Set(request.keys).size : request.limit ?? 0;
    const selection = request.keys && new KeySelection(request.keys);
    const seen = new Set<string>();
    let taken = 0;
    let finished = 0;

    // Opened first, so a bad target stops the run before any message is touched
    const sender = request.action === 'resend' ? await provider.openSender!(request.from, request.source) : undefined;
    try {
        const session = await provider.openSettlement(request.from, { keys: request.keys, limit: request.keys ? undefined : total });
        const keepAlive = session.keepAliveMs
            ? setInterval(() => { session.keepAlive!().catch(() => undefined); }, session.keepAliveMs) : undefined;
        try {
            const stopped = () => report.connectionLost || (report.cancelled ||= !!hooks.signal?.aborted);
            const work = async (held: HeldMessage) => {
                if (stopped()) {
                    report.skipped.push({ id: held.message.id, reason: reasonStopped(report) });
                    return;
                }
                await settle(held, request, sender, session, report);
                finished++;
                hooks.onProgress?.(finished, total);
            };

            while (taken < total && !stopped()) {
                let batch: HeldMessage[];
                try {
                    batch = await session.receive(selection ? BATCH : Math.min(BATCH, total - taken));
                } catch (error) {
                    if (session.isConnected()) {
                        throw error;
                    }
                    report.connectionLost = true;
                    break;
                }
                if (batch.length === 0) {
                    // Some clients answer a lost connection with nothing instead of an error
                    report.connectionLost ||= !session.isConnected();
                    break;
                }
                const wanted = batch.filter(held => {
                    // Seen again means a lock ran out while it was held
                    if (seen.has(held.key)) {
                        return false;
                    }
                    seen.add(held.key);
                    return !selection || selection.take(held.key, held.message.id);
                });
                taken += wanted.length;
                await inParallel(wanted, sender?.concurrency ?? 10, work);
            }

            const reason = (key: string) => report.connectionLost || report.cancelled
                ? reasonStopped(report) : session.missingReason?.(key) ?? NOT_FOUND;
            if (selection) {
                report.skipped.push(...selection.remaining().map(id => ({ id, reason: reason(id) })));
            } else {
                const why = report.connectionLost || report.cancelled ? reasonStopped(report) : NOT_RECEIVED;
                report.skipped.push(...Array.from({ length: total - taken }, () => ({ id: '', reason: why })));
            }
        } finally {
            clearInterval(keepAlive);
            await session.close().catch(() => { report.connectionLost ||= !session.isConnected(); });
        }
    } finally {
        await sender?.close().catch(() => undefined);
    }
    report.finishedAt = new Date().toISOString();
    return report;
}

async function settle(
    held: HeldMessage, request: BulkRequest, sender: ResendSender | undefined,
    session: { remove(held: HeldMessage): Promise<void>; isConnected(): boolean }, report: BulkReport
): Promise<void> {
    const id = held.message.id;
    if (sender) {
        try {
            await sender.send(held, request.edits);
        } catch (error) {
            const lost = !session.isConnected();
            report.connectionLost ||= lost;
            report.failed.push({
                id, reason: lost ? 'the connection was lost while sending; it may have been sent' : reasonOf(error)
            });
            return;
        }
    }
    if (report.originalsRemoved) {
        try {
            await session.remove(held);
        } catch (error) {
            report.connectionLost ||= !session.isConnected();
            (sender ? report.notRemoved : report.failed).push({ id, reason: reasonOf(error) });
            if (!sender) {
                return;
            }
        }
    }
    report.ok++;
}

/** Service Bus gives an error without a message when an answer never came. */
function reasonOf(error: unknown): string {
    const { message, code } = error as { message?: string; code?: string };
    return message || `the broker gave no answer${code ? ` (${code})` : ''}`;
}

function reasonStopped(report: BulkReport): string {
    return report.connectionLost ? 'the connection was lost before this message' : 'cancelled before this message';
}

async function inParallel<T>(items: T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (next < items.length) {
            await work(items[next++]);
        }
    }));
}

/** Deletes messages by key. Throws PartialDeleteError unless every one is gone. */
export async function deleteByKeys(provider: IMQProvider, from: EntityRef, keys: string[]): Promise<void> {
    const report = await runBulk(provider, { action: 'delete', from, keys });
    assertAllDeleted(report.ok, [...report.failed, ...report.skipped].map(({ id, reason }) => ({ messageId: id, reason })));
}

/** One line for a notification. */
export function summarize(report: BulkReport): string {
    const verb = report.action === 'resend' ? 'resent' : 'deleted';
    const total = report.ok + report.failed.length + report.skipped.length;
    const parts = [`${report.ok} of ${total} messages ${verb}`];
    if (report.failed.length) { parts.push(`${report.failed.length} failed`); }
    if (report.skipped.length) { parts.push(`${report.skipped.length} skipped`); }
    if (report.notRemoved.length) { parts.push(`${report.notRemoved.length} sent, but the original is still there`); }
    return parts.join(', ');
}
