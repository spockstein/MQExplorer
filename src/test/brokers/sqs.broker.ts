import '../support/vscodeStub';
import { after, before, beforeEach, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { CreateQueueCommand, DeleteQueueCommand, GetQueueAttributesCommand, ReceiveMessageCommand, SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { AWSSQSProvider } from '../../providers/AWSSQSProvider';
import { runBulk } from '../../core/bulkRunner';
import type { EntityRef } from '../../providers/IMQProvider';

const params = { region: 'us-east-1', endpoint: 'http://localhost:9324', credentials: { accessKeyId: 'x', secretAccessKey: 'x' } };
const admin = new SQSClient(params);
const provider = new AWSSQSProvider();
const urls = new Map<string, string>();
const ref = (name: string): EntityRef => ({ kind: 'queue', name });

async function create(name: string, Attributes?: Record<string, string>): Promise<string> {
    const { QueueUrl } = await admin.send(new CreateQueueCommand({ QueueName: name, Attributes }));
    urls.set(name, QueueUrl!);
    return (await admin.send(new GetQueueAttributesCommand({ QueueUrl, AttributeNames: ['QueueArn'] }))).Attributes!.QueueArn!;
}

/** A source queue whose messages are dead-lettered after one receive. */
async function createPair(source: string, dead: string, fifo = false) {
    const type: Record<string, string> = fifo ? { FifoQueue: 'true' } : {};
    const deadLetterTargetArn = await create(dead, type);
    await create(source, { ...type, VisibilityTimeout: '0', RedrivePolicy: JSON.stringify({ deadLetterTargetArn, maxReceiveCount: 1 }) });
}

async function deadLetter(source: string, dead: string, count: number, extra: (i: number) => any = () => ({})) {
    await Promise.all(Array.from({ length: count }, (_, i) =>
        admin.send(new SendMessageCommand({ QueueUrl: urls.get(source), MessageBody: `m${i + 1}`, ...extra(i + 1) }))));
    for (let i = 0; i < 200 && (await provider.getCounts(ref(dead))).active < count; i++) {
        await admin.send(new ReceiveMessageCommand({ QueueUrl: urls.get(source), MaxNumberOfMessages: 10 }));
    }
    assert.equal((await provider.getCounts(ref(dead))).active, count);
}

const bodies = async (queue: string, limit = 100) =>
    (await provider.browse(ref(queue), { limit })).messages.map(m => m.payload as string).sort();
const cleanUp = async () => {
    await Promise.all([...urls.values()].map(QueueUrl => admin.send(new DeleteQueueCommand({ QueueUrl }))));
    urls.clear();
};

before(() => provider.connect(params));
beforeEach(cleanUp);
after(async () => {
    await cleanUp();
    await provider.disconnect();
    admin.destroy();
});

test('deletes the selected messages and reports the ones that are gone', async () => {
    await create('mqx-delete');
    for (let i = 1; i <= 5; i++) {
        await provider.putMessage('mqx-delete', `m${i}`);
    }
    const page = await provider.browseMessages('mqx-delete', { limit: 10 });
    const key = (body: string) => page.find(m => m.payload === body)!.key!;
    await assert.rejects(provider.deleteMessages('mqx-delete', [key('m1'), 'not-there', key('m3')]), /2 of 3 messages deleted/);
    assert.deepEqual(await bodies('mqx-delete'), ['m2', 'm4', 'm5']);
});

test('messages are visible again as soon as a page has loaded, and pages do not repeat', async () => {
    await create('mqx-page');
    await Promise.all(Array.from({ length: 25 }, (_, i) => provider.putMessage('mqx-page', `m${i}`)));
    const first = await provider.browse(ref('mqx-page'), { limit: 15 });
    const counts = await provider.getCounts(ref('mqx-page'));
    assert.deepEqual([counts.active, counts.inFlight], [25, 0]);
    const second = await provider.browse(ref('mqx-page'), { limit: 15, cursor: first.nextCursor });
    assert.equal(second.nextCursor, undefined);
    assert.equal(new Set([...first.messages, ...second.messages].map(m => m.key)).size, 25);
});

test('finds dead letters and resends them with every attribute type', async () => {
    await createPair('mqx-orders', 'mqx-orders-dead');
    const MessageAttributes = {
        bytes: { DataType: 'Binary', BinaryValue: Buffer.from([0, 200, 255]) },
        n: { DataType: 'Number', StringValue: '7' }, tenant: { DataType: 'String', StringValue: 'eu' }
    };
    await deadLetter('mqx-orders', 'mqx-orders-dead', 3, () => ({ MessageAttributes }));
    const queues = await provider.listQueues('mqx-orders');
    assert.deepEqual(queues.find(q => q.name === 'mqx-orders')!.deadLetters, [{ ref: ref('mqx-orders-dead'), count: 3, sharedBy: ['mqx-orders'] }]);
    assert.deepEqual(queues.find(q => q.name === 'mqx-orders-dead')!.deadLetterOf, ['mqx-orders']);

    const page = (await provider.browse(ref('mqx-orders-dead'), { limit: 10 })).messages;
    assert.equal(page[0].deadLetter?.source?.name, 'mqx-orders');
    const kept = await runBulk(provider, { action: 'resend', from: ref('mqx-orders-dead'), keys: [page[0].key!] });
    assert.deepEqual([kept.ok, kept.skipped], [1, []]);
    const { Messages } = await admin.send(new ReceiveMessageCommand({ QueueUrl: urls.get('mqx-orders'), MessageAttributeNames: ['All'] }));
    assert.equal(Messages![0].Body, page[0].payload);
    assert.deepEqual([...Messages![0].MessageAttributes!.bytes.BinaryValue!], [0, 200, 255]);
    assert.deepEqual([Messages![0].MessageAttributes!.n.DataType, Messages![0].MessageAttributes!.n.StringValue], ['Number', '7']);
    assert.equal((await provider.getCounts(ref('mqx-orders-dead'))).active, 3, 'the original is kept');

    const moved = await runBulk(provider, {
        action: 'resend', from: ref('mqx-orders-dead'), keys: [page[1].key!], removeOriginal: true, edits: { body: 'fixed', headers: { tenant: null, n: 8 } }
    });
    assert.deepEqual([moved.ok, moved.failed, moved.notRemoved], [1, [], []]);
    assert.equal((await provider.getCounts(ref('mqx-orders-dead'))).active, 2);
    assert.ok((await bodies('mqx-orders')).includes('fixed'));
});

test('resends FIFO messages in order with a new deduplication ID', async () => {
    await createPair('mqx-o.fifo', 'mqx-o-dead.fifo', true);
    await deadLetter('mqx-o.fifo', 'mqx-o-dead.fifo', 5, i => ({ MessageGroupId: `g${i}`, MessageDeduplicationId: `d${i}` }));
    const report = await runBulk(provider, { action: 'resend', from: ref('mqx-o-dead.fifo'), limit: 5, removeOriginal: true });
    // The same IDs within five minutes would be discarded
    assert.deepEqual([report.ok, report.failed], [5, []]);
    assert.equal((await provider.getCounts(ref('mqx-o.fifo'))).active, 5);
    assert.equal((await provider.getCounts(ref('mqx-o-dead.fifo'))).active, 0);
    await assert.rejects(provider.putMessage('mqx-o.fifo', 'x'), /message group ID/);
});

test('redrives every message, and a redrive can be cancelled', async () => {
    await createPair('mqx-r', 'mqx-r-dead');
    await deadLetter('mqx-r', 'mqx-r-dead', 60);
    const cancelled = await provider.startRedrive(ref('mqx-r-dead'), { maxPerSecond: 10 });
    assert.equal((await cancelled.status()).running, true);
    await cancelled.cancel();
    assert.equal((await cancelled.status()).running, false);
    const left = (await provider.getCounts(ref('mqx-r-dead'))).active;
    assert.ok(left > 0, 'cancelled before the end');

    const task = await provider.startRedrive(ref('mqx-r-dead'));
    for (let i = 0; i < 100 && (await task.status()).running; i++) {
        await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.equal((await provider.getCounts(ref('mqx-r-dead'))).active, 0);
});
