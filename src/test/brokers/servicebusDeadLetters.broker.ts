import '../support/vscodeStub';
import { after, before, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { ServiceBusAdministrationClient, ServiceBusClient, ServiceBusMessage } from '@azure/service-bus';
import { AzureServiceBusProvider } from '../../providers/AzureServiceBusProvider';
import { runBulk } from '../../core/bulkRunner';
import type { EntityRef, Message } from '../../providers/IMQProvider';

const connectionString = 'Endpoint=sb://localhost;SharedAccessKeyName=RootManageSharedAccessKey;SharedAccessKey=SAS_KEY_VALUE;UseDevelopmentEmulator=true;';
const provider = new AzureServiceBusProvider();
const client = new ServiceBusClient(connectionString);
const queue = (name: string, subQueue?: 'deadLetter'): EntityRef => ({ kind: 'queue', name, subQueue });
let admin: ServiceBusAdministrationClient;

async function deadLetter(send: string, receive: [string] | [string, string], messages: ServiceBusMessage[]) {
    const sender = client.createSender(send);
    for (let i = 0; i < messages.length; i += 100) {
        await sender.sendMessages(messages.slice(i, i + 100));
    }
    await sender.close();
    const receiver = receive.length === 2 ? client.createReceiver(receive[0], receive[1]) : client.createReceiver(receive[0]);
    for (let done = 0; done < messages.length;) {
        const batch = await receiver.receiveMessages(messages.length - done, { maxWaitTimeInMs: 3000 });
        await Promise.all(batch.map(m => receiver.deadLetterMessage(m, { deadLetterReason: 'BadOrder', deadLetterErrorDescription: 'No customer' })));
        done += batch.length;
    }
    await receiver.close();
}
const read = async (ref: EntityRef): Promise<Message[]> => (await provider.browse(ref, { limit: 500 })).messages;

before(async () => {
    await provider.connect({ connectionString });
    admin = (provider as any).adminClient;
    const names: string[] = [];
    for await (const q of admin.listQueues()) { names.push(q.name); }
    for (const name of ['mqx-a', 'mqx-dup'].filter(n => names.includes(n))) { await admin.deleteQueue(name); }
    if (await admin.topicExists('mqx-topic')) { await admin.deleteTopic('mqx-topic'); }
    await admin.createQueue('mqx-a');
    await admin.createQueue('mqx-dup', { requiresDuplicateDetection: true });
    await admin.createTopic('mqx-topic');
    await admin.createSubscription('mqx-topic', 'one');
    await admin.createSubscription('mqx-topic', 'two');
});
after(async () => {
    await admin.deleteQueue('mqx-a');
    await admin.deleteQueue('mqx-dup');
    await admin.deleteTopic('mqx-topic');
    await client.close();
    await provider.disconnect();
});

test('pages through dead letters of a queue and resends them unchanged', async () => {
    const when = new Date('2026-01-02T03:04:05Z');
    await deadLetter('mqx-a', ['mqx-a'], [
        { body: Buffer.from('{"a": 1}'), messageId: 'same', subject: 's', applicationProperties: { n: 1.5, ok: true, when } },
        { body: Buffer.from([0, 255, 1]), messageId: 'same', sessionId: 'x' },
        { body: { typed: [1, 2] }, bodyType: 'value' } as any
    ]);
    const dead = queue('mqx-a', 'deadLetter');
    const first = await provider.browse(dead, { limit: 2 });
    const second = await provider.browse(dead, { limit: 2, cursor: first.nextCursor });
    const all = [...first.messages, ...second.messages];
    assert.equal(new Set(all.map(m => m.key)).size, 3);
    assert.deepEqual([all[0].deadLetter!.reason, all[0].deadLetter!.description], ['BadOrder', 'No customer']);
    const listed = (await provider.listQueues()).find(q => q.name === 'mqx-a')!;
    // The emulator gives no counts, and an unknown count must not show as 0
    assert.equal(listed.deadLetters![0].count, undefined);

    const report = await runBulk(provider, { action: 'resend', from: dead, keys: all.map(m => m.key!), removeOriginal: true });
    assert.deepEqual([report.ok, report.failed, report.notRemoved, report.skipped], [3, [], [], []]);
    assert.equal((await read(dead)).length, 0);

    const receiver = client.createReceiver('mqx-a', { skipParsingBodyAsJson: true, skipConvertingDate: true, receiveMode: 'receiveAndDelete' });
    const got = await receiver.receiveMessages(3, { maxWaitTimeInMs: 3000 });
    while (got.length < 3) { got.push(...await receiver.receiveMessages(3, { maxWaitTimeInMs: 3000 })); }
    await receiver.close();
    const json = got.find(m => m.subject === 's')!;
    assert.equal(json.body.toString(), '{"a": 1}');
    assert.deepEqual({ ...json.applicationProperties }, { n: 1.5, ok: true, when });
    assert.ok(Buffer.from([0, 255, 1]).equals(got.find(m => m.sessionId === 'x')!.body));
    const value = got.find(m => !m.subject && !m.sessionId)!;
    assert.equal(value._rawAmqpMessage.bodyType, 'value');
    assert.deepEqual(value.body, { typed: [1, 2] });
});

test('a subscription resends to its topic, which the preview says', async () => {
    await deadLetter('mqx-topic', ['mqx-topic', 'one'], [{ body: Buffer.from('t1') }]);
    const from: EntityRef = { kind: 'subscription', topicName: 'mqx-topic', name: 'one', subQueue: 'deadLetter' };
    const page = await read(from);
    const preview = await provider.previewResend(from, page);
    assert.deepEqual(preview.targets, [{ name: 'mqx-topic', count: 1 }]);
    assert.match(preview.warnings.join(), /every matching subscription/);
    const report = await runBulk(provider, { action: 'resend', from, keys: [page[0].key!], removeOriginal: true, edits: { body: 'fixed' } });
    assert.equal(report.ok, 1);
    const live = { kind: 'subscription', topicName: 'mqx-topic' } as const;
    assert.deepEqual((await read({ ...live, name: 'one' })).map(m => m.payload.toString()), ['fixed']);
    assert.deepEqual((await read({ ...live, name: 'two' })).map(m => m.payload.toString()), ['t1', 'fixed']);
    assert.equal((await provider.listSubscriptions('mqx-topic')).find(s => s.name === 'two')!.name, 'two');
});

test('duplicate detection does not swallow a resend', async () => {
    await deadLetter('mqx-dup', ['mqx-dup'], [{ body: Buffer.from('once'), messageId: 'order-1' }]);
    const from = queue('mqx-dup', 'deadLetter');
    const page = await read(from);
    assert.match((await provider.previewResend(from, page)).warnings.join(), /new message ID/);
    await runBulk(provider, { action: 'resend', from, keys: [page[0].key!], removeOriginal: true });
    const [copy] = await read(queue('mqx-dup'));
    assert.equal(copy.payload.toString(), 'once');
    assert.equal(copy.properties.applicationProperties['mqexplorer-original-message-id'], 'order-1');
});
