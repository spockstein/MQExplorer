import '../support/vscodeStub';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as amqplib from 'amqplib';
import { RabbitMQProvider } from '../../providers/RabbitMQProvider';

const params = { host: 'localhost', port: 5673, managementPort: 15673, username: 'guest', password: 'guest', vhost: '/' };
const QUEUE = 'mqx-delete-test';
let admin: any;
let channel: any;
let provider: RabbitMQProvider;

const bodies = async (queue = QUEUE) =>
    (await provider.browseMessages(queue, { limit: 100 })).map(m => m.payload.toString());

async function seed(count: number, options: (i: number) => any = i => ({ messageId: `id-${i}` })) {
    for (let i = 1; i <= count; i++) {
        channel.sendToQueue(QUEUE, Buffer.from(`m${i}`), options(i));
    }
    await channel.waitForConfirms();
}

before(async () => {
    admin = await amqplib.connect('amqp://guest:guest@localhost:5673');
    channel = await admin.createConfirmChannel();
});
beforeEach(async () => {
    await channel.deleteQueue(QUEUE);
    await channel.assertQueue(QUEUE, { durable: true });
    provider = new RabbitMQProvider();
    await provider.connect(params);
});
// An open connection keeps the test process running
afterEach(() => provider.disconnect());
after(async () => {
    await channel.deleteQueue(QUEUE);
    await admin.close();
});

test('deletes exactly the selected messages and keeps the order', async () => {
    await seed(50);
    const page = await provider.browseMessages(QUEUE, { limit: 50 });
    await provider.deleteMessages(QUEUE, [3, 7, 20].map(n => page[n - 1].key!));
    const expected = Array.from({ length: 50 }, (_, i) => `m${i + 1}`).filter(m => !['m3', 'm7', 'm20'].includes(m));
    assert.deepEqual(await bodies(), expected);
});

test('deletes a message that has no message_id', async () => {
    await seed(5, () => ({}));
    const page = await provider.browseMessages(QUEUE, { limit: 5 });
    await provider.deleteMessage(QUEUE, page[3].key!);
    assert.deepEqual(await bodies(), ['m1', 'm2', 'm3', 'm5']);
});

test('losing the connection during a delete loses no other message', async () => {
    await seed(50);
    const page = await provider.browseMessages(QUEUE, { limit: 50 });
    const connection = (provider as any).connection;
    const create = connection.createChannel.bind(connection);
    connection.createChannel = async () => {
        const ch = await create();
        const get = ch.get.bind(ch);
        let reads = 0;
        ch.get = async (...args: any[]) => {
            if (++reads === 25) {
                connection.connection.stream.destroy(new Error('connection reset'));
            }
            return get(...args);
        };
        return ch;
    };
    await assert.rejects(provider.deleteMessages(QUEUE, [page[2].key!, page[39].key!]));

    provider = new RabbitMQProvider();
    await provider.connect(params);
    let left: string[] = [];
    for (let i = 0; i < 20 && left.length < 49; i++) {
        await new Promise(resolve => setTimeout(resolve, 250));
        left = await bodies();
    }
    for (let n = 1; n <= 50; n++) {
        assert.ok(n === 3 || left.includes(`m${n}`), `m${n} is missing`);
    }
});

test('reports messages that are gone and deletes the rest', async () => {
    await seed(3);
    const page = await provider.browseMessages(QUEUE, { limit: 3 });
    await provider.deleteMessage(QUEUE, page[0].key!);
    await assert.rejects(provider.deleteMessages(QUEUE, [page[0].key!, page[1].key!]), /1 of 2 messages deleted/);
    assert.deepEqual(await bodies(), ['m3']);
});

test('sending to a missing queue fails and does not create it', async () => {
    await assert.rejects(provider.putMessage('mqx-no-such-queue', 'x'), /NO_ROUTE/);
    assert.equal((await provider.listQueues()).some(q => q.name === 'mqx-no-such-queue'), false);
    assert.equal(provider.isConnected(), true);
});

test('sends to a quorum queue, keeps a 200 KB body and a correct time', async () => {
    const quorum = 'mqx-quorum-test';
    await channel.assertQueue(quorum, { durable: true, arguments: { 'x-queue-type': 'quorum' } });
    try {
        const body = 'x'.repeat(200 * 1024);
        await provider.putMessage(quorum, body);
        const [message] = await provider.browseMessages(quorum, { limit: 1 });
        assert.equal(message.payload.toString(), body);
        assert.ok(Math.abs(message.timestamp!.getTime() - Date.now()) < 60000);
        await provider.deleteMessage(quorum, message.key!);
        assert.deepEqual(await bodies(quorum), []);
    } finally {
        await channel.deleteQueue(quorum);
    }
});

test('pages through messages and clears the queue', async () => {
    await seed(15);
    const second = await provider.browseMessages(QUEUE, { limit: 10, startPosition: 10 });
    assert.deepEqual(second.map(m => m.payload.toString()), ['m11', 'm12', 'm13', 'm14', 'm15']);
    await provider.clearQueue(QUEUE);
    assert.deepEqual(await bodies(), []);
});
