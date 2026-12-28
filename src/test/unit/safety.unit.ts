import '../support/vscodeStub';
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { PartialDeleteError } from '../../core/deleteResult';
import { AuditLog } from '../../services/auditLog';
import { BlockedError, OperationCancelledError, SafetyGuard } from '../../services/safetyGuard';
import { propertiesPage, scriptJson } from '../../views/webviewHtml';

function setup(profile: any = {}, answers = true) {
    const current = { id: 'p', name: 'orders-prod', providerType: 'azureservicebus', connectionParams: {}, environment: 'prod', ...profile };
    const calls: string[] = [];
    const asked: string[] = [];
    const audit: any[] = [];
    const clock = { now: 0, answers, auditFails: false };
    const guard = new SafetyGuard({
        confirm: async message => { asked.push(message); return clock.answers; },
        typeText: async (_title, _prompt, expected) => { asked.push(expected); return clock.answers; },
        warn: message => { asked.push(message); }
    }, {
        write: async entry => {
            if (clock.auditFails) { throw new Error('disk full'); }
            audit.push(entry);
        }
    }, () => 15, () => clock.now);

    const provider: any = {
        supportsMessageDelete: true,
        async listQueues() { calls.push('list'); return []; },
        async browseMessages() { calls.push('browse'); return []; },
        async putMessage() { calls.push('put'); },
        async publishMessage() { calls.push('publish'); },
        async clearQueue() { calls.push('clear'); },
        async deleteMessage(queue: string, id: string) { return this.deleteMessages(queue, [id]); },
        async deleteMessages(_queue: string, ids: string[]) { calls.push(`delete ${ids.length}`); },
        async startChannel() { calls.push('start'); },
        async brandNewMethod() { calls.push('new'); }
    };
    return { guard, calls, asked, audit, clock, profile: current, provider, guarded: guard.wrap(provider, () => current) as any };
}

test('a read-only profile blocks every write, even a method the guard does not know', async () => {
    const t = setup();
    for (const call of [
        () => t.guarded.putMessage('q', 'x'), () => t.guarded.publishMessage('t', 'x'), () => t.guarded.clearQueue('q'),
        () => t.guarded.deleteMessage('q', '1'), () => t.guarded.deleteMessages('q', ['1', '2']),
        () => t.guarded.startChannel('c'), () => t.guarded.brandNewMethod()
    ]) {
        await assert.rejects(call, BlockedError);
    }
    assert.deepEqual(t.calls, []);
    await t.guarded.listQueues();
    await t.guarded.browseMessages('q');
    assert.deepEqual(t.calls, ['list', 'browse']);
    assert.equal(t.guarded.supportsMessageDelete, true);
    assert.throws(() => { t.guarded.putMessage = () => undefined; });
});

test('an unlock allows changes, then expires, and can be ended early', async () => {
    const t = setup();
    assert.equal(await t.guard.unlock(t.profile), true);
    assert.deepEqual(t.asked, ['orders-prod']);
    await t.guarded.putMessage('q', 'x');
    t.clock.now = 15 * 60000;
    await assert.rejects(t.guarded.putMessage('q', 'x'), BlockedError);

    await t.guard.unlock(t.profile);
    t.guard.lock('p');
    await assert.rejects(t.guarded.putMessage('q', 'x'), BlockedError);
});

test('clear and bulk delete ask for the queue name everywhere, and a single delete asks once', async () => {
    const t = setup({ environment: 'local' });
    await t.guarded.clearQueue('orders');
    await t.guarded.deleteMessages('orders', ['1', '2']);
    assert.deepEqual(t.asked, ['orders', 'orders']);
    await t.guarded.deleteMessage('orders', '1');
    assert.equal(t.asked.length, 3);
    assert.match(t.asked[2], /^Delete 1 message from "orders"/);

    t.clock.answers = false;
    await assert.rejects(t.guarded.clearQueue('orders'), OperationCancelledError);
    assert.deepEqual(t.calls, ['clear', 'delete 2', 'delete 1']);
});

test('browse that changes messages is blocked while read-only unless allowed', async () => {
    for (const providerType of ['rabbitmq', 'awssqs']) {
        await assert.rejects(setup({ providerType }).guarded.browseMessages('q'), BlockedError);
        await setup({ providerType, allowBrowseWithSideEffects: true }).guarded.browseMessages('q');
        await setup({ providerType, environment: 'test' }).guarded.browseMessages('q');
    }
});

test('the audit log shows starts, results and interruptions, and no message content', async () => {
    const t = setup({ environment: 'test' });
    t.provider.deleteMessages = async () => { throw new PartialDeleteError(3, [{ messageId: 'a', reason: 'BODY' }]); };
    await t.guarded.putMessage('q', 'BODY', { header: 'BODY' });
    await assert.rejects(t.guarded.deleteMessages('q', ['1', '2', '3', '4']));
    assert.deepEqual(t.audit.map(e => e.phase), ['started', 'finished', 'started', 'finished']);
    assert.deepEqual(t.audit[3].count, { ok: 3, failed: 1 });
    assert.equal(JSON.stringify(t.audit).includes('BODY'), false);

    t.provider.putMessage = () => new Promise(() => undefined);
    void t.guarded.putMessage('q', 'x');
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(t.audit.at(-1).phase, 'started');
});

test('without an audit log, deletes are blocked on prod and only warned about elsewhere', async () => {
    const prod = setup({ readOnly: false });
    prod.clock.auditFails = true;
    await assert.rejects(prod.guarded.clearQueue('q'), /audit log could not be written/);
    assert.deepEqual(prod.calls, []);

    const local = setup({ environment: 'local' });
    local.clock.auditFails = true;
    await local.guarded.clearQueue('q');
    assert.deepEqual(local.calls, ['clear']);
});

test('the audit file rotates, reads back in order and clears', async () => {
    const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'mqx-audit-'));
    try {
        const log = new AuditLog(folder, 300);
        const entry = (runId: string) => ({ runId, phase: 'started' as const, profile: 'p', action: 'putMessage' });
        await Promise.all(Array.from({ length: 6 }, (_, i) => log.write(entry(`r${i}`))));
        const ids = (await log.readAll()).trim().split('\n').map(line => JSON.parse(line).runId);
        assert.deepEqual(ids, ['r0', 'r1', 'r2', 'r3', 'r4', 'r5']);
        assert.ok((await fs.readdir(folder)).length > 1);
        await log.clear();
        assert.equal(await log.readAll(), '');
    } finally {
        await fs.rm(folder, { recursive: true, force: true });
    }
});

test('broker text cannot run as script in a webview', () => {
    const attack = '</script><script>alert(1)</script>';
    const page = propertiesPage('q', { description: attack });
    assert.equal(page.includes('<script'), false);
    assert.match(page, /&lt;script&gt;alert/);
    assert.match(page, /default-src 'none'/);
    assert.equal(scriptJson({ attack }).includes('<'), false);
    assert.deepEqual(JSON.parse(scriptJson({ attack })), { attack });
});
