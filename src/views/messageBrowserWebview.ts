import * as vscode from 'vscode';
import { ConnectionManager } from '../services/connectionManager';
import type {
    BrowsePage, BulkReport, BulkRequest, EntityRef, IMQProvider, Message, MessageEdits, SubscriptionRule
} from '../providers/IMQProvider';
import { entityLabel, summarize } from '../core/bulkRunner';
import { PartialDeleteError } from '../core/deleteResult';
import { browseNotice, isText, keyOf, sameEntity, toDetails, toEdits, toRow } from '../core/messageView';
import { browseChangesMessages, isReadOnly } from '../core/safetyPolicy';
import { mediaPage } from './webviewHtml';
import { showOperationError } from './operationError';
import { runRedrive } from './redrive';
import { getSetting } from '../settings';

export interface BrowserTarget {
    profileId: string;
    ref: EntityRef;
    /** The queue whose dead letters these are. Used when a message does not name its source. */
    source?: EntityRef;
    deadLetters?: boolean;
    /** Set if messages may only be looked at, with the reason. */
    viewOnly?: string;
    /** Message ID to open once it is loaded. */
    openMessage?: string;
}

/** Kafka and ActiveMQ have no way to remove one message. */
const NO_DELETE = new Set(['kafka', 'activemq']);

/** Shows the messages of one queue or subscription, or of its dead letters. */
export class MessageBrowserWebview {
    private static readonly open: MessageBrowserWebview[] = [];

    private readonly connections: ConnectionManager;
    private readonly panel: vscode.WebviewPanel;
    private messages: Message[] = [];
    /** Where each page starts. The first page has no cursor. */
    private cursors: Array<string | undefined> = [undefined];
    private page = 0;
    private hasNext = false;
    private loading = 0;
    private busy = false;
    private openMessage: string | undefined;
    private count: number | undefined;
    private rules: SubscriptionRule[] | undefined;
    private lastReport: BulkReport | undefined;
    private readonly resent = new Set<string>();
    private pendingEdits: { key: string; edits: MessageEdits } | undefined;

    static show(context: vscode.ExtensionContext, target: BrowserTarget): void {
        const existing = MessageBrowserWebview.open.find(b =>
            b.target.profileId === target.profileId && sameEntity(b.target.ref, target.ref));
        if (existing) {
            existing.openMessage = target.openMessage;
            existing.panel.reveal();
            void existing.load(0);
            return;
        }
        MessageBrowserWebview.open.push(new MessageBrowserWebview(context, target));
    }

