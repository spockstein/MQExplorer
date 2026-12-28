import * as vscode from 'vscode';
import type { ConnectionProfile } from '../models/connectionProfile';
import { ConnectionManager } from '../services/connectionManager';
import { ConnectionProfileWebview } from '../views/connectionProfileWebview';
import { MessageBrowserWebview } from '../views/messageBrowserWebview';
import type { MQTreeItem } from '../views/mqExplorerTreeDataProvider';
import { showOperationError } from '../views/operationError';
import { runRedrive } from '../views/redrive';

const TRANSMISSION = 'Messages on a transmission queue are waiting to be sent. They can only be looked at.';

export function registerQueueCommands(context: vscode.ExtensionContext): void {
    const connections = ConnectionManager.getInstance(context);
    const register = (name: string, run: (item: MQTreeItem) => unknown) =>
        context.subscriptions.push(vscode.commands.registerCommand(name, run));

    const browse = (item: MQTreeItem) => {
        if (!item?.profileId || !item.ref) {
            vscode.window.showErrorMessage('Choose a queue in the MQ Explorer view.');
            return;
        }
        MessageBrowserWebview.show(context, {
            profileId: item.profileId,
            ref: item.ref,
            source: item.source,
            deadLetters: item.type === 'deadLetters' || !!item.queue?.deadLetterOf?.length,
            viewOnly: item.queue?.isTransmission ? TRANSMISSION : undefined
        });
    };
    register('mqexplorer.browseMessages', browse);
    register('mqexplorer.browseDeadLetters', browse);
    register('mqexplorer.browseSubscriptionMessages', browse);

    register('mqexplorer.redriveAll', async item => {
        const provider = item?.profileId ? connections.getProvider(item.profileId) : undefined;
        if (!provider || !item.ref) {
            return;
        }
        try {
            await runRedrive(provider, item.ref, connections.getStoredProfile(item.profileId!));
        } catch (error) {
            showOperationError('Error redriving messages', error, item.profileId);
        } finally {
            connections.emit(ConnectionManager.QUEUE_UPDATED, item.ref.name);
        }
    });

    register('mqexplorer.browseTransmissionQueue', item => {
        const name = item?.queue?.remote?.xmitQueue;
        if (item?.profileId && name) {
            MessageBrowserWebview.show(context, { profileId: item.profileId, ref: { kind: 'queue', name }, viewOnly: TRANSMISSION });
        }
    });

    register('mqexplorer.openTargetQueue', async item => {
        const remote = item?.queue?.remote;
        if (!item?.profileId || !remote) {
            return;
        }
        const own = connections.getStoredProfile(item.profileId);
        const matches = (await connections.getConnectionProfiles()).filter(p =>
            p.providerType === 'ibmmq' && p.connectionParams.queueManager === remote.queueManager);
        if (matches.length === 0) {
            const create = 'New Connection';
            const answer = await vscode.window.showInformationMessage(
                `No saved connection uses the queue manager "${remote.queueManager}".`, create);
            if (answer === create) {
                new ConnectionProfileWebview(context).show(undefined, 'ibmmq', {
                    name: remote.queueManager, environment: own?.environment,
                    connectionParams: { queueManager: remote.queueManager }
                });
            }
            return;
        }
        const profile = await choose(matches, remote.queueManager);
        if (!profile) {
            return;
        }
        try {
            if (!connections.isConnected(profile.id)) {
                await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Connecting to ${profile.name}` },
                    () => connections.connect(profile.id));
            }
            if (!remote.queue) {
                vscode.window.showInformationMessage(`"${item.queueName}" stands for the queue manager ${remote.queueManager}, not for one queue. It is connected now.`);
                return;
            }
            MessageBrowserWebview.show(context, { profileId: profile.id, ref: { kind: 'queue', name: remote.queue } });
        } catch (error) {
            showOperationError(`Cannot open ${remote.queue} on ${remote.queueManager}`, error, profile.id);
        }
    });
}

async function choose(profiles: ConnectionProfile[], queueManager: string): Promise<ConnectionProfile | undefined> {
    if (profiles.length === 1) {
        return profiles[0];
    }
    const picked = await vscode.window.showQuickPick(
        profiles.map(profile => ({ label: profile.name, description: profile.environment, profile })),
        { title: `Connections to ${queueManager}` });
    return picked?.profile;
}
