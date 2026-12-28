import * as vscode from 'vscode';
import type { ConnectionProfile, Environment } from '../models/connectionProfile';
import { isReadOnly } from '../core/safetyPolicy';
import { sendsLoginInPlainText } from '../core/profileMigration';
import { AuditLog } from '../services/auditLog';
import { ConnectionManager } from '../services/connectionManager';
import { GuardPrompts, SafetyGuard } from '../services/safetyGuard';
import { SafetyStatusBar } from '../services/safetyStatusBar';
import { getSetting } from '../settings';
import type { MQExplorerTreeDataProvider } from '../views/mqExplorerTreeDataProvider';

const TAG_PROMPT_KEY = 'mqexplorer.environmentPromptShown';
const HTTP_WARNING_KEY = 'mqexplorer.httpWarningShown';

type ProfileItem = { profileId?: string } | undefined;

const prompts: GuardPrompts = {
    async confirm(message, action) {
        return await vscode.window.showWarningMessage(message, { modal: true }, action) === action;
    },
    async typeText(title, prompt, expected) {
        const typed = await vscode.window.showInputBox({
            title,
            prompt,
            ignoreFocusOut: true,
            validateInput: value => value === expected ? undefined : `Type ${expected} exactly`
        });
        return typed === expected;
    },
    warn(message) {
        vscode.window.showWarningMessage(message);
    }
};

export function registerSafety(context: vscode.ExtensionContext, tree: MQExplorerTreeDataProvider): void {
    const connections = ConnectionManager.getInstance(context);
    const audit = new AuditLog(context.globalStorageUri.fsPath);
    const guard = new SafetyGuard(prompts, audit, () => getSetting('safety.unlockMinutes'));
    connections.setGuard(guard);
    tree.setGuard(guard);

    const statusBar = new SafetyStatusBar(connections, guard, () => {
        tree.refresh();
        connections.emit(ConnectionManager.ACCESS_CHANGED);
    });
    const register = (name: string, run: (item: ProfileItem) => unknown) =>
        context.subscriptions.push(vscode.commands.registerCommand(name, run));

    const pick = async (profiles: ConnectionProfile[], title: string) => profiles.length < 2
        ? profiles[0]
        : (await vscode.window.showQuickPick(
            profiles.map(profile => ({ label: profile.name, description: profile.environment, profile })), { title }))?.profile;

    const chosen = async (item: ProfileItem, title: string): Promise<ConnectionProfile | undefined> => {
        const profile = item?.profileId ? connections.getStoredProfile(item.profileId) : undefined;
        return profile ?? pick(statusBar.protectedProfiles(), title);
    };

    const unlock = async (profile: ConnectionProfile) => {
        if (!connections.isConnected(profile.id)) {
            vscode.window.showInformationMessage(`Connect to "${profile.name}" before unlocking it.`);
        } else if (guard.isLocked(profile)) {
            await guard.unlock(profile);
            statusBar.update();
        }
    };

    register('mqexplorer.unlockProfile', async item => {
        const profile = await chosen(item, 'Unlock for changes');
        if (!profile) {
            vscode.window.showInformationMessage('No connected profile is read-only.');
            return;
        }
        await unlock(profile);
    });
    register('mqexplorer.lockProfile', async item => {
        const profile = await chosen(item, 'Lock');
        if (profile) {
            guard.lock(profile.id);
            statusBar.update();
        }
    });
    register('mqexplorer.toggleLock', async () => {
        const profile = await pick(statusBar.protectedProfiles(), 'Lock or unlock');
        if (profile && guard.isLocked(profile)) {
            await unlock(profile);
        } else if (profile) {
            guard.lock(profile.id);
            statusBar.update();
        }
    });

    register('mqexplorer.setEnvironment', async item => {
        const profile = item?.profileId
            ? connections.getStoredProfile(item.profileId)
            : await pick(await connections.getConnectionProfiles(), 'Which profile?');
        if (profile) {
            await tagProfile(connections, profile);
            statusBar.update();
            tree.refresh();
        }
    });
    register('mqexplorer.tagProfiles', async () => {
        for (const profile of (await connections.getConnectionProfiles()).filter(p => !p.environment)) {
            if (!await tagProfile(connections, profile)) {
                break;
            }
        }
        statusBar.update();
        tree.refresh();
    });

    register('mqexplorer.showAuditLog', async () => {
        const content = await audit.readAll();
        if (!content) {
            vscode.window.showInformationMessage('The audit log is empty. It records every change made with MQ Explorer.');
            return;
        }
        await vscode.window.showTextDocument(await vscode.workspace.openTextDocument({ content, language: 'jsonl' }));
    });
    register('mqexplorer.exportAuditLog', async () => {
        const uri = await vscode.window.showSaveDialog({
            defaultUri: vscode.Uri.file('mqexplorer-audit.jsonl'),
            filters: { 'JSON lines': ['jsonl'] }
        });
        if (uri) {
            await vscode.workspace.fs.writeFile(uri, Buffer.from(await audit.readAll(), 'utf8'));
            vscode.window.showInformationMessage(`Audit log exported to ${uri.fsPath}`);
        }
    });
    register('mqexplorer.clearAuditLog', async () => {
        if (await prompts.confirm('Delete the whole audit log? This cannot be undone.', 'Delete Log')) {
            await audit.clear();
        }
    });

    connections.on(ConnectionManager.CONNECTIONS_CHANGED, () => statusBar.update());
    context.subscriptions.push(statusBar, vscode.workspace.onDidChangeConfiguration(event => {
        if (event.affectsConfiguration('mqexplorer')) {
            statusBar.update();
        }
    }));

    void showUpgradePrompts(context, connections);
}

