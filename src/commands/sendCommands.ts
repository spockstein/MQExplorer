import * as vscode from 'vscode';
import * as fs from 'fs/promises';
import * as path from 'path';
import { ConnectionManager } from '../services/connectionManager';
import { sendForm } from '../core/sendFields';
import { MessageDraft, parseTemplate } from '../core/template';
import { getSetting } from '../settings';
import { MessagePutWebview, SendTarget } from '../views/messagePutWebview';
import type { MQTreeItem } from '../views/mqExplorerTreeDataProvider';

export function registerSendCommands(context: vscode.ExtensionContext): void {
    const connections = ConnectionManager.getInstance(context);
    const target = (item: MQTreeItem | undefined): SendTarget | undefined => {
        if (!item?.profileId || !item.queueName) {
            vscode.window.showErrorMessage('Choose a queue or topic in the MQ Explorer view.');
            return undefined;
        }
        return {
            profileId: item.profileId, name: item.queueName, topic: item.type === 'topic',
            canBrowse: !['remote', 'cluster'].includes(item.queue?.queueKind ?? '')
        };
    };
    const send = (item: MQTreeItem) => {
        const to = target(item);
        if (to) {
            MessagePutWebview.show(context, to);
        }
    };

    context.subscriptions.push(
        vscode.commands.registerCommand('mqexplorer.putMessage', send),
        vscode.commands.registerCommand('mqexplorer.publishMessage', send),
        vscode.commands.registerCommand('mqexplorer.sendFromTemplate', async (item: MQTreeItem) => {
            const to = target(item);
            const file = to && await pickTemplate();
            if (!to || !file) {
                return;
            }
            try {
                const type = connections.getStoredProfile(to.profileId)?.providerType ?? '';
                const names = new Set(sendForm(type, { topic: !!to.topic, name: to.name }).fields.map(f => f.name));
                const text = Buffer.from(await vscode.workspace.fs.readFile(file)).toString('utf8');
                const draft: MessageDraft = await parseTemplate(text, type, names, body => readBodyFile(file, body));
                MessagePutWebview.show(context, to, draft);
            } catch (error) {
                vscode.window.showErrorMessage(`Cannot use ${path.basename(file.fsPath)}: ${(error as Error).message}`);
            }
        })
    );
}

async function pickTemplate(): Promise<vscode.Uri | undefined> {
    const browse = { label: '$(folder-opened) Choose a File...', file: undefined as vscode.Uri | undefined, description: '' };
    if (vscode.workspace.workspaceFolders?.length) {
        const folder = getSetting('templates.folder').replace(/\\/g, '/').replace(/^\.?\/+|\/+$/g, '');
        const files = await vscode.workspace.findFiles(folder ? `${folder}/**/*` : '**/*.json', null, 500);
        const items = files.sort((a, b) => a.path.localeCompare(b.path)).map(file => ({
            label: path.basename(file.path).replace(/\.json$/, ''), description: vscode.workspace.asRelativePath(file), file
        }));
        const picked = await vscode.window.showQuickPick([...items, browse], {
            title: 'Send from Template', matchOnDescription: true,
            placeHolder: items.length ? 'Choose a template' : `No templates in "${folder}" yet`
        });
        if (picked !== browse) {
            return picked?.file;
        }
    }
    return (await vscode.window.showOpenDialog({ canSelectMany: false, title: 'Send from Template' }))?.[0];
}

/** A template from someone else must not be able to send any file of this computer. */
async function readBodyFile(template: vscode.Uri, name: string): Promise<string> {
    const real = await fs.realpath(path.resolve(path.dirname(template.fsPath), name)).catch(() => {
        throw new Error(`the body file "${name}" was not found`);
    });
    const roots = await Promise.all((vscode.workspace.workspaceFolders ?? []).map(f => fs.realpath(f.uri.fsPath)));
    const inside = roots.some(root => {
        const relative = path.relative(root, real);
        return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
    });
    if (!inside) {
        throw new Error('"bodyFile" must be inside the workspace');
    }
    return fs.readFile(real, 'utf8');
}
