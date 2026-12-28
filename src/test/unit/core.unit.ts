import '../support/vscodeStub';
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { assertAllDeleted, PartialDeleteError } from '../../core/deleteResult';
import { allSecretKeys, splitSecrets } from '../../core/profileSecrets';
import { RabbitDeleteSelection, RabbitKeyAssigner } from '../../core/rabbitMessageKey';
import { ConnectionManager } from '../../services/connectionManager';
import { KafkaProvider } from '../../providers/KafkaProvider';
import { ActiveMQProvider } from '../../providers/ActiveMQProvider';

const delivery = (body: string, properties: Record<string, any> = {}) =>
    ({ content: Buffer.from(body), fields: { exchange: '', routingKey: 'q' }, properties });

test('RabbitMQ keys ignore the delivery count but not other headers', () => {
    const key = (headers: any) => new RabbitKeyAssigner().next(delivery('a', { headers }));
    assert.equal(key({ a: 1, 'x-delivery-count': 1, 'x-acquired-count': 1 }), key({ 'x-delivery-count': 5, a: 1 }));
    assert.notEqual(key({ a: 1 }), key({ a: 2 }));
});

test('identical RabbitMQ messages get different keys and each selection removes one', () => {
    const keys = new RabbitKeyAssigner();
    const [first, second] = [keys.next(delivery('same')), keys.next(delivery('same'))];
    assert.notEqual(first, second);

    const selection = new RabbitDeleteSelection([second]);
    assert.equal(selection.take(delivery('other')), false);
    assert.equal(selection.take(delivery('same')), true);
    assert.equal(selection.take(delivery('same')), false);
    assert.equal(selection.done, true);
});

test('a partial delete reports the real numbers', () => {
    assert.doesNotThrow(() => assertAllDeleted(2, []));
    assert.throws(
        () => assertAllDeleted(3, [{ messageId: 'a', reason: 'gone' }, { messageId: 'b', reason: 'gone' }]),
        (error: any) => error instanceof PartialDeleteError && /^3 of 5 messages deleted. Not deleted: gone$/.test(error.message)
    );
});

const SECRET = 'TOP-SECRET';
const profiles: any[] = [
    { providerType: 'ibmmq', connectionParams: { password: SECRET } },
    { providerType: 'rabbitmq', connectionParams: { password: SECRET, tlsOptions: { passphrase: SECRET } } },
    { providerType: 'kafka', connectionParams: { sasl: { password: SECRET } } },
    { providerType: 'activemq', connectionParams: { connectHeaders: { passcode: SECRET } } },
    { providerType: 'azureservicebus', connectionParams: { connectionString: SECRET, credential: { clientSecret: SECRET } } },
    { providerType: 'awssqs', connectionParams: { region: 'x', credentials: { accessKeyId: 'id', secretAccessKey: SECRET, sessionToken: SECRET } } }
].map((profile, i) => ({ id: `p${i}`, name: `n${i}`, ...profile }));

function fakeContext(initial: any[] = []) {
    const writes: string[] = [JSON.stringify(initial)];
    const secrets = new Map<string, string>();
    let state: any = initial;
    return {
        writes, secrets,
        context: {
            workspaceState: {
                get: (_key: string, fallback: any) => state ?? fallback,
                update: async (_key: string, value: any) => { state = value; writes.push(JSON.stringify(value)); }
            },
            secrets: {
                get: async (key: string) => secrets.get(key),
                store: async (key: string, value: string) => { secrets.set(key, value); },
                delete: async (key: string) => { secrets.delete(key); }
            }
        } as any
    };
}

function managerFor(context: any): ConnectionManager {
    (ConnectionManager as any).instance = undefined;
    return ConnectionManager.getInstance(context);
}

test('no write to workspace storage ever holds a secret, and delete removes them all', async () => {
    const fake = fakeContext();
    const manager = managerFor(fake.context);
    for (const profile of profiles) {
        await manager.saveConnectionProfile(structuredClone(profile));
    }
    assert.equal(fake.writes.some(write => write.includes(SECRET)), false);
    assert.equal(fake.secrets.size, 9);

    for (const profile of profiles) {
        await manager.deleteConnectionProfile(profile.id);
    }
    assert.equal(fake.secrets.size, 0);
});

test('import and export round-trip without writing secrets to storage', async () => {
    const fake = fakeContext();
    const manager = managerFor(fake.context);
    assert.equal(await manager.importConnectionProfiles(JSON.stringify(profiles)), profiles.length);
    assert.equal(fake.writes.some(write => write.includes(SECRET)), false);
    assert.equal((await manager.exportConnectionProfiles()).includes(SECRET), false);
});

test('secrets left behind by older versions are moved, without replacing newer ones', async () => {
    const fake = fakeContext(structuredClone(profiles));
    fake.secrets.set('mqexplorer.password.p0', 'newer');
    const manager = managerFor(fake.context);
    const loaded = await manager.getConnectionProfiles();
    assert.equal(JSON.stringify(loaded).includes(SECRET), false);
    assert.equal(fake.writes.at(-1)!.includes(SECRET), false);
    assert.equal(fake.secrets.get('mqexplorer.password.p0'), 'newer');
    assert.equal(fake.secrets.get('mqexplorer.sessiontoken.p5'), SECRET);
});

test('new AWS keys without a session token drop the old token', async () => {
    const fake = fakeContext();
    const manager = managerFor(fake.context);
    const aws = structuredClone(profiles[5]);
    await manager.saveConnectionProfile(aws);
    const permanent = structuredClone(aws);
    delete permanent.connectionParams.credentials.sessionToken;
    await manager.saveConnectionProfile(permanent);
    assert.equal(fake.secrets.has('mqexplorer.sessiontoken.p5'), false);
});

test('splitSecrets does not change its input and covers every storage key', () => {
    const keys = new Set<string>();
    for (const profile of profiles) {
        const before = JSON.stringify(profile);
        splitSecrets(profile).secrets.forEach(s => keys.add(s.key.replace(/\.p\d$/, '')));
        assert.equal(JSON.stringify(profile), before);
    }
    assert.deepEqual([...keys].sort(), allSecretKeys('x').map(k => k.replace(/\.x$/, '')).sort());
});

test('Kafka and ActiveMQ refuse to delete instead of pretending to', async () => {
    for (const provider of [new KafkaProvider(), new ActiveMQProvider()]) {
        assert.equal(provider.supportsMessageDelete, false);
        await assert.rejects(provider.deleteMessage('q', '1'), /cannot delete individual messages/);
        await assert.rejects(provider.deleteMessages('q', ['1']), /cannot delete individual messages/);
    }
});
