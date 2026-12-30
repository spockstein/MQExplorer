import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { describeMqQueue, fillTransmissionQueues, toQueueInfo } from '../../core/mqQueue';
import { buildQueueInquiry, parsePcf, PCF } from '../../core/pcf';
import { decodeMqText, parseTransmissionHeader, skipMqHeaders } from '../../core/xqh';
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

test('plain text stays readable whatever its code page says, and EBCDIC becomes hex', () => {
    const xml = '<order><name>Jose</name></order>';
    for (const page of [1208, 819, 437, 850, 912, 1250, 5348, 954, 99999, 0, -2]) {
        assert.equal(decodeMqText(Buffer.from(xml), page), xml, String(page));
    }
    assert.match(decodeMqText(Buffer.from('<name>Jos\u00e9</name>', 'latin1'), 1208), /^<name>Jos.<\/name>$/);
    assert.equal(decodeMqText(Buffer.from('4c9699848599', 'hex'), 500), '4c 96 99 84 85 99');
});

test('the body after dead-letter and JMS headers is found, in both byte orders', () => {
    const xml = Buffer.from('<order/>');
    for (const big of [true, false]) {
        const int = (buffer: Buffer, value: number, at: number) => big ? buffer.writeInt32BE(value, at) : buffer.writeInt32LE(value, at);
        const folder = Buffer.from('<jms><Dst>queue:///A</Dst></jms>');
        const rfh2 = Buffer.alloc(40 + folder.length, ' ');
        rfh2.write('RFH ', 0); int(rfh2, 2, 4); int(rfh2, rfh2.length, 8); int(rfh2, 273, 12); int(rfh2, 1208, 16);
        rfh2.write('MQSTR   ', 20); int(rfh2, 0, 28); int(rfh2, 1208, 32); int(rfh2, folder.length, 36); folder.copy(rfh2, 40);
        const dead = Buffer.alloc(172, ' ');
        dead.write('DLH ', 0); int(dead, 1, 4); int(dead, 2053, 8); dead.write('ORDERS', 12); dead.write('QM1', 60);
        int(dead, 273, 108); int(dead, -2, 112); dead.write('MQHRF2  ', 116);
        const found = skipMqHeaders(Buffer.concat([dead, rfh2, xml]), 'MQDEAD', 819);
        assert.deepEqual([found.body.toString(), found.format, found.codedCharSetId], ['<order/>', 'MQSTR', 1208]);
        assert.deepEqual(found.headers, { deadLetterReason: 2053, deadLetterQueue: 'ORDERS', deadLetterQueueManager: 'QM1', rfh2: folder.toString() });
        // A damaged length must not hide or lose anything
        int(rfh2, 9999, 8);
        assert.equal(skipMqHeaders(rfh2, 'MQHRF2', 819).body, rfh2);
    }
});