    private constructor(context: vscode.ExtensionContext, private readonly target: BrowserTarget) {
        this.connections = ConnectionManager.getInstance(context);
        this.openMessage = target.openMessage;
        const title = entityLabel(target.ref);
        this.panel = vscode.window.createWebviewPanel('mqexplorerMessageBrowser', title, vscode.ViewColumn.One, {
            enableScripts: true,
            retainContextWhenHidden: true,
            localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'media')]
        });
        this.panel.webview.onDidReceiveMessage(message => this.receive(message));

        const updated = (queueName: string) => {
            if (queueName === target.ref.name && !this.busy) {
                void this.load(this.page);
            }
        };
        const access = () => this.sendState();
        this.connections.on(ConnectionManager.QUEUE_UPDATED, updated);
        this.connections.on(ConnectionManager.ACCESS_CHANGED, access);
        this.panel.onDidDispose(() => {
            this.connections.off(ConnectionManager.QUEUE_UPDATED, updated);
            this.connections.off(ConnectionManager.ACCESS_CHANGED, access);
            MessageBrowserWebview.open.splice(MessageBrowserWebview.open.indexOf(this), 1);
        });
        this.panel.webview.html = mediaPage(this.panel.webview, context.extensionUri, 'messageBrowser', title);
    }

    private get provider(): IMQProvider {
        const provider = this.connections.getProvider(this.target.profileId);
        if (!provider) {
            throw new Error('Not connected. Connect the profile again.');
        }
        return provider;
    }

    private async receive(message: any): Promise<void> {
        const found = typeof message.key === 'string' ? this.messages.find(m => keyOf(m) === message.key) : undefined;
        switch (message.type) {
            case 'ready':
            case 'refresh':
                await this.loadRules();
                return this.load(message.type === 'ready' ? 0 : this.page);
            case 'next': return this.load(this.page + 1);
            case 'previous': return this.load(this.page - 1);
            case 'open':
                if (found) {
                    this.post({ type: 'details', ...toDetails(found, getSetting('messageSizeLimit'), !!message.withBody) });
                }
                return;
            case 'copy':
                await vscode.env.clipboard.writeText(String(message.text));
                return;
            case 'save': return found && this.save(found, !!message.full);
            case 'delete': return this.remove(this.selected(message.keys));
            case 'previewResend': return this.preview(message);
            case 'resend': return this.resend(message);
            case 'redrive': return this.redrive();
            case 'copyReport':
                await vscode.env.clipboard.writeText(JSON.stringify(this.lastReport, null, 2));
                vscode.window.showInformationMessage('Report copied as JSON');
                return;
            case 'unlock':
                await vscode.commands.executeCommand('mqexplorer.unlockProfile', { profileId: this.target.profileId });
        }
    }

    private post(message: unknown): void {
        void this.panel.webview.postMessage(message);
    }

    private selected(keys: unknown): Message[] {
        const wanted = new Set(Array.isArray(keys) ? keys : []);
        return this.messages.filter(m => wanted.has(keyOf(m)));
    }

    private async loadRules(): Promise<void> {
        const { ref, profileId } = this.target;
        const provider = this.connections.getProvider(profileId);
        if (ref.topicName && !ref.subQueue && !this.rules && provider?.getSubscriptionInfo) {
            const info = await provider.getSubscriptionInfo(ref.topicName, ref.name).catch(() => undefined);
            this.rules = info?.rules;
        }
    }

    private async readPage(page: number): Promise<BrowsePage> {
        const limit = getSetting('browse.maxMessages');
        const { ref } = this.target;
        if (this.provider.browse) {
            return this.provider.browse(ref, { limit, cursor: this.cursors[page] });
        }
        // One more than a page tells whether there is a next one
        const messages = await this.provider.browseMessages(ref.name, { limit: limit + 1, startPosition: page * limit });
        return { messages: messages.slice(0, limit), nextCursor: messages.length > limit ? 'more' : undefined };
    }

    private async load(page: number): Promise<void> {
        if (page < 0 || (page > 0 && page >= this.cursors.length)) {
            return;
        }
        // A slower, older load must not replace a newer one
        const run = ++this.loading;
        this.post({ type: 'loading' });
        try {
            const [result, count] = await Promise.all([this.readPage(page), this.readCount()]);
            if (run !== this.loading) {
                return;
            }
            this.messages = result.messages;
            this.page = page;
            this.count = count;
            this.hasNext = result.nextCursor !== undefined;
            this.cursors = [...this.cursors.slice(0, page + 1), ...(this.hasNext ? [result.nextCursor] : [])];
            this.sendState();
            this.post({
                type: 'page', page, hasNext: this.hasNext, warnings: result.warnings ?? [],
                rows: this.messages.map(m => toRow(m, this.resent.has(keyOf(m))))
            });
            const wanted = this.openMessage && this.messages.find(m => m.id === this.openMessage);
            this.openMessage = undefined;
            if (wanted) {
                this.post({ type: 'details', ...toDetails(wanted, getSetting('messageSizeLimit'), false) });
            }
        } catch (error) {
            if (run === this.loading) {
                this.sendState();
                this.post({ type: 'error', message: (error as Error).message });
            }
        }
    }

    /** Undefined if the broker does not tell. */
    private async readCount(): Promise<number | undefined> {
        const { ref } = this.target;
        try {
            if (this.provider.getCounts) {
                const counts = await this.provider.getCounts(ref);
                return ref.subQueue ? counts.deadLetter : counts.active;
            }
            return await this.provider.getQueueDepth(ref.name);
        } catch {
            return undefined;
        }
    }

    private sendState(): void {
        const profile = this.connections.getStoredProfile(this.target.profileId);
        const provider = this.connections.getProvider(this.target.profileId);
        const can = provider?.getCapabilities?.();
        const locked = !!profile && this.connections.isLocked(profile.id);
        const blocked = !provider ? 'Not connected'
            : this.target.viewOnly ?? (locked ? 'This connection is read-only. Unlock it first.' : undefined);
        const fromDeadLetters = !!this.target.deadLetters || !!this.target.ref.subQueue || this.messages.some(m => m.deadLetter);
        this.post({
            type: 'state',
            title: entityLabel(this.target.ref),
            profile: profile?.name ?? '',
            environment: profile?.environment ?? '',
            locked: !!profile && isReadOnly(profile) && locked,
            count: this.count,
            deadLetters: fromDeadLetters,
            format: getSetting('defaultMessageFormat'),
            sizeLimit: getSetting('messageSizeLimit'),
            readLabel: profile && browseChangesMessages(profile) ? 'Read Again' : 'Refresh',
            notice: browseNotice(can?.browse),
            rules: this.rules,
            // Hidden if the broker cannot do it, disabled if it is not allowed now
            show: {
                delete: !!profile && !NO_DELETE.has(profile.providerType),
                resend: !!can?.resend && fromDeadLetters,
                redrive: !!can?.redrive && fromDeadLetters
            },
            blocked
        });
    }

    private async save(message: Message, full: boolean): Promise<void> {
        const bytes = Buffer.from(message.payload as string);
        const extension = full ? 'json' : isText(bytes) ? 'txt' : 'bin';
        const uri = await vscode.window.showSaveDialog({
            defaultUri: vscode.Uri.file(`message_${message.id.replace(/[^\w.-]/g, '_')}.${extension}`)
        });
        if (!uri) {
            return;
        }
        const details = toDetails(message, Number.POSITIVE_INFINITY, true);
        const content = full
            ? Buffer.from(JSON.stringify({
                id: message.id, correlationId: message.correlationId, timestamp: message.timestamp,
                properties: details.properties, deadLetter: details.deadLetter,
                ...(isText(bytes) ? { payload: bytes.toString('utf8') } : { payloadBase64: bytes.toString('base64') })
            }, null, 2))
            : bytes;
        try {
            await vscode.workspace.fs.writeFile(uri, content);
        } catch (error) {
            vscode.window.showErrorMessage(`Error saving message: ${(error as Error).message}`);
        }
    }

    private async remove(messages: Message[]): Promise<void> {
        if (messages.length === 0) {
            return;
        }
        const { ref } = this.target;
        const keys = messages.map(keyOf);
        const { provider } = this;
        if (provider.openSettlement) {
            return this.run({ action: 'delete', from: ref, keys }, 'Error deleting messages');
        }
        await this.guarded('Error deleting messages', async () => {
            try {
                await provider.deleteMessages(ref.name, keys);
                vscode.window.showInformationMessage(`${keys.length} messages deleted from ${ref.name}`);
            } catch (error) {
                if (!(error instanceof PartialDeleteError)) {
                    throw error;
                }
                vscode.window.showWarningMessage(`${error.message} (queue: ${ref.name})`);
            }
        });
    }

    /** Shows what a resend will do. Nothing is sent until the user confirms it there. */
    private async preview(message: any): Promise<void> {
        try {
            const all = !!message.all;
            const messages = all ? this.messages : this.selected(message.keys);
            // The count now is the limit, so messages that fail again are not resent in a loop
            const total = all ? await this.readCount() ?? this.messages.length : messages.length;
            if (total === 0) {
                return;
            }
            this.pendingEdits = undefined;
            if (message.edit && messages.length === 1) {
                const headers = message.edit.headers === undefined ? undefined : JSON.parse(message.edit.headers);
                if (headers !== undefined && (typeof headers !== 'object' || headers === null || Array.isArray(headers))) {
                    throw new Error('Headers must be a JSON object, such as {"tenant": "eu"}.');
                }
                this.pendingEdits = { key: keyOf(messages[0]), edits: toEdits(messages[0], message.edit.body, headers) };
            }
            const { ref, source, profileId } = this.target;
            const { targets, warnings } = await this.provider.previewResend!(ref, messages, source);
            const again = messages.filter(m => this.resent.has(keyOf(m))).length;
            const profile = this.connections.getStoredProfile(profileId);
            this.post({
                type: 'preview', all, total, targets,
                keys: messages.map(keyOf),
                sampled: all && total > messages.length ? messages.length : undefined,
                environment: profile?.environment ?? '',
                profile: profile?.name ?? '',
                removeOriginal: getSetting('deadLetters.removeOriginalAfterResend'),
                edited: Object.keys(this.pendingEdits?.edits ?? {}),
                warnings: [
                    ...(again ? [`${again} of these were already resent from this window. They will be sent again.`] : []),
                    ...warnings,
                    'If the connection drops at the wrong moment, a message can arrive twice.'
                ]
            });
        } catch (error) {
            showOperationError('Cannot prepare the resend', error, this.target.profileId);
        }
    }

    private async resend(message: any): Promise<void> {
        const keys: string[] = Array.isArray(message.keys) ? message.keys : [];
        const edits = !message.all && keys.length === 1 && this.pendingEdits?.key === keys[0] ? this.pendingEdits.edits : undefined;
        this.pendingEdits = undefined;
        await this.run({
            action: 'resend',
            from: this.target.ref,
            source: this.target.source,
            ...(message.all ? { limit: Number(message.total) } : { keys }),
            removeOriginal: getSetting('deadLetters.removeOriginalAfterResend'),
            edits,
            note: String(message.note ?? '').trim() || undefined
        }, 'Error resending messages');
    }

    private async run(request: BulkRequest, errorPrefix: string): Promise<void> {
        await this.guarded(errorPrefix, async () => {
            const { provider } = this;
            const verb = request.action === 'resend' ? 'Resending' : 'Deleting';
            const report = await vscode.window.withProgress({
                location: vscode.ProgressLocation.Notification, title: `${verb} messages`, cancellable: true
            }, (progress, token) => {
                const abort = new AbortController();
                token.onCancellationRequested(() => abort.abort());
                let shown = 0;
                return provider.runBulk!(request, {
                    signal: abort.signal,
                    onProgress: (finished, total) => {
                        progress.report({ message: `${finished} of ${total}`, increment: (finished - shown) * 100 / total });
                        shown = finished;
                    }
                });
            });
            this.finish(request, report);
        });
    }

    private finish(request: BulkRequest, report: BulkReport): void {
        this.lastReport = report;
        if (request.action === 'resend') {
            const notSent = new Set([...report.failed, ...report.skipped].map(f => f.id));
            const sent = request.keys ? this.selected(request.keys) : this.messages;
            sent.filter(m => !notSent.has(m.id) && !notSent.has(keyOf(m))).forEach(m => this.resent.add(keyOf(m)));
        }
        this.post({ type: 'report', summary: summarize(report), report });
        const clean = !report.failed.length && !report.skipped.length && !report.notRemoved.length && !report.connectionLost;
        const text = `${summarize(report)}.${report.connectionLost ? ' The connection was lost.' : report.cancelled ? ' Cancelled.' : ''}`;
        if (clean && !report.cancelled) {
            vscode.window.showInformationMessage(text);
        } else {
            vscode.window.showWarningMessage(`${text} See the report in the message browser.`);
        }
        const targets = new Set(this.messages.map(m => m.deadLetter?.source?.name).filter(name => name !== undefined));
        targets.forEach(name => this.connections.emit(ConnectionManager.QUEUE_UPDATED, name));
    }

    private async redrive(): Promise<void> {
        await this.guarded('Error redriving messages', () =>
            runRedrive(this.provider, this.target.ref, this.connections.getStoredProfile(this.target.profileId)));
    }

    /** One action at a time, then a fresh list. */
    private async guarded(errorPrefix: string, work: () => Promise<unknown>): Promise<void> {
        if (this.busy) {
            vscode.window.showInformationMessage('Another action is still running on this queue.');
            return;
        }
        this.busy = true;
        this.post({ type: 'busy', busy: true });
        try {
            await work();
        } catch (error) {
            showOperationError(errorPrefix, error, this.target.profileId);
            return;
        } finally {
            this.busy = false;
            this.post({ type: 'busy', busy: false });
        }
        this.connections.emit(ConnectionManager.QUEUE_UPDATED, this.target.ref.name);
    }
}
