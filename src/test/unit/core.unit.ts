import '../support/vscodeStub';
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { assertAllDeleted, PartialDeleteError } from '../../core/deleteResult';
import { allSecretKeys, splitSecrets } from '../../core/profileSecrets';
import { RabbitKeyAssigner } from '../../core/rabbitMessageKey';
import { KeySelection } from '../../core/selection';
import { migrateProfile } from '../../core/profileMigration';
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

    const selection = new KeySelection([second]);
    assert.equal(selection.take(keys.next(delivery('other'))), false);
    assert.equal(selection.take(first), true);
    assert.equal(selection.take(second), false);
    assert.deepEqual(selection.remaining(), []);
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
    { providerType: 'ibmmq', connectionParams: { password: SECRET, tlsOptions: { keystorePassword: SECRET } } },
    { providerType: 'rabbitmq', connectionParams: { password: SECRET, managementPassword: SECRET, tlsOptions: { passphrase: SECRET } } },
    { providerType: 'kafka', connectionParams: { sasl: { password: SECRET } } },
    { providerType: 'activemq', connectionParams: { connectHeaders: { passcode: SECRET } } },
    { providerType: 'azureservicebus', connectionParams: { connectionString: SECRET, credential: { clientSecret: SECRET } } },
    { providerType: 'awssqs', connectionParams: { region: 'x', credentials: { accessKeyId: 'id', secretAccessKey: SECRET, sessionToken: SECRET } } }
].map((profile, i) => ({ id: `p${i}`, name: `n${i}`, ...profile }));

function fakeContext(initial: any[] = []) {
    const writes: string[] = [JSON.stringify(initial)];
    const secrets = new Map<string, string>();
    const state = new Map<string, any>([['mqexplorer.connectionProfiles', initial]]);
    return {
        writes, secrets, state,
        context: {
            workspaceState: {
                get: (key: string, fallback: any) => state.has(key) ? state.get(key) : fallback,
                update: async (key: string, value: any) => { state.set(key, value); writes.push(JSON.stringify(value)); }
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
    assert.equal(fake.secrets.size, 11);

    for (const profile of profiles) {
        await manager.deleteConnectionProfile(profile.id);
    }
    assert.equal(fake.secrets.size, 0);
});

test('import and export round-trip without writing secrets to storage', async () => {
    const fake = fakeContext();
    const manager = managerFor(fake.context);
    assert.equal((await manager.importConnectionProfiles(JSON.stringify(profiles))).length, profiles.length);
    assert.equal(fake.writes.some(write => write.includes(SECRET)), false);
    assert.equal((await manager.exportConnectionProfiles()).includes(SECRET), false);
});

test('secrets left behind by older versions are moved, without replacing newer ones', async () => {
    const fake = fakeContext(structuredClone(profiles));
    fake.secrets.set('mqexplorer.password.p0', 'newer');
    const manager = managerFor(fake.context);
    const loaded = await manager.getConnectionProfiles();
    assert.equal(JSON.stringify(loaded).includes(SECRET), false);
    assert.equal(JSON.stringify([...fake.state]).includes(SECRET), false);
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
        assert.equal(provider.supportsClear, false);
        await assert.rejects(provider.clearQueue('q'), /cannot clear/);
    }
});

test('profiles from 0.5.x migrate once, keep how they connect, and stay untagged', async () => {
    const old: any[] = [
        { providerType: 'ibmmq', connectionParams: { queueManager: 'QM1', host: 'h', port: 1414, channel: 'C' } },
        { providerType: 'rabbitmq', connectionParams: { host: 'mq.example.com', port: 5672, managementPort: 15999 } },
        { providerType: 'kafka', connectionParams: { brokers: ['b:9092'] } },
        { providerType: 'activemq', connectionParams: { host: 'h', port: 61613 } },
        { providerType: 'azureservicebus', connectionParams: { useAadAuth: true, credential: { tenantId: 't' } } },
        { providerType: 'awssqs', connectionParams: { region: 'r', useProfileCredentials: true, profile: 'dev' } }
    ].map((p, i) => ({ id: `m${i}`, name: `m${i}`, ...p }));
    const fake = fakeContext(structuredClone(old));
    const migrated = await managerFor(fake.context).getConnectionProfiles();

    migrated.forEach((profile, i) => {
        assert.equal(profile.environment, undefined);
        for (const [key, value] of Object.entries(old[i].connectionParams)) {
            assert.deepEqual(profile.connectionParams[key], value);
        }
        assert.deepEqual(migrateProfile(profile), profile);
    });
    assert.equal(migrated[1].connectionParams.managementUrl, 'http://mq.example.com:15999');
    assert.equal(migrated[4].connectionParams.authMethod, 'clientSecret');
    assert.equal(migrated[5].connectionParams.authMethod, 'profile');
    assert.deepEqual(fake.state.get('mqexplorer.connectionProfiles.backup'), old);

    const again = await managerFor(fake.context).getConnectionProfiles();
    assert.deepEqual(again, migrated);
});

test('importing an old export does not remove the protection set on a profile', async () => {
    const prod = { id: 'x', name: 'x', providerType: 'kafka', connectionParams: { brokers: [] }, environment: 'prod', readOnly: true };
    const manager = managerFor(fakeContext([prod]).context);
    const [imported] = await manager.importConnectionProfiles(JSON.stringify([{ ...prod, environment: undefined, readOnly: undefined }]));
    assert.equal(imported.environment, 'prod');
    assert.equal(imported.readOnly, true);
});
