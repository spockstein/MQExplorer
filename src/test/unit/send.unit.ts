import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { editableHeaders, hexDump, isText, toDetails, toEdits, toRow } from '../../core/messageView';
import { sendForm, toProperties } from '../../core/sendFields';
import { findSecrets, parseTemplate } from '../../core/template';
import type { Message } from '../../providers/IMQProvider';

const noFile = async (): Promise<string> => { throw new Error('not expected'); };
const names = (type: string, topic = false, name = 'q') => new Set(sendForm(type, { topic, name }).fields.map(f => f.name));
const template = (value: object) => JSON.stringify({ $schema: 'mqexplorer-template-v1', ...value });

test('a template fills the fields of its broker and sends the rest as headers', async () => {
    const text = template({
        name: 'Order created', body: { orderId: '123' }, contentType: 'application/json',
        properties: { subject: 'order.created', tenant: 'eu' }, rabbitmq: { routingKey: 'orders.created' }, awssqs: { messageGroupId: 'orders' }
    });
    const rabbit = await parseTemplate(text, 'rabbitmq', names('rabbitmq', true), noFile);
    assert.deepEqual(rabbit.fields, { contentType: 'application/json', routingKey: 'orders.created' });
    assert.deepEqual(rabbit.headers, { subject: 'order.created', tenant: 'eu' });
    assert.deepEqual(JSON.parse(rabbit.body), { orderId: '123' });
    const bus = await parseTemplate(text, 'azureservicebus', names('azureservicebus'), noFile);
    assert.equal(bus.fields.subject, 'order.created');
    assert.deepEqual(bus.headers, { tenant: 'eu' });
    const fifo = await parseTemplate(text, 'awssqs', names('awssqs', false, 'q.fifo'), noFile);
    assert.equal(fifo.fields.messageGroupId, 'orders');
});

test('any other file is the body, byte for byte', async () => {
    for (const text of ['{"a": 1.0}', '[1,2]', 'plain text', '<a/>']) {
        assert.equal((await parseTemplate(text, 'rabbitmq', names('rabbitmq'), noFile)).body, text);
    }
});

test('broken templates are refused with a reason', async () => {
    const parse = (text: string) => parseTemplate(text, 'rabbitmq', names('rabbitmq'), noFile);
    await assert.rejects(parse('{"$schema": "mqexplorer-template-v1", '), /not valid JSON/);
    await assert.rejects(parse(template({ body: 'a', bodyFile: 'b' })), /not both/);
    await assert.rejects(parse(template({ properties: [] })), /must be a JSON object/);
});

test('secrets are pointed out by place, never by value', async () => {
    assert.deepEqual(findSecrets({ user: { password: 'hunter2' }, a: ['AKIAABCDEFGHIJKLMNOP'], tokens: 5, passwordless: true }), ['user.password', 'a.0']);
    assert.deepEqual(findSecrets('Endpoint=sb://x;SharedAccessKey=abc'), ['the body']);
    const { warnings } = await parseTemplate(template({ body: { apiKey: 'zzz' } }), 'rabbitmq', names('rabbitmq'), noFile);
    assert.match(warnings[0], /body\.apiKey/);
    assert.ok(!warnings[0].includes('zzz'));
});

test('the form refuses missing and wrong values, and leaves out empty ones', () => {
    const fifo = sendForm('awssqs', { topic: false, name: 'q.fifo' });
    assert.throws(() => toProperties(fifo, {}, ''), /message group ID/i);
    assert.deepEqual(toProperties(fifo, { messageGroupId: 'g', contentType: '' }, '{"n": 1}'), { messageGroupId: 'g', headers: { n: 1 } });
    const rabbit = sendForm('rabbitmq', { topic: false, name: 'q' });
    assert.throws(() => toProperties(rabbit, { priority: 'high' }, ''), /whole number/);
    assert.throws(() => toProperties(rabbit, {}, '[1]'), /JSON object/);
    assert.throws(() => toProperties(rabbit, {}, '{'), /not valid JSON/);
    assert.equal(names('rabbitmq').has('routingKey'), false);
});

const message: Message = {
    id: 'm', payload: Buffer.from('{"a":1}'), timestamp: new Date(NaN),
    properties: { headers: { tenant: 'eu', n: 1, blob: Buffer.from('x'), 'x-death': [], 'x-first-death-queue': 'q' } }
};

test('only what the user changed is sent as an edit', () => {
    assert.deepEqual(editableHeaders(message), { tenant: 'eu', n: 1 });
    assert.deepEqual(toEdits(message, '{"a":1}', { tenant: 'eu', n: 1 }), {});
    assert.deepEqual(toEdits(message, '{"a":2}', { n: 2, added: true }), { body: '{"a":2}', headers: { n: 2, added: true, tenant: null } });
    assert.throws(() => toEdits(message, undefined, { n: { deep: 1 } }), /Header "n"/);
});

test('rows are short, and large or binary bodies are not shown as text', () => {
    const large: Message = { id: 'l', payload: Buffer.alloc(300000, 'a'), properties: {} };
    assert.equal(toRow(large, false).preview.length, 200);
    assert.equal(toRow(message, false).time, '');
    const details = toDetails(large, 1000, false);
    assert.deepEqual([details.omitted, details.body, details.hex], [true, '', '']);
    assert.equal((toDetails(large, 1000, true).body as string).length, 300000);
    assert.equal(isText(Buffer.from([0xff, 0xfe])), false);
    assert.equal(hexDump(Buffer.from('Hi\n')), `00000000  ${'48 69 0a'.padEnd(47)}  Hi.`);
});
