import '../support/vscodeStub';
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { AzureServiceBusProvider } from '../../providers/AzureServiceBusProvider';
import { Watcher } from '../../core/watcher';
import { fakeToken, MockQueue, startMockAzure } from '../support/mockAzure';

const queues = (count: number): MockQueue[] => Array.from({ length: count }, (_, i) => ({ name: `queue-${i}`, active: i, deadLetter: i % 3 }));

/** The Microsoft account in VS Code. It has a session once the user signed in. */
function mockAccount(role: string, secondsLeft?: number) {
    const account = { signedIn: false, prompts: 0, scopes: [] as readonly string[] };
    (vscode.authentication as any).getSession = async (provider: string, scopes: string[], options: vscode.AuthenticationGetSessionOptions) => {
        assert.equal(provider, 'microsoft');
        account.scopes = scopes;
        if (!account.signedIn && options.createIfNone) {
            account.prompts++;
            account.signedIn = true;
        }
        return account.signedIn ? { accessToken: fakeToken(role, secondsLeft) } : undefined;
    };
    return account;
}

async function connect(t: { after(fn: () => unknown): void }, count: number, params: object = {}, delayMs = 0) {
    const azure = await startMockAzure(queues(count), delayMs);
    const provider = new AzureServiceBusProvider();
    t.after(async () => { await provider.disconnect(); await azure.close(); });
    await provider.connect({ authMethod: 'vscode', fullyQualifiedNamespace: 'mock.servicebus.windows.net', ...params });
    azure.attach(provider);
    return { azure, provider };
}

test('mock Azure: signs in once, for the chosen tenant, and lists queues with counts', async t => {
    const account = mockAccount('Data Owner');
    const { provider } = await connect(t, 3, { tenantId: 'my-tenant' });
    const found = await provider.listQueues();
    assert.deepEqual(found.map(q => [q.name, q.counts?.active, q.counts?.deadLetter]), [['queue-0', 0, 0], ['queue-1', 1, 1], ['queue-2', 2, 2]]);
    assert.deepEqual(account.scopes, ['https://servicebus.azure.net/.default', 'VSCODE_TENANT:my-tenant']);
    assert.equal(account.prompts, 1);
});

test('mock Azure: without the right to list, typed names are used, or the missing role is named', async t => {
    mockAccount('Data Receiver');
    const typed = await connect(t, 3, { knownQueues: ['orders'], knownSubscriptions: ['news/all'] });
    assert.deepEqual((await typed.provider.listQueues()).map(q => q.name), ['orders']);
    assert.deepEqual((await typed.provider.listTopics()).map(topic => topic.name), ['news']);

    const { provider } = await connect(t, 3);
    await assert.rejects(provider.listQueues(), /Not allowed: .*Azure Service Bus Data Owner/);
});

test('mock Azure: a sign-in that ended says so and opens no prompt', async t => {
    const account = mockAccount('Data Owner');
    const { provider } = await connect(t, 3);
    account.signedIn = false;
    await assert.rejects(provider.listQueues(), /sign-in has ended/);
    assert.equal(account.prompts, 1);
});

test('mock Azure: 500 queues with counts list in under 3 seconds', async t => {
    mockAccount('Data Owner');
    // 300 ms per answer stands in for a slow network
    const { azure, provider } = await connect(t, 500, {}, 300);
    const start = Date.now();
    const found = await provider.listQueues();
    const elapsed = Date.now() - start;
    assert.equal(found.length, 500);
    assert.equal(found[499].counts?.active, 499);
    assert.equal(azure.requests.length, 5);
    assert.ok(elapsed < 3000, `took ${elapsed} ms`);
});

test('mock Azure: a watched queue alerts once on its dead letters', async t => {
    mockAccount('Data Owner');
    const { provider } = await connect(t, 3);
    const alerts: string[] = [];
    let answered = 0;
    const watcher = new Watcher({
        isConnected: () => provider.isConnected(),
        getCounts: async pin => { const counts = await provider.getCounts(pin.ref); answered++; return counts; },
        thresholds: () => ({ backlog: 1000, deadLetter: 1 }),
        intervalMs: () => 20,
        onAlert: (pin, kind, count) => alerts.push(`${pin.ref.name} ${kind} ${count}`),
        onChange: () => undefined
    });
    t.after(() => watcher.dispose());
    watcher.setPins([{ profileId: 'p', ref: { kind: 'queue', name: 'queue-2' } }]);
    for (let i = 0; answered < 3 && i < 200; i++) {
        await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.ok(answered >= 3);
    assert.deepEqual(alerts, ['queue-2 deadLetter 2']);
});
