import '../support/vscodeStub';
import { mock, test } from 'node:test';
import * as assert from 'node:assert/strict';
import Long from 'long';
import { AzureServiceBusProvider } from '../../providers/AzureServiceBusProvider';

const flush = async () => { for (let i = 0; i < 50; i++) { await Promise.resolve(); } };

/** A session that holds one message for each lock time given, in milliseconds from now. */
async function hold(locks: number[], abandon: (id: string) => Promise<void>) {
    const messages = locks.map((ms, i) => ({
        messageId: `m${i}`, sequenceNumber: Long.fromNumber(i + 1), body: Buffer.from('x'), lockedUntilUtc: new Date(Date.now() + ms)
    }));
    const renewed: string[] = [];
    let closed = false;
    const receiver = {
        receiveMessages: async () => messages,
        abandonMessage: (m: { messageId: string }) => abandon(m.messageId),
        renewMessageLock: async (m: { messageId: string }) => { renewed.push(m.messageId); return new Date(Date.now() + 60000); },
        close: async () => { closed = true; }
    };
    const provider = new AzureServiceBusProvider();
    Object.assign(provider as any, { connected: true, serviceBusClient: { createReceiver: () => receiver } });
    const session = await provider.openSettlement({ kind: 'queue', name: 'q', subQueue: 'deadLetter' }, {});
    await session.receive(100);
    return { session, renewed, isClosed: () => closed };
}

test('Service Bus: closing does not wait for ever when a release gets no answer', async t => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    t.after(() => mock.timers.reset());
    const { session, isClosed } = await hold([60000], () => new Promise(() => undefined));
    const closing = session.close();
    await flush();
    assert.equal(isClosed(), false);
    mock.timers.tick(30000);
    await closing;
    assert.equal(isClosed(), true);
});

test('Service Bus: a renewed message is released, and one whose lock ended is not', async t => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    t.after(() => mock.timers.reset());
    const released: string[] = [];
    const { session, renewed } = await hold([20000, 35000], async id => { released.push(id); });
    await session.keepAlive!();
    assert.deepEqual(renewed, ['m0']);
    // The renewed time counts, so the first message is not renewed again
    await session.keepAlive!();
    assert.deepEqual(renewed, ['m0']);
    mock.timers.tick(40000);
    await session.close();
    assert.deepEqual(released, ['m0']);
});
