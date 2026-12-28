import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { describeMqQueue, fillTransmissionQueues, toQueueInfo } from '../../core/mqQueue';
import { buildQueueInquiry, parsePcf, PCF } from '../../core/pcf';
import { decodeMqText, parseTransmissionHeader } from '../../core/xqh';
import { queueActions } from '../../core/treeModel';

// Recorded from a real queue manager, because hand-made bytes would only test our own idea of the format
const recorded = JSON.parse(fs.readFileSync(path.join(__dirname, '../../../src/test/data/ibmmq.json'), 'utf8'));
const replies: Buffer[] = recorded.queueReplies.map((text: string) => Buffer.from(text, 'base64'));
const queues = replies.map(reply => toQueueInfo(parsePcf(reply).values));
fillTransmissionQueues(queues);
const queue = (name: string) => queues.find(q => q.name === name)!;

test('recorded replies give every queue type with its target', () => {
    assert.deepEqual(queue('ORDERS.REMOTE').remote, { queue: 'ORDERS.TARGET', queueManager: 'QM2', xmitQueue: 'QM2.XMIT' });
    assert.match(describeMqQueue(queue('ORDERS.REMOTE')), /^Remote → ORDERS\.TARGET @ QM2 via QM2\.XMIT$/);
    assert.equal(queue('ORDERS.ALIAS').queueKind, 'alias');
    assert.equal(queue('ORDERS.MODEL').queueKind, 'model');
    assert.equal(queue('QM2.XMIT').isTransmission, true);
    assert.equal(queue('DEV.QUEUE.1').queueKind, 'local');
    assert.equal(typeof queue('DEV.QUEUE.1').depth, 'number');
});

test('menus offer only what works on each queue type', () => {
    const offered = (name: string) => queueActions(queue(name), undefined).actions;
    assert.deepEqual(offered('ORDERS.REMOTE'), ['put', 'xmit', 'target']);
    assert.deepEqual(offered('QM2.XMIT'), ['browse']);
    assert.deepEqual(offered('ORDERS.MODEL'), []);
    assert.deepEqual(offered('DEV.QUEUE.1'), ['browse', 'put', 'clear']);
    assert.match(queueActions(queue('ORDERS.REMOTE'), undefined).why!, /not stored here/);
});

test('a reply that is cut short or in another format is refused, not misread', () => {
    assert.throws(() => parsePcf(replies[0].subarray(0, 20)), /too short/);
    assert.throws(() => parsePcf(replies[0].subarray(0, replies[0].length - 8)), /cut short/);
    assert.throws(() => parsePcf(Buffer.alloc(64)), /unknown format/);
});

test('a queue inquiry can be read back', () => {
    const message = parsePcf(buildQueueInquiry(PCF.CMD_INQUIRE_Q, 'ORDERS*'));
    assert.equal(message.command, PCF.CMD_INQUIRE_Q);
    assert.equal(message.values.get(PCF.CA_Q_NAME), 'ORDERS*');
    assert.equal(message.values.get(PCF.IA_Q_TYPE), PCF.QT_ALL);
});

test('a recorded transmission header is decoded', () => {
    const header = parseTransmissionHeader(Buffer.from(recorded.transmissionMessage, 'base64'))!;
    assert.deepEqual([header.targetQueue, header.targetQueueManager], ['STUCK.TARGET', 'QM3']);
    assert.equal(header.original.format, 'MQSTR');
    assert.ok(decodeMqText(header.body, header.original.codedCharSetId).length > 0);
    assert.equal(parseTransmissionHeader(Buffer.from('an ordinary message')), undefined);
});

test('text that is not valid in its code page is shown as hex', () => {
    assert.equal(decodeMqText(Buffer.from('é', 'utf8'), 1208), 'é');
    assert.equal(decodeMqText(Buffer.from([0xff, 0xfe]), 1208), 'ff fe');
});