async function tagProfile(connections: ConnectionManager, profile: ConnectionProfile): Promise<boolean> {
    const readOnly = getSetting('safety.prodReadOnlyByDefault');
    const choice = await vscode.window.showQuickPick<vscode.QuickPickItem & { value: Environment }>([
        { label: 'Local', value: 'local' },
        { label: 'Test', value: 'test' },
        { label: 'Prod', value: 'prod', detail: readOnly ? 'Read-only until you unlock it' : undefined }
    ], { title: `Environment for "${profile.name}"`, ignoreFocusOut: true });
    if (!choice) {
        return false;
    }
    await connections.saveConnectionProfile({
        ...profile,
        environment: choice.value,
        readOnly: choice.value === 'prod' ? readOnly : undefined
    });
    return true;
}

/** Each of these is shown once per workspace. */
async function showUpgradePrompts(context: vscode.ExtensionContext, connections: ConnectionManager): Promise<void> {
    const profiles = await connections.getConnectionProfiles();
    const once = async (key: string) => {
        if (context.workspaceState.get(key)) {
            return false;
        }
        await context.workspaceState.update(key, true);
        return true;
    };

    if (profiles.some(p => !p.environment && !isReadOnly(p)) && await once(TAG_PROMPT_KEY)) {
        const choose = 'Choose Environments';
        const answer = await vscode.window.showInformationMessage(
            'MQ Explorer can now protect production: mark each connection as local, test or prod.', choose, 'Not Now');
        if (answer === choose) {
            await vscode.commands.executeCommand('mqexplorer.tagProfiles');
        }
    }

    const plain = profiles.filter(sendsLoginInPlainText);
    if (plain.length > 0 && await once(HTTP_WARNING_KEY)) {
        const edit = 'Edit Connection';
        const answer = await vscode.window.showWarningMessage(
            `${plain.map(p => `"${p.name}"`).join(', ')} sends its RabbitMQ management login over plain HTTP. ` +
            'Change the management URL to https:// if your broker supports it.', edit);
        if (answer === edit) {
            await vscode.commands.executeCommand('mqexplorer.editConnectionProfile', { profileId: plain[0].id });
        }
    }
}
