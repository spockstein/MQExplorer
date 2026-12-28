import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { runBulk, summarize } from '../../core/bulkRunner';
import type { EntityRef, HeldMessage, IMQProvider } from '../../providers/IMQProvider';

const from: EntityRef = { kind: 'queue', name: 'dead' };

/** A broker in memory. A held message returns to the queue unless it is removed. */
class FakeBroker {
    dead: string[];
    source: string[] = [];
    connected = true;
    order: string[] = [];
    failSend = new Set<string>();
    failRemove = new Set<string>();
    dropAfterSends = Number.POSITIVE_INFINITY;
    concurrency = 10;
    /** Like the Service Bus client, which returns nothing once it is closed. */
    silent = false;

    constructor(count: number) {
        this.dead = Array.from({ length: count }, (_, i) => `m${i}`);
    }

    provider(): IMQProvider {
        const alive = () => { if (!this.connected) { throw new Error('connection closed'); } };
        return {
            openSettlement: async () => {
                const unread = [...this.dead];
                return {
                    isConnected: () => this.connected,
                    receive: async (max: number) => {
                        if (this.silent && !this.connected) { return []; }
                        alive();
                        return unread.splice(0, max).map((id): HeldMessage => ({ key: id, raw: id, message: { id, payload: id, properties: {} } }));
                    },
                    remove: async (held: HeldMessage) => {
                        alive();
                        if (this.failRemove.has(held.key)) { throw new Error('lock expired'); }
                        this.order.push(`remove ${held.key}`);
                        this.dead = this.dead.filter(id => id !== held.key);
                    },
                    close: async () => undefined
                };
            },
            openSender: async () => ({
                concurrency: this.concurrency,
                send: async (held: HeldMessage) => {
                    await new Promise(resolve => setImmediate(resolve));
                    if (this.source.length >= this.dropAfterSends) { this.connected = false; }
                    alive();
                    if (this.failSend.has(held.key)) { throw new Error('returned by the broker'); }
                    this.order.push(`send ${held.key}`);
                    this.source.push(held.key);
                },
                close: async () => undefined
            })
        } as unknown as IMQProvider;
    }

    /** The rule every run must keep, whatever happens. */
    assertNothingLost(count: number) {
        const all = new Set([...this.dead, ...this.source]);
        assert.equal(all.size, count, 'a message was lost');
    }
}

test('a failed send keeps the original and the run goes on', async () => {
    const broker = new FakeBroker(5);
    broker.failSend.add('m2');
    const report = await runBulk(broker.provider(), { action: 'resend', from, limit: 5, removeOriginal: true });
    assert.deepEqual([report.ok, report.failed], [4, [{ id: 'm2', reason: 'returned by the broker' }]]);
    assert.deepEqual(broker.dead, ['m2']);
    broker.assertNothingLost(5);
});

test('a failed remove is reported as sent with the original still there', async () => {
    const broker = new FakeBroker(3);
    broker.failRemove.add('m1');
    const report = await runBulk(broker.provider(), { action: 'resend', from, limit: 3, removeOriginal: true });
    assert.deepEqual([report.ok, report.failed.length, report.notRemoved], [3, 0, [{ id: 'm1', reason: 'lock expired' }]]);
    assert.match(summarize(report), /1 sent, but the original is still there/);
    broker.assertNothingLost(3);
});

test('an original is only removed after its copy was confirmed', async () => {
    const broker = new FakeBroker(50);
    await runBulk(broker.provider(), { action: 'resend', from, limit: 50, removeOriginal: true });
    for (let i = 0; i < 50; i++) {
        assert.ok(broker.order.indexOf(`send m${i}`) < broker.order.indexOf(`remove m${i}`));
    }
    assert.equal(broker.dead.length, 0);
});

test('originals stay unless asked, and concurrency 1 keeps the order', async () => {
    const broker = new FakeBroker(20);
    broker.concurrency = 1;
    const report = await runBulk(broker.provider(), { action: 'resend', from, limit: 20 });
    assert.equal(report.originalsRemoved, false);
    assert.equal(broker.dead.length, 20);
    assert.deepEqual(broker.source, broker.dead);
});

test('cancel stops new work and reports the rest as skipped', async () => {
    const broker = new FakeBroker(300);
    const abort = new AbortController();
    const report = await runBulk(broker.provider(), { action: 'resend', from, limit: 300, removeOriginal: true }, {
        signal: abort.signal, onProgress: finished => { if (finished === 120) { abort.abort(); } }
    });
    assert.equal(report.cancelled, true);
    assert.ok(report.ok >= 120 && report.ok < 140, `stopped at ${report.ok}`);
    assert.equal(report.ok + report.skipped.length, 300);
    broker.assertNothingLost(300);
});

test('a lost connection stops the run, and every message is accounted for', async () => {
    const broker = new FakeBroker(250);
    broker.dropAfterSends = 130;
    const keys = [...broker.dead];
    const report = await runBulk(broker.provider(), { action: 'resend', from, keys, removeOriginal: true });
    assert.equal(report.connectionLost, true);
    assert.equal(report.ok + report.failed.length + report.skipped.length, 250);
    assert.match(report.failed[0].reason, /may have been sent/);
    broker.assertNothingLost(250);
});

test('a client that returns nothing after a lost connection is not mistaken for an empty queue', async () => {
    const broker = new FakeBroker(250);
    broker.silent = true;
    const report = await runBulk(broker.provider(), { action: 'delete', from, limit: 250 }, {
        onProgress: finished => { if (finished === 100) { broker.connected = false; } }
    });
    assert.deepEqual([report.connectionLost, report.ok, report.skipped.length], [true, 100, 150]);
    assert.match(report.skipped[0].reason, /connection was lost/);
});

test('messages the broker did not hand out are reported as skipped', async () => {
    const broker = new FakeBroker(4);
    const report = await runBulk(broker.provider(), { action: 'delete', from, limit: 6 });
    assert.deepEqual([report.connectionLost, report.ok, report.skipped.length], [false, 4, 2]);
    assert.match(report.skipped[0].reason, /did not hand this message out/);
});

test('only selected messages are deleted, and missing ones are skipped', async () => {
    const broker = new FakeBroker(4);
    const report = await runBulk(broker.provider(), { action: 'delete', from, keys: ['m1', 'm3', 'gone'] });
    assert.deepEqual([report.ok, report.skipped.map(s => s.id)], [2, ['gone']]);
    assert.deepEqual(broker.dead, ['m0', 'm2']);
});

test('an error without a message still gives a reason', async () => {
    const provider = new FakeBroker(1).provider();
    const open = provider.openSettlement!;
    provider.openSettlement = async (...args) => ({
        ...await open(...args), remove: async () => { throw Object.assign(new Error(''), { code: 'ServiceTimeout' }); }
    });
    const report = await runBulk(provider, { action: 'delete', from, limit: 1 });
    assert.deepEqual(report.failed.map(f => f.reason), ['the broker gave no answer (ServiceTimeout)']);
});
