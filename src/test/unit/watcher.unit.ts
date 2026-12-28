import { mock, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { Pin, Watcher, WatcherHost } from '../../core/watcher';

const pin = (name: string, extra: Partial<Pin> = {}): Pin => ({ profileId: 'p', ref: { kind: 'queue', name }, ...extra });
const flush = async () => { for (let i = 0; i < 20; i++) { await Promise.resolve(); } };

function setup(t: { after(fn: () => void): void }, getCounts: (pin: Pin) => Promise<{ active: number; deadLetter?: number }>) {
    mock.timers.enable({ apis: ['setInterval', 'Date'] });
    const calls: string[] = [];
    const alerts: string[] = [];
    const host = {
        connected: true,
        isConnected: () => host.connected,
        getCounts: (p: Pin) => { calls.push(p.ref.name); return getCounts(p); },
        thresholds: () => ({ backlog: 10, deadLetter: 1 }),
        intervalMs: () => 10000,
        onAlert: (p: Pin, kind: string, count: number) => { alerts.push(`${p.ref.name} ${kind} ${count}`); },
        onChange: () => undefined
    } satisfies WatcherHost & { connected: boolean };
    const watcher = new Watcher(host, () => Date.now());
    t.after(() => { watcher.dispose(); mock.timers.reset(); });
    // The first read starts at once, so it has to finish before time moves on
    const tick = async (times = 1) => { await flush(); for (let i = 0; i < times; i++) { mock.timers.tick(10000); await flush(); } };
    return { watcher, host, calls, alerts, tick };
}

test('each pinned queue is asked once per interval', async t => {
    const { watcher, calls, tick } = setup(t, async () => ({ active: 1 }));
    watcher.setPins([pin('a'), pin('b')]);
    await flush();
    assert.deepEqual(calls.splice(0), ['a', 'b']);
    await tick(3);
    assert.deepEqual([calls.filter(c => c === 'a').length, calls.filter(c => c === 'b').length], [3, 3]);
});

test('a slow answer does not cause a second question', async t => {
    let answer!: () => void;
    const { watcher, calls, tick } = setup(t, () => new Promise(resolve => { answer = () => resolve({ active: 1 }); }));
    watcher.setPins([pin('a')]);
    await tick(5);
    assert.equal(calls.length, 1);
    answer();
    await flush();
    await tick();
    assert.equal(calls.length, 2);
});

test('an alert fires once and again only after the count was below', async t => {
    let active = 5;
    const { watcher, alerts, tick } = setup(t, async () => ({ active }));
    watcher.setPins([pin('a')]);
    for (const value of [10, 12, 10, 11, 9, 10]) {
        active = value;
        await tick();
    }
    assert.deepEqual(alerts, ['a backlog 10', 'a backlog 10']);
});

test('dead letters use their own threshold', async t => {
    const { watcher, alerts, tick } = setup(t, async p => p.ref.name === 'dlq' ? { active: 2 } : { active: 2, deadLetter: 3 });
    watcher.setPins([pin('dlq', { deadLetters: true }), pin('sb'), pin('quiet', { deadLetterThreshold: 5 })]);
    await tick();
    assert.deepEqual(alerts.sort(), ['dlq deadLetter 2', 'sb deadLetter 3']);
});

test('errors double the wait for that queue only, up to five minutes, and success resets it', async t => {
    let broken = true;
    const { watcher, calls, tick } = setup(t, async p => {
        if (p.ref.name === 'bad' && broken) { throw new Error('no'); }
        return { active: 1 };
    });
    watcher.setPins([pin('bad'), pin('good')]);
    await tick(15);
    // Asked at 0, 20, 60 and 140 seconds
    assert.equal(calls.filter(c => c === 'bad').length, 4);
    assert.equal(calls.filter(c => c === 'good').length, 16);
    assert.equal(watcher.pins()[0].state.error, 'no');
    await tick(100);
    calls.length = 0;
    await tick(30);
    assert.equal(calls.filter(c => c === 'bad').length, 1, 'at most every five minutes');
    broken = false;
    await tick(30);
    calls.length = 0;
    await tick(5);
    assert.equal(calls.filter(c => c === 'bad').length, 5);
});

test('nothing is asked while disconnected, or after the last pin is gone', async t => {
    const { watcher, host, calls, tick } = setup(t, async () => ({ active: 1 }));
    host.connected = false;
    watcher.setPins([pin('a')]);
    await tick(3);
    assert.equal(calls.length, 0);
    assert.equal(watcher.pins()[0].state.connected, false);
    host.connected = true;
    watcher.schedule();
    await tick();
    assert.equal(calls.length, 2);
    watcher.setPins([]);
    await tick(3);
    assert.equal(calls.length, 2);
});
