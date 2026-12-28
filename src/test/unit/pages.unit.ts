import '../support/vscodeStub';
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { toDetails, toRow } from '../../core/messageView';
import { sendForm } from '../../core/sendFields';
import { mediaPage, propertiesPage } from '../../views/webviewHtml';
import type { Message } from '../../providers/IMQProvider';

const { JSDOM } = require('jsdom');
const media = path.join(__dirname, '../../../media');
const EVIL = '<img src=x onerror="window.hacked=1"><script>window.hacked=1</script>';

/** Runs a page the way the webview does, and records what it sends. */
function open(name: string, data?: unknown) {
    const dom = new JSDOM('<main id="app"></main>', { runScripts: 'outside-only', pretendToBeVisual: true });
    const { window } = dom;
    const sent: any[] = [];
    window.initialData = data;
    window.acquireVsCodeApi = () => ({ postMessage: (message: unknown) => sent.push(JSON.parse(JSON.stringify(message))) });
    window.HTMLElement.prototype.scrollIntoView = () => undefined;
    window.eval(fs.readFileSync(path.join(media, `${name}.js`), 'utf8'));
    const { document } = window;
    const button = (text: string) => [...document.querySelectorAll('button')].find((b: any) => b.textContent.startsWith(text) && !b.closest('[hidden]')) as any;
    const post = (message: unknown) => window.dispatchEvent(new window.MessageEvent('message', { data: message }));
    return { window, document, sent, button, post };
}

const state = (extra: object = {}) => ({
    type: 'state', title: 'orders', profile: 'Prod', environment: 'prod', locked: false, count: 2, deadLetters: true, format: 'auto',
    readLabel: 'Refresh', show: { delete: true, resend: true, redrive: false }, ...extra
});
const messages: Message[] = [
    { id: EVIL, key: 'k1', payload: EVIL, properties: { headers: { [EVIL]: EVIL } }, deadLetter: { reason: EVIL, description: EVIL, source: { kind: 'queue', name: EVIL }, history: [{ queue: EVIL, reason: EVIL, count: 1 }] } },
    { id: 'two', key: 'k2', payload: '{"b":1}', properties: {} }
];
const page = () => ({ type: 'page', page: 0, hasNext: true, warnings: [EVIL], rows: messages.map(m => toRow(m, false)) });

test('message content never becomes HTML in the browser', () => {
    const view = open('messageBrowser');
    view.post(state({ title: EVIL, profile: EVIL, notice: EVIL, rules: [{ name: EVIL, filterType: 'sql', filter: EVIL }] }));
    view.post(page());
    view.post({ type: 'details', ...toDetails(messages[0], 1e6, false) });
    for (const tab of [...view.document.querySelectorAll('[role=tab]')].map((t: any) => t.id)) {
        view.document.getElementById(tab).click();
    }
    view.button('Edit and Resend').click();
    view.post({ type: 'preview', all: false, total: 1, targets: [{ name: EVIL, count: 1 }], keys: ['k1'], environment: 'prod', profile: EVIL, edited: [EVIL], warnings: [EVIL] });
    view.post({ type: 'report', summary: EVIL, report: { failed: [{ id: EVIL, reason: EVIL }], notRemoved: [], skipped: [] } });
    view.post({ type: 'error', message: EVIL });
    assert.equal(view.document.querySelectorAll('img, script').length, 0);
    assert.equal(view.window.hacked, undefined);
    assert.ok(view.document.body.textContent.includes('onerror'));
});

test('selecting and acting sends keys, never positions', () => {
    const view = open('messageBrowser');
    assert.deepEqual(view.sent, [{ type: 'ready' }]);
    view.post(state());
    view.post(page());
    assert.equal(view.button('Resend Selected').disabled, true);
    view.document.querySelectorAll('tbody input')[1].click();
    view.button('Resend Selected (1)').click();
    view.button('Delete Selected (1)').click();
    view.button('Resend All').click();
    assert.deepEqual(view.sent.slice(1), [
        { type: 'previewResend', keys: ['k2'] }, { type: 'delete', keys: ['k2'] }, { type: 'previewResend', all: true }
    ]);
    // A message that is gone after a refresh must not stay selected
    view.post({ ...page(), rows: [toRow(messages[0], false)] });
    assert.ok(view.button('Delete Selected').disabled);
});

