import '../support/vscodeStub';
import { after, before, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { ServiceBusClient } from '@azure/service-bus';
import { AzureServiceBusProvider } from '../../providers/AzureServiceBusProvider';

// The queue in test-env/servicebus-config.json allows 3 deliveries
const QUEUE = 'delete-test';
const connectionString = 'Endpoint=sb://localhost;SharedAccessKeyName=RootManageSharedAccessKey;SharedAccessKey=SAS_KEY_VALUE;UseDevelopmentEmulator=true;';
const provider = new AzureServiceBusProvider();
const client = new ServiceBusClient(connectionString);

/** Empties the dead-letter queue and returns how many messages it held. */
const drainDeadLetters = async () => {
    const receiver = client.createReceiver(QUEUE, { subQueueType: 'deadLetter', receiveMode: 'receiveAndDelete' });
    try {
        let count = 0;
        for (;;) {
            const batch = await receiver.receiveMessages(100, { maxWaitTimeInMs: 3000 });
            if (batch.length === 0) {
                return count;
            }
            count += batch.length;
        }
    } finally {
        await receiver.close();
    }
};
const setDeliveryLimit = (getQueue: () => Promise<any>) => { (provider as any).adminClient = { getQueue }; };
const browse = () => provider.browseMessages(QUEUE, { limit: 100 });

before(async () => {
    await provider.connect({ connectionString });
    await provider.clearQueue(QUEUE);
    // The SDK cannot reach the emulator's admin API, which has no TLS
    setDeliveryLimit(async () => ({ maxDeliveryCount: 3 }));
});
after(async () => {
    await provider.clearQueue(QUEUE);
    await client.close();
    await provider.disconnect();
});

test('deletes only the selected messages and never dead-letters the others', async () => {
    await drainDeadLetters();
    const sender = client.createSender(QUEUE);
    // Every message has the same ID, which must not confuse the delete
    await sender.sendMessages(Array.from({ length: 20 }, (_, i) => ({ body: `m${i + 1}`, messageId: 'same' })));
    await sender.close();

    let page = await browse();
    assert.equal(page.length, 20);
    await provider.deleteMessage(QUEUE, page[14].key!);

    page = await browse();
    assert.equal(page.length, 19);
    assert.equal(page.some(m => m.payload === 'm15'), false);
    assert.ok(page.every(m => (m.properties.deliveryCount || 0) <= 1), 'a delivery count rose by more than one');

    // Second pass takes the messages in front to two of three deliveries
    await provider.deleteMessages(QUEUE, [page[15].key!, page[17].key!]);
    page = await browse();
    assert.equal(page.length, 17);

    // A third pass would dead-letter them, so it has to be refused
    await assert.rejects(provider.deleteMessage(QUEUE, page[16].key!), /Nothing was deleted/);
    assert.equal((await browse()).length, 17);
    assert.equal(await drainDeadLetters(), 0);

    // Without a known limit nothing in front of the message may be read
    setDeliveryLimit(async () => { throw new Error('no access'); });
    await assert.rejects(provider.deleteMessage(QUEUE, page[16].key!), /could not be read/);

    // The first message has nothing in front of it, so it can still go
    await provider.deleteMessage(QUEUE, page[0].key!);
    await assert.rejects(provider.deleteMessage(QUEUE, page[0].key!), /no longer on the queue/);
    assert.equal((await browse()).length, 16);
});
