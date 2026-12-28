import { after, before, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { runBulk } from '../../core/bulkRunner';
import type { BulkReport, BulkRequest } from '../../providers/IMQProvider';
import type { TestBroker } from './brokers';

const COUNT = 1000;

/**
 * The gate for release 0.7. After every run each message must be in the source or in
 * the dead letters. A message may be there twice, but none may be missing.
 */
export function thousandMessages(start: () => Promise<TestBroker>, parts: { runs: boolean; drop: boolean }): void {
    let broker: TestBroker;
    before(async () => { broker = await start(); });
    after(() => broker.stop());

    async function check(request: Omit<BulkRequest, 'from'>, stopAt?: { cancel?: number; drop?: number }) {
        const ids = Array.from({ length: COUNT }, (_, i) => `id-${i}`);
        await broker.fill(ids);
        const { provider, drop, close } = await broker.connect();
        const abort = new AbortController();
        let dropped: unknown;
        let report: BulkReport;
        try {
            report = await runBulk(provider, { source: broker.source, limit: COUNT, ...request, from: broker.dead }, {
                signal: abort.signal,
                onProgress: finished => {
                    if (finished === stopAt?.cancel) { abort.abort(); }
                    if (finished === stopAt?.drop) { dropped = drop(); }
                }
            });
            await dropped;
        } finally {
            await close();
        }
        const source = await broker.drain(broker.source);
        const dead = await broker.drain(broker.dead);
        const missing = () => { const all = new Set([...source, ...dead]); return ids.filter(id => !all.has(id)); };
        // Messages that were held come back when their lock ends
        for (const end = Date.now() + broker.hiddenMs + 15000; request.action === 'resend' && missing().length > 0 && Date.now() < end;) {
            await new Promise(resolve => setTimeout(resolve, 5000));
            dead.push(...await broker.drain(broker.dead));
        }
        return { report, source, dead, missing: missing() };
    }

    if (parts.runs) {
        test('resend 1,000 and keep the originals', async () => {
            const { report, source, dead, missing } = await check({ action: 'resend', removeOriginal: false });
            // A send whose answer was lost is sent again, so the source can hold a message twice
            assert.deepEqual([report.ok, new Set(source).size, dead.length, missing], [COUNT, COUNT, COUNT, []]);
        });
        test('resend 1,000 and remove the originals', async () => {
            const { report, source, dead, missing } = await check({ action: 'resend', removeOriginal: true });
            // An original stays only if its lock ran out during a long pause, and then the report says so
            assert.deepEqual([report.ok, new Set(source).size, dead.length, missing], [COUNT, COUNT, report.notRemoved.length, []]);
        });
        test('delete 1,000', async () => {
            const { report, source, dead } = await check({ action: 'delete' });
            // Only a lock that ran out during a long pause may keep a message, and then the report says so
            assert.deepEqual(report.failed.filter(({ reason }) => !/lock|gave no answer/i.test(reason)), []);
            assert.deepEqual([report.ok + report.failed.length, source.length, dead.length], [COUNT, 0, report.failed.length]);
        });
        test('cancel at about 300: nothing is lost, and the report adds up', async () => {
            const { report, missing } = await check({ action: 'resend', removeOriginal: true }, { cancel: 300 });
            assert.equal(report.cancelled, true);
            assert.ok(report.ok >= 300 && report.ok <= 320, `stopped at ${report.ok}`);
            assert.equal(report.ok + report.failed.length + report.skipped.length, COUNT);
            assert.deepEqual(missing, []);
        });
    }
    if (parts.drop) {
        test('lose the connection at about 500: nothing is lost, and the run stops', async () => {
            const { report, missing } = await check({ action: 'resend', removeOriginal: true }, { drop: 500 });
            assert.equal(report.connectionLost, true);
            assert.ok(report.ok >= 490 && report.ok <= 600, `stopped at ${report.ok}`);
            assert.equal(report.ok + report.failed.length + report.skipped.length, COUNT);
            assert.deepEqual(missing, []);
        });
    }
}