test('nothing is resent before the preview is confirmed', () => {
    const view = open('messageBrowser');
    view.post(state());
    view.post(page());
    view.post({ type: 'preview', all: false, total: 1, targets: [{ name: 'orders', count: 1 }], keys: ['k2'], environment: 'prod', profile: 'Prod', edited: [], warnings: ['careful'], removeOriginal: false });
    assert.equal(view.sent.some(m => m.type === 'resend'), false);
    assert.match(view.document.body.textContent, /The originals stay/);
    view.document.getElementById('note').value = 'INC-1';
    view.button('Resend').ownerDocument.querySelector('section.panel button.primary').click();
    assert.deepEqual(view.sent.at(-1), { type: 'resend', all: false, total: 1, keys: ['k2'], note: 'INC-1' });
});

test('blocked actions are disabled and say why, and hidden ones are absent', () => {
    const view = open('messageBrowser');
    view.post(state({ blocked: 'This connection is read-only.', locked: true, show: { delete: false, resend: true, redrive: false } }));
    view.post(page());
    const resend = view.button('Resend All');
    assert.ok(resend.disabled);
    assert.match(resend.title, /read-only/);
    assert.match(resend.getAttribute('aria-label'), /read-only/);
    assert.equal(view.button('Delete'), undefined);
    assert.ok(view.button('Unlock for Changes'));
});

test('the filter says that it only covers loaded messages', () => {
    const view = open('messageBrowser');
    view.post(state());
    view.post(page());
    const filter = view.document.getElementById('filter');
    filter.value = 'two';
    filter.dispatchEvent(new view.window.Event('input'));
    assert.equal(view.document.querySelectorAll('tbody tr').length, 1);
    assert.match(view.document.body.textContent, /1 of the 2 loaded messages match\. Other pages are not searched/);
});

test('every control on both pages has a name, and rows work with the keyboard', () => {
    const browser = open('messageBrowser');
    browser.post(state());
    browser.post(page());
    browser.post({ type: 'details', ...toDetails(messages[1], 1e6, false) });
    browser.button('Edit and Resend').click();
    const form = open('sendForm', { title: 'Send', form: sendForm('awssqs', { topic: false, name: 'q.fifo' }) });
    for (const { document } of [browser, form]) {
        for (const control of document.querySelectorAll('button, input, select, textarea')) {
            const named = control.textContent.trim() || control.getAttribute('aria-label') ||
                (control.id && document.querySelector(`label[for="${control.id}"]`));
            assert.ok(named, `no name: ${control.outerHTML}`);
        }
    }
    const row = browser.document.querySelector('tbody tr');
    row.dispatchEvent(new browser.window.KeyboardEvent('keydown', { key: 'Enter' }));
    assert.deepEqual(browser.sent.at(-1), { type: 'open', key: 'k1' });
    row.dispatchEvent(new browser.window.KeyboardEvent('keydown', { key: 'ArrowDown' }));
    assert.equal(browser.document.activeElement.dataset.key, 'k2');
});

test('the send form is filled from a template and sends what is shown', () => {
    const form = sendForm('rabbitmq', { topic: true, name: 'ex' });
    const view = open('sendForm', {
        title: EVIL, form, draft: { body: '{"a":1}', fields: { routingKey: 'eu' }, headers: { tenant: 'x' }, warnings: [EVIL] }
    });
    assert.equal(view.document.querySelectorAll('img').length, 0);
    assert.equal(view.sent.length, 0, 'a template is never sent by itself');
    view.document.querySelector('form').dispatchEvent(new view.window.Event('submit', { cancelable: true }));
    const [message] = view.sent;
    assert.deepEqual([message.type, message.body, message.fields.routingKey, JSON.parse(message.headers)], ['send', '{"a":1}', 'eu', { tenant: 'x' }]);
});

test('pages allow only their own scripts, and property pages none', () => {
    const uri: any = { path: '/ext', with: (change: any) => ({ ...uri, ...change }), toString() { return this.path; } };
    const webview: any = { cspSource: 'https://own', asWebviewUri: (u: any) => ({ toString: () => `https://own${u.path}` }) };
    const html = mediaPage(webview, uri, 'sendForm', EVIL, { value: '</script>' + EVIL });
    assert.match(html, /default-src 'none'; style-src https:\/\/own; script-src 'nonce-/);
    assert.equal(html.includes('unsafe'), false);
    assert.equal(html.split('</script>').length - 1, 2);
    assert.equal(propertiesPage('t', { description: EVIL }).includes('<script>'), false);
});
