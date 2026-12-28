import '../support/vscodeStub';
import { after, before, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { ActiveMQProvider } from '../../providers/ActiveMQProvider';

const QUEUE = `mqx-activemq-${process.pid}`;
const provider = new ActiveMQProvider();

/** Asked from the broker's own console, so the check does not depend on the provider. */
async function jolokia(kind: string, rest: string): Promise<any> {
    const bean = `org.apache.activemq:type=Broker,brokerName=localhost${rest}`;
    const response = await fetch(`http://localhost:8161/api/jolokia/${kind}/${bean}`, {
        headers: { Authorization: `Basic ${Buffer.from('admin:admin').toString('base64')}`, Origin: 'http://localhost' }
    });
    return ((await response.json()) as any).value;
}
const size = () => jolokia('read', `,destinationType=Queue,destinationName=${QUEUE}/QueueSize`);

before(() => provider.connect({ host: 'localhost', port: 61613, connectHeaders: { host: '/', login: 'admin', passcode: 'admin' } }));
after(async () => {
    await provider.disconnect();
    await jolokia('exec', `/removeQueue/${QUEUE}`);
});

test('send, list and browse', async () => {
    for (let i = 0; i < 12; i++) {
        await provider.putMessage(QUEUE, `m${i}`, { correlationId: 'c1', headers: { tenant: 'eu' } });
    }
    assert.ok((await provider.listQueues()).some(q => q.name === QUEUE));
    assert.ok(!(await provider.listQueues()).some(q => q.name === 'ActiveMQ.Management' && q.depth), 'no management requests');
    const all = await provider.browseMessages(QUEUE, { limit: 50 });
    assert.deepEqual(all.map(m => m.payload.toString()), Array.from({ length: 12 }, (_, i) => `m${i}`));
    assert.deepEqual([all[0].correlationId, all[0].properties.headers?.tenant], ['c1', 'eu']);
});

test('browsing never takes a message, now or later', async () => {
    assert.equal((await provider.browseMessages(QUEUE, { limit: 5 })).length, 5);
    const next = await provider.browseMessages(QUEUE, { limit: 5, startPosition: 5 });
    assert.deepEqual(next.map(m => m.payload.toString()), ['m5', 'm6', 'm7', 'm8', 'm9']);
    await provider.putMessage(QUEUE, 'later');
    await new Promise(resolve => setTimeout(resolve, 500));
    assert.equal(await size(), 13);
});

test('binary content survives', async () => {
    const bytes = Buffer.from([0xff, 0x00, 0xfe, 0x80]);
    await provider.putMessage(QUEUE, bytes);
    const all = await provider.browseMessages(QUEUE, { limit: 50 });
    assert.deepEqual(Buffer.from(all[all.length - 1].payload as Buffer), bytes);
});
