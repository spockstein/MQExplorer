import '../support/vscodeStub';
import { after, before, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { Kafka, logLevel } from 'kafkajs';
import { KafkaProvider } from '../../providers/KafkaProvider';

const TOPIC = `mqx-kafka-${process.pid}`;
const admin = new Kafka({ brokers: ['localhost:9092'], logLevel: logLevel.NOTHING }).admin();
const provider = new KafkaProvider();
const bodies = async (options: object) => (await provider.browseMessages(TOPIC, options)).map(m => m.payload.toString());

before(async () => {
    await admin.connect();
    await admin.createTopics({ topics: [{ topic: TOPIC, numPartitions: 3 }], waitForLeaders: true });
    await provider.connect({ brokers: ['localhost:9092'], clientId: 'mqx' });
});
after(async () => {
    await provider.disconnect();
    await admin.deleteTopics({ topics: [TOPIC] });
    await admin.disconnect();
});

test('an empty topic browses as empty', async () => assert.deepEqual(await bodies({ limit: 10 }), []));

test('connect, list, send, and browse the same pages twice', async () => {
    for (let i = 0; i < 12; i++) {
        await provider.putMessage(TOPIC, `m${i}`, { key: `k${i}`, headers: { tenant: 'eu' }, correlationId: 'c1' });
    }
    assert.equal((await provider.listQueues(TOPIC))[0].depth, 12);
    const first = await bodies({ limit: 5 });
    assert.deepEqual(await bodies({ limit: 5 }), first);
    assert.deepEqual([...first, ...await bodies({ limit: 10, startPosition: 5 })], Array.from({ length: 12 }, (_, i) => `m${i}`));
    const [message] = await provider.browseMessages(TOPIC, { limit: 1 });
    assert.deepEqual([message.properties.key, message.properties.headers?.tenant, message.correlationId], ['k0', 'eu', 'c1']);
});

test('browsing leaves no consumer group behind', async () => {
    const groups = async () => (await admin.listGroups()).groups.map(g => g.groupId).sort();
    const before = await groups();
    await provider.browseMessages(TOPIC, { limit: 1 });
    assert.deepEqual(await groups(), before);
});
