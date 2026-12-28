import { after, before, beforeEach, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import type { TestBroker } from './brokers';
import { runBulk } from '../../core/bulkRunner';
import type { EntityRef, IMQProvider } from '../../providers/IMQProvider';

// What the interface promises, checked the same way on every broker that supports it
export function contract(name: string, start: () => Promise<TestBroker>): void {
    describe(name, () => {
        let broker: TestBroker;
        let provider: IMQProvider;
        let close: () => Promise<void>;
        const ids = Array.from({ length: 12 }, (_, i) => `id-${i}`);
        const read = async (ref: EntityRef) => (await provider.browse!(ref, { limit: 100 })).messages;
        const bodies = async (ref: EntityRef) => (await read(ref)).map(m => m.payload.toString()).sort();
        const it = (what: string, run: () => Promise<void>) => test(what, run);

        before(async () => {
            broker = await start();
            ({ provider, close } = await broker.connect());
        });
        beforeEach(() => broker.fill(ids));
        after(async () => { await close(); await broker.stop(); });

        it('browse pages through everything once and changes nothing', async () => {
            const seen: string[] = [];
            let cursor: string | undefined;
            do {
                const page = await provider.browse!(broker.dead, { limit: 5, cursor });
                assert.ok(page.messages.length <= 5);
                seen.push(...page.messages.map(m => m.key!));
                cursor = page.nextCursor;
            } while (cursor !== undefined && seen.length < 50);
            assert.deepEqual([seen.length, new Set(seen).size], [12, 12]);
            assert.deepEqual(await bodies(broker.dead), [...ids].sort());
        });

        it('delete removes only the selected messages, and says what it did not find', async () => {
            const keys = (await read(broker.dead)).filter(m => ['id-3', 'id-7'].includes(m.payload.toString())).map(m => m.key!);
            const report = await runBulk(provider, { action: 'delete', from: broker.dead, keys: [...keys, 'seq:99999999'] });
            assert.deepEqual([report.ok, report.failed, report.skipped.length], [2, [], 1]);
            assert.deepEqual(await bodies(broker.dead), ids.filter(id => id !== 'id-3' && id !== 'id-7').sort());
        });

        it('resend goes to the source, and keeps or removes the original as asked', async () => {
            const [first, second] = await read(broker.dead);
            const preview = await provider.previewResend!(broker.dead, [first], broker.source);
            assert.deepEqual(preview.targets, [{ name: broker.source.name, count: 1 }]);
            await runBulk(provider, { action: 'resend', from: broker.dead, source: broker.source, keys: [first.key!] });
            assert.equal((await read(broker.dead)).length, 12);
            await runBulk(provider, { action: 'resend', from: broker.dead, source: broker.source, keys: [second.key!], removeOriginal: true, edits: { body: 'edited é' } });
            assert.equal((await read(broker.dead)).length, 11);
            assert.deepEqual((await broker.drain(broker.source)).sort(), [first.payload.toString(), 'edited é'].sort());
        });

        it('a cancelled run gives every held message back at once', async () => {
            const abort = new AbortController();
            const report = await runBulk(provider, { action: 'delete', from: broker.dead, limit: 12 }, { signal: abort.signal, onProgress: () => abort.abort() });
            assert.equal(report.cancelled, true);
            assert.equal((await read(broker.dead)).length, 12 - report.ok);
        });
    });
}
