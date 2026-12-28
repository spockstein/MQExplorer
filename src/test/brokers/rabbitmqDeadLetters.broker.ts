import '../support/vscodeStub';
import { after, before, beforeEach, test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as amqplib from 'amqplib';
import { RabbitMQProvider } from '../../providers/RabbitMQProvider';
import { runBulk } from '../../core/bulkRunner';
import type { EntityRef } from '../../providers/IMQProvider';

const SOURCE = 'mqx-orders';
const DLQ = 'mqx-orders-dead';
const from: EntityRef = { kind: 'queue', name: DLQ };

// Both supported major versions
for (const [version, port, managementPort] of [['4', 5673, 15673], ['3.12', 5674, 15674]] as const) {
    const provider = new RabbitMQProvider();
    let admin: any;
    let channel: any;
    const name = (text: string) => `RabbitMQ ${version}: ${text}`;
    const read = async (queue: string) => (await provider.browse({ kind: 'queue', name: queue }, { limit: 200 })).messages;

    async function deadLetter(count: number, body = (i: number) => Buffer.from(`m${i}`), options: any = {}) {
        for (let i = 1; i <= count; i++) {
            // Published through an exchange with a second queue, which must not get resent messages
            channel.publish('mqx-events', 'order', body(i), { messageId: `id-${i}`, headers: { tenant: 'eu', n: i }, ...options });
        }
        await channel.waitForConfirms();
        const rejecting = await admin.createChannel();
        for (let i = 0; i < count; i++) {
            rejecting.reject(await rejecting.get(SOURCE), false);
        }
        await rejecting.close();
        for (let i = 0; i < 100 && (await channel.checkQueue(DLQ)).messageCount < count; i++) {
            await new Promise(resolve => setTimeout(resolve, 20));
        }
    }

    before(async () => {
        admin = await amqplib.connect(`amqp://guest:guest@localhost:${port}`);
        channel = await admin.createConfirmChannel();
        await provider.connect({ host: 'localhost', port, managementUrl: `http://localhost:${managementPort}`, username: 'guest', password: 'guest' });
    });
    beforeEach(async () => {
        for (const queue of [SOURCE, DLQ, 'mqx-audit']) {
            await channel.deleteQueue(queue);
        }
        await channel.assertExchange('mqx-events', 'topic');
        await channel.assertExchange('mqx-dlx', 'fanout');
        await channel.assertQueue(DLQ);
        await channel.assertQueue(SOURCE, { deadLetterExchange: 'mqx-dlx' });
        await channel.assertQueue('mqx-audit');
        await channel.bindQueue(DLQ, 'mqx-dlx', '');
        await channel.bindQueue(SOURCE, 'mqx-events', 'order');
        await channel.bindQueue('mqx-audit', 'mqx-events', '#');
    });
    after(async () => {
        for (const queue of [SOURCE, DLQ, 'mqx-audit', 'mqx-limited']) {
            await channel.deleteQueue(queue);
        }
        await channel.deleteExchange('mqx-events');
        await channel.deleteExchange('mqx-dlx');
        await provider.disconnect();
        await admin.close();
    });

    test(name('finds the dead-letter queue and shows why a message failed'), async () => {
        await deadLetter(2);
        const queues = await provider.listQueues('mqx-');
        const source = queues.find(q => q.name === SOURCE)!;
        assert.deepEqual(source.deadLetters?.map(d => [d.ref.name, d.sharedBy]), [[DLQ, [SOURCE]]]);
        assert.deepEqual(queues.find(q => q.name === DLQ)!.deadLetterOf, [SOURCE]);

        const [message] = await read(DLQ);
        assert.equal(message.deadLetter?.reason, 'rejected');
        assert.equal(message.deadLetter?.source?.name, SOURCE);
        assert.ok(Math.abs(message.deadLetter!.deadLetteredAt!.getTime() - Date.now()) < 60000);
    });

    test(name('resends only to the source queue, unchanged, and keeps the original'), async () => {
        const big = Buffer.alloc(200 * 1024, 'ü');
        await deadLetter(1, () => big, { correlationId: 'c1', contentType: 'text/x', priority: 3, headers: { bytes: Buffer.from([0, 255]), n: 1 } });
        const [dead] = await read(DLQ);
        const report = await runBulk(provider, { action: 'resend', from, keys: [dead.key!] });
        assert.equal(report.ok, 1);

        const [resent] = await read(SOURCE);
        assert.ok(big.equals(resent.payload as Buffer));
        assert.deepEqual(resent.properties.headers, { bytes: Buffer.from([0, 255]), n: 1 });
        assert.deepEqual([resent.correlationId, resent.properties.contentType, resent.properties.priority], ['c1', 'text/x', 3]);
        assert.equal((await read(DLQ)).length, 1);
        assert.equal((await read('mqx-audit')).length, 1, 'only the first publish reached the other queue');
    });

    test(name('resends an edited copy and removes the original'), async () => {
        await deadLetter(3);
        const dead = await read(DLQ);
        const report = await runBulk(provider, {
            action: 'resend', from, keys: [dead[1].key!], removeOriginal: true,
            edits: { body: 'fixed', headers: { tenant: null, retry: true } }
        });
        assert.deepEqual([report.ok, report.failed, report.notRemoved], [1, [], []]);
        const [resent] = await read(SOURCE);
        assert.equal(resent.payload.toString(), 'fixed');
        assert.deepEqual(resent.properties.headers, { n: 2, retry: true });
        assert.deepEqual((await read(DLQ)).map(m => m.payload.toString()).sort(), ['m1', 'm3']);
    });

    test(name('a message that cannot be delivered stays where it was'), async () => {
        await deadLetter(2);
        await channel.deleteQueue(SOURCE);
        const report = await runBulk(provider, { action: 'resend', from, limit: 2, removeOriginal: true });
        assert.equal(report.failed.length, 2);
        assert.match(report.failed[0].reason, /Check that the queue exists/);
        assert.equal((await read(DLQ)).length, 2);
    });

    test(name('browsing a quorum queue many times loses nothing, or says that it can'), async () => {
        await channel.deleteQueue('mqx-limited');
        await channel.assertQueue('mqx-limited', { durable: true, arguments: { 'x-queue-type': 'quorum', 'x-delivery-limit': 3 } });
        for (const body of ['a', 'b', 'c']) {
            channel.sendToQueue('mqx-limited', Buffer.from(body));
        }
        await channel.waitForConfirms();
        const ref: EntityRef = { kind: 'queue', name: 'mqx-limited' };
        if (version === '4') {
            for (let i = 0; i < 8; i++) {
                assert.deepEqual((await provider.browse(ref, { limit: 10 })).messages.map(m => m.payload.toString()), ['a', 'b', 'c']);
            }
        } else {
            assert.match((await provider.browse(ref, { limit: 10 })).warnings!.join(), /after 3 deliveries/);
        }
    });
}
