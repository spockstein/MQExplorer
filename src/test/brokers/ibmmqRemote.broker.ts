import '../support/vscodeStub';
import { after, before, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { IBMMQProvider } from '../../providers/IBMMQProvider';
import type { QueueInfo } from '../../providers/IMQProvider';

const app = { queueManager: 'QM1', host: 'localhost', port: 1415, channel: 'DEV.APP.SVRCONN', username: 'app', password: 'passw0rd' };
const admin = { ...app, channel: 'DEV.ADMIN.SVRCONN', username: 'admin' };
const qm1 = new IBMMQProvider();
const qm2 = new IBMMQProvider();
const names = ['DEV.QUEUE.1', 'ORDERS.REMOTE', 'STUCK.REMOTE', 'ORDERS.ALIAS', 'ORDERS.MODEL', 'QM2.XMIT', 'QM3'];

async function eventually<T>(read: () => Promise<T>, ok: (value: T) => boolean): Promise<T> {
    const end = Date.now() + 20000;
    for (;;) {
        const value = await read();
        if (ok(value) || Date.now() > end) {
            return value;
        }
        await new Promise(resolve => setTimeout(resolve, 250));
    }
}

before(async () => {
    await Promise.all([qm1.connect(admin), qm2.connect({ ...admin, queueManager: 'QM2', port: 1416 })]);
    await qm2.clearQueue('ORDERS.TARGET');
});
after(() => Promise.all([qm1.disconnect(), qm2.disconnect()]));

function checkTypes(queues: QueueInfo[]) {
    const find = (name: string) => queues.find(q => q.name === name)!;
    assert.equal(find('DEV.QUEUE.1').queueKind, 'local');
    assert.equal(typeof find('DEV.QUEUE.1').depth, 'number');
    assert.deepEqual(find('ORDERS.REMOTE').remote, { queue: 'ORDERS.TARGET', queueManager: 'QM2', xmitQueue: 'QM2.XMIT' });
    // No transmission queue is named, so the one named after the queue manager is used
    assert.deepEqual(find('STUCK.REMOTE').remote, { queue: 'STUCK.TARGET', queueManager: 'QM3', xmitQueue: 'QM3' });
    assert.equal(find('ORDERS.ALIAS').aliasTarget, 'DEV.QUEUE.1');
    assert.equal(find('ORDERS.MODEL').queueKind, 'model');
    assert.equal(find('QM2.XMIT').isTransmission, true);
}

test('lists every queue type with admin commands', async () => {
    const queues = await qm1.listQueues();
    checkTypes(queues);
    assert.equal(queues.some(q => q.name.startsWith('SYSTEM.') || q.name.startsWith('MQEXPLORER.')), false);
});

test('lists every queue type from known queues, and says why one cannot be read', async () => {
    const provider = new IBMMQProvider();
    await provider.connect({ ...admin, knownQueues: [...names, 'NO.SUCH.QUEUE'] });
    try {
        const queues = await provider.listQueues();
        checkTypes(queues);
        assert.match(queues.find(q => q.name === 'NO.SUCH.QUEUE')!.unreadable!, /2085/);
    } finally {
        await provider.disconnect();
    }
});

test('a user without admin rights is told what to do, and can use known queues', async () => {
    const provider = new IBMMQProvider();
    await provider.connect(app);
    try {
        await assert.rejects(provider.listQueues(), /Known Queues/);
    } finally {
        await provider.disconnect();
    }
    await provider.connect({ ...app, knownQueues: names });
    try {
        checkTypes(await provider.listQueues());
    } finally {
        await provider.disconnect();
    }
});

test('a message put to a remote queue arrives on the other queue manager', async () => {
    await qm1.putMessage('ORDERS.REMOTE', 'over the channel', { correlationId: 'order-1' });
    const arrived = await eventually(() => qm2.browseMessages('ORDERS.TARGET'), m => m.length > 0);
    assert.equal(arrived[0]?.payload, 'over the channel');
    assert.equal(Buffer.from(arrived[0].correlationId!, 'hex').toString().replace(/\0/g, ''), 'order-1');
});

test('reading from a remote queue is refused with an explanation', async () => {
    for (const run of [qm1.browseMessages('ORDERS.REMOTE'), qm1.clearQueue('ORDERS.REMOTE'), qm1.deleteMessage('ORDERS.REMOTE', '0')]) {
        await assert.rejects(run, /remote queue.*2045/);
    }
    await assert.rejects(qm1.getQueueDepth('ORDERS.REMOTE'), /no depth/);
});

test('a waiting message shows its destination, and cannot be deleted', async () => {
    await qm1.putMessage('STUCK.REMOTE', 'waiting {"a":1}');
    const [message] = (await qm1.browseMessages('QM3', { limit: 100 })).slice(-1);
    assert.equal(message.payload, 'waiting {"a":1}');
    assert.equal(message.properties.targetQueue, 'STUCK.TARGET');
    assert.equal(message.properties.targetQueueManager, 'QM3');
    assert.equal(message.properties.original.format, 'MQSTR');
    await assert.rejects(qm1.deleteMessage('QM3', message.key!), /transmission queue/);
    await assert.rejects(qm1.clearQueue('QM3'), /transmission queue/);
});

test('a transmission queue can be browsed while its channel runs', async () => {
    await qm1.putMessage('ORDERS.REMOTE', 'starts the channel');
    await eventually(() => qm2.browseMessages('ORDERS.TARGET'), m => m.some(x => x.payload === 'starts the channel'));
    assert.deepEqual(await qm1.browseMessages('QM2.XMIT'), []);
});

test('browse pages, and an empty message does not end it', async () => {
    await qm1.clearQueue('DEV.QUEUE.2');
    for (const body of ['a', '', 'c']) {
        await qm1.putMessage('DEV.QUEUE.2', body);
    }
    assert.deepEqual((await qm1.browseMessages('DEV.QUEUE.2')).map(m => m.payload), ['a', '', 'c']);
    assert.deepEqual((await qm1.browseMessages('DEV.QUEUE.2', { limit: 2, startPosition: 2 })).map(m => m.payload), ['c']);
    await qm1.clearQueue('DEV.QUEUE.2');
});
