import '../support/vscodeStub';
import { after, before, beforeEach, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { IBMMQProvider } from '../../providers/IBMMQProvider';

const QUEUE = 'DEV.QUEUE.1';
const provider = new IBMMQProvider();
const bodies = async () => (await provider.browseMessages(QUEUE, { limit: 100 })).map(m => m.payload.toString());

before(() => provider.connect({
    queueManager: 'QM1', host: 'localhost', port: 1415, channel: 'DEV.APP.SVRCONN', username: 'app', password: 'passw0rd'
}));
beforeEach(() => provider.clearQueue(QUEUE));
after(async () => {
    await provider.clearQueue(QUEUE);
    await provider.disconnect();
});

test('clear removes every message', async () => {
    for (let i = 1; i <= 5; i++) {
        await provider.putMessage(QUEUE, `longer body ${i}`);
    }
    await provider.clearQueue(QUEUE);
    assert.deepEqual(await bodies(), []);
});

test('deletes exactly the selected messages', async () => {
    for (let i = 1; i <= 50; i++) {
        await provider.putMessage(QUEUE, `m${i}`);
    }
    const page = await provider.browseMessages(QUEUE, { limit: 50 });
    assert.equal(new Set(page.map(m => m.key)).size, 50);
    await provider.deleteMessages(QUEUE, [3, 7, 20].map(n => page[n - 1].key!));
    const expected = Array.from({ length: 50 }, (_, i) => `m${i + 1}`).filter(m => !['m3', 'm7', 'm20'].includes(m));
    assert.deepEqual(await bodies(), expected);
});

test('a message that is gone is reported and no other message is touched', async () => {
    for (const body of ['a', 'b', 'c']) {
        await provider.putMessage(QUEUE, body);
    }
    const page = await provider.browseMessages(QUEUE, { limit: 3 });
    await provider.deleteMessage(QUEUE, page[1].key!);
    await assert.rejects(provider.deleteMessage(QUEUE, page[1].key!), /no longer on the queue/);
    await assert.rejects(provider.deleteMessage(QUEUE, 'not-a-key'), /no usable message ID/);
    assert.deepEqual(await bodies(), ['a', 'c']);
});
