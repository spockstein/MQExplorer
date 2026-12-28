import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { findDeadLetterQueues, readDeathHistory, withoutBrokerHeaders } from '../../core/rabbitDeadLetters';
import { deadLetterNodes, queueDescription, subscriptionDescription } from '../../core/treeModel';

const bind = (source: string, destination: string, routing_key = '', destination_type = 'queue') =>
    ({ source, destination, routing_key, destination_type });
const source = (name: string, exchange?: string, key?: string) => ({
    name, arguments: { ...(exchange !== undefined && { 'x-dead-letter-exchange': exchange }), ...(key && { 'x-dead-letter-routing-key': key }) }
});

test('dead-letter queues are found through each exchange type', () => {
    const found = findDeadLetterQueues(
        [source('a', 'direct', 'k'), source('b', 'topic', 'eu.orders'), source('c', 'fan', 'any'), source('d', '', 'dead'),
            source('e', 'chain', 'k'), source('plain'), { name: 'dead' },
            { name: 'policy', arguments: {}, effective_policy_definition: { 'dead-letter-exchange': 'fan' } }],
        [{ name: 'direct', type: 'direct' }, { name: 'topic', type: 'topic' }, { name: 'fan', type: 'fanout' }, { name: 'chain', type: 'direct' }],
        [bind('direct', 'dead', 'k'), bind('direct', 'other', 'x'), bind('topic', 'eu', 'eu.#'), bind('topic', 'us', 'us.*'),
            bind('fan', 'all'), bind('chain', 'direct', 'k', 'exchange')]);
    const queues = (name: string) => found.get(name)?.queues;
    assert.deepEqual([queues('a'), queues('b'), queues('c'), queues('d'), queues('e'), queues('policy')],
        [['dead'], ['eu'], ['all'], ['dead'], ['dead'], ['all']]);
    assert.equal(found.has('plain'), false);
});

test('a dead-letter exchange without a queue is a warning', () => {
    const found = findDeadLetterQueues([source('a', 'gone'), source('b', 'empty')], [{ name: 'empty', type: 'fanout' }], []);
    assert.match(found.get('a')!.warning!, /no exchange "gone"/);
    assert.match(found.get('b')!.warning!, /no matching queue/);
});

test('exchanges that point at each other do not hang the search', () => {
    const found = findDeadLetterQueues([source('a', 'x')], [{ name: 'x', type: 'fanout' }, { name: 'y', type: 'fanout' }],
        [bind('x', 'y', '', 'exchange'), bind('y', 'x', '', 'exchange')]);
    assert.deepEqual(found.get('a')!.queues, []);
});

test('the death history is read and never sent on', () => {
    const headers = {
        'x-death': [{ queue: 'orders', reason: 'rejected', count: 2, time: { '!': 'timestamp', value: 1700000000 } }],
        'x-first-death-queue': 'orders', 'x-delivery-count': 3, CC: ['x'], tenant: 'eu'
    };
    const info = readDeathHistory(headers)!;
    assert.deepEqual([info.reason, info.source!.name, info.deliveryCount, info.history![0].count], ['rejected', 'orders', 3, 2]);
    assert.equal(info.deadLetteredAt!.getTime(), 1700000000000);
    assert.deepEqual(withoutBrokerHeaders(headers), { tenant: 'eu' });
});

test('the tree shows counts, shared queues and unknown counts honestly', () => {
    const dl = (count: number | undefined, sharedBy = ['orders']) => ({ ref: { kind: 'queue' as const, name: 'dlq' }, count, sharedBy });
    assert.equal(queueDescription({ name: 'orders', depth: 12, deadLetters: [dl(3)] }), '12 · 3 DL');
    assert.equal(queueDescription({ name: 'orders', depth: 12, deadLetters: [dl(0)] }), '12');
    assert.deepEqual(deadLetterNodes({ name: 'orders', deadLetters: [dl(0)] }), []);
    assert.match(deadLetterNodes({ name: 'orders', deadLetters: [dl(undefined)] })[0].description, /^\?/);
    assert.match(deadLetterNodes({ name: 'orders', deadLetters: [dl(3, ['a', 'b', 'c'])] })[0].description, /shared by 3 queues/);
    assert.equal(subscriptionDescription({ name: 's', topicName: 't', messageCount: 2, deadLetterMessageCount: 1 }), '2 · 1 DL');
});
