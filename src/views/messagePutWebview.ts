import * as vscode from 'vscode';
import * as crypto from 'crypto';
import { ConnectionManager } from '../services/connectionManager';
import { sendForm, SendForm, toProperties } from '../core/sendFields';
import type { MessageDraft } from '../core/template';
import { MessageBrowserWebview } from './messageBrowserWebview';
import { mediaPage } from './webviewHtml';
import { showOperationError } from './operationError';

export interface SendTarget {
    profileId: string;
    name: string;
    /** A topic or exchange instead of a queue. */
    topic?: boolean;
    /** False if messages do not stay on this queue, such as on a remote queue. */
    canBrowse?: boolean;
}

/** These take the message ID we choose, so the message can be found again after sending. */
const OWN_MESSAGE_ID = new Set(['rabbitmq', 'azureservicebus']);

/** The form for sending one message. It stays open, so a message can be sent again. */
export class MessagePutWebview {
    private readonly connections: ConnectionManager;
    private readonly panel: vscode.WebviewPanel;
    private readonly form: SendForm;
    private readonly providerType: string;

    static show(context: vscode.ExtensionContext, target: SendTarget, draft?: MessageDraft): void {
        new MessagePutWebview(context, target, draft);
    }

    private constructor(private readonly context: vscode.ExtensionContext, private readonly target: SendTarget, draft?: MessageDraft) {
        this.connections = ConnectionManager.getInstance(context);
        const profile = this.connections.getStoredProfile(target.profileId);
        this.providerType = profile?.providerType ?? '';
        this.form = sendForm(this.providerType, { topic: !!target.topic, name: target.name });
        const title = `${target.topic ? 'Publish to' : 'Send to'} ${target.name}`;
        this.panel = vscode.window.createWebviewPanel('mqexplorerMessagePut', title, vscode.ViewColumn.One, {
            enableScripts: true,
            retainContextWhenHidden: true,
            localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'media')]
        });
        this.panel.webview.onDidReceiveMessage(message => this.receive(message));
        this.panel.webview.html = mediaPage(this.panel.webview, context.extensionUri, 'sendForm', title, {
            title, form: this.form, profile: profile?.name, environment: profile?.environment, draft
        });
    }

    private async receive(message: any): Promise<void> {
        switch (message.type) {
            case 'send': return this.send(message);
            case 'loadBody': return this.loadBody();
            case 'cancel': this.panel.dispose();
        }
    }

    private async send({ body, fields, headers }: { body: string; fields: Record<string, unknown>; headers: string }): Promise<void> {
        const { profileId, name, topic, canBrowse = true } = this.target;
        try {
            const properties = toProperties(this.form, fields, headers ?? '');
            const provider = this.connections.getProvider(profileId);
            if (!provider) {
                throw new Error('Not connected. Connect the profile again.');
            }
            if (OWN_MESSAGE_ID.has(this.providerType)) {
                properties.messageId ??= crypto.randomUUID();
            }
            if (topic) {
                if (!provider.publishMessage) {
                    throw new Error('This broker does not support publishing to topics.');
                }
                await provider.publishMessage(name, body, properties);
            } else {
                await provider.putMessage(name, body, properties);
            }
            void this.panel.webview.postMessage({ type: 'sent' });
            this.connections.emit(ConnectionManager.QUEUE_UPDATED, name);

            const view = 'View Message';
            const offer = !topic && canBrowse ? [view] : [];
            const answer = await vscode.window.showInformationMessage(`Message sent to ${name}`, ...offer);
            if (answer === view) {
                MessageBrowserWebview.show(this.context, {
                    profileId, ref: { kind: 'queue', name }, openMessage: properties.messageId as string | undefined
                });
            }
        } catch (error) {
            void this.panel.webview.postMessage({ type: 'failed' });
            showOperationError('The message was not sent', error, profileId);
        }
    }

    private async loadBody(): Promise<void> {
        const [file] = await vscode.window.showOpenDialog({ canSelectMany: false, title: 'Use a file as the message body' }) ?? [];
        if (!file) {
            return;
        }
        try {
            const bytes = Buffer.from(await vscode.workspace.fs.readFile(file));
            const body = bytes.toString('utf8');
            if (!Buffer.from(body, 'utf8').equals(bytes)) {
                throw new Error('it is not a text file, and sending it from this form would change it');
            }
            void this.panel.webview.postMessage({ type: 'body', body });
        } catch (error) {
            vscode.window.showErrorMessage(`Cannot use ${file.fsPath}: ${(error as Error).message}`);
        }
    }
}
