import * as vscode from 'vscode';
import { ConnectionManager } from '../services/connectionManager';
import { ConnectionProfileWebview } from '../views/connectionProfileWebview';
import { MQExplorerTreeDataProvider, MQTreeItem } from '../views/mqExplorerTreeDataProvider';
import { propertiesPage } from '../views/webviewHtml';
import { showConnectError, showOperationError } from '../views/operationError';

/**
 * Register all MQ Explorer commands
 */
export function registerCommands(context: vscode.ExtensionContext, treeDataProvider: MQExplorerTreeDataProvider): void {
    const connectionManager = ConnectionManager.getInstance(context);

    // Register commands

    // Connection profile commands
    context.subscriptions.push(
        vscode.commands.registerCommand('mqexplorer.addConnectionProfile', async () => {
            const selected = await vscode.window.showQuickPick([
                { label: 'IBM MQ', value: 'ibmmq' },
                { label: 'RabbitMQ', value: 'rabbitmq' },
                { label: 'Azure Service Bus', value: 'azureservicebus' },
                { label: 'AWS SQS', value: 'awssqs' },
                { label: 'Kafka', value: 'kafka' },
                { label: 'ActiveMQ', value: 'activemq' }
            ], { placeHolder: 'Select provider type' });

            if (selected) {
                new ConnectionProfileWebview(context).show(undefined, selected.value);
            }
        }),
        vscode.commands.registerCommand('mqexplorer.openCommandPalette', () =>
            vscode.commands.executeCommand('workbench.action.quickOpen', '>MQExplorer: '))
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('mqexplorer.editConnectionProfile', (item: MQTreeItem) => {
            if (!item.profileId) {
                vscode.window.showErrorMessage('No profile selected');
                return;
            }

            connectionManager.getConnectionProfiles().then(profiles => {
                const profile = profiles.find(p => p.id === item.profileId);

                if (!profile) {
                    vscode.window.showErrorMessage('Profile not found');
                    return;
                }

                const webview = new ConnectionProfileWebview(context);
                webview.show(profile);
            });
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('mqexplorer.deleteConnectionProfile', async (item: MQTreeItem) => {
            if (!item.profileId) {
                vscode.window.showErrorMessage('No profile selected');
                return;
            }

            const profiles = await connectionManager.getConnectionProfiles();
            const profile = profiles.find(p => p.id === item.profileId);

            if (!profile) {
                vscode.window.showErrorMessage('Profile not found');
                return;
            }

            const result = await vscode.window.showWarningMessage(
                `Are you sure you want to delete the connection profile "${profile.name}"?`,
                { modal: true },
                'Delete',
                'Cancel'
            );

            if (result === 'Delete') {
                await connectionManager.deleteConnectionProfile(item.profileId);
                treeDataProvider.refresh();
            }
        })
    );

    // Connection commands
    context.subscriptions.push(
        vscode.commands.registerCommand('mqexplorer.connect', async (item: MQTreeItem) => {
            if (!item.profileId) {
                vscode.window.showErrorMessage('No profile selected');
                return;
            }

            try {
                await connectionManager.connect(item.profileId);
                treeDataProvider.refresh();
            } catch (error) {
                await showConnectError(error);
            }
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('mqexplorer.disconnect', async (item: MQTreeItem) => {
            if (!item.profileId) {
                vscode.window.showErrorMessage('No profile selected');
                return;
            }

            try {
                await connectionManager.disconnect(item.profileId);
                treeDataProvider.refresh();
            } catch (error) {
                vscode.window.showErrorMessage(`Disconnection error: ${(error as Error).message}`);
            }
        })
    );

    // Queue commands
    context.subscriptions.push(
        vscode.commands.registerCommand('mqexplorer.refreshQueues', (item: MQTreeItem) => {
            treeDataProvider.refresh();
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('mqexplorer.clearQueue', async (item: MQTreeItem) => {
            if (!item.profileId || !item.queueName) {
                vscode.window.showErrorMessage('No queue selected');
                return;
            }

            // The safety guard asks for the queue name
            try {
                const provider = connectionManager.getProvider(item.profileId);

                if (!provider) {
                    throw new Error('Provider not found');
                }

                await provider.clearQueue(item.queueName);

                vscode.window.showInformationMessage(`Queue ${item.queueName} cleared`);

                // Emit queue updated event to trigger UI refresh
                connectionManager.emit('queueUpdated', item.queueName);

                // Refresh tree view immediately
                treeDataProvider.refresh();

                // Schedule additional refreshes to catch eventual consistency delays
                // (RabbitMQ Management API and ASB can take several seconds to update)
                setTimeout(() => treeDataProvider.refresh(), 1000);
                setTimeout(() => treeDataProvider.refresh(), 3000);
                setTimeout(() => treeDataProvider.refresh(), 6000);
            } catch (error) {
                showOperationError('Error clearing queue', error, item.profileId);
            }
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('mqexplorer.viewQueueProperties', async (item: MQTreeItem) => {
            if (!item.profileId || !item.queueName) {
                vscode.window.showErrorMessage('No queue selected');
                return;
            }

            try {
                const provider = connectionManager.getProvider(item.profileId);

                if (!provider) {
                    throw new Error('Provider not found');
                }

                const properties = await provider.getQueueProperties(item.queueName);

                const title = `Queue Properties: ${item.queueName}`;
                vscode.window.createWebviewPanel('mqexplorerQueueProperties', title, vscode.ViewColumn.One, { enableScripts: false })
                    .webview.html = propertiesPage(title, properties);
            } catch (error) {
                vscode.window.showErrorMessage(`Error getting queue properties: ${(error as Error).message}`);
            }
        })
    );

    // Topic commands
    context.subscriptions.push(
        vscode.commands.registerCommand('mqexplorer.refreshTopics', (item: MQTreeItem) => {
            treeDataProvider.refresh();
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('mqexplorer.viewTopicProperties', async (item: MQTreeItem) => {
            if (!item.profileId || !item.queueName) {
                vscode.window.showErrorMessage('No topic selected');
                return;
            }

            try {
                const provider = connectionManager.getProvider(item.profileId);

                if (!provider) {
                    throw new Error('Provider not found');
                }

                // Check if the provider supports topic properties
                if (!provider.getTopicProperties) {
                    throw new Error('Topic properties not supported by this provider');
                }

                const properties = await provider.getTopicProperties(item.label);

                const title = `Topic Properties: ${item.label}`;
                vscode.window.createWebviewPanel('mqexplorerTopicProperties', title, vscode.ViewColumn.One, { enableScripts: false })
                    .webview.html = propertiesPage(title, properties);
            } catch (error) {
                vscode.window.showErrorMessage(`Error getting topic properties: ${(error as Error).message}`);
            }
        })
    );

    // Channel commands
    context.subscriptions.push(
        vscode.commands.registerCommand('mqexplorer.refreshChannels', (item: MQTreeItem) => {
            treeDataProvider.refresh();
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('mqexplorer.viewChannelProperties', async (item: MQTreeItem) => {
            if (!item.profileId || !item.queueName) {
                vscode.window.showErrorMessage('No channel selected');
                return;
            }

            try {
                const provider = connectionManager.getProvider(item.profileId);

                if (!provider) {
                    throw new Error('Provider not found');
                }

                // Check if the provider supports channel properties
                if (!provider.getChannelProperties) {
                    throw new Error('Channel properties not supported by this provider');
                }

                const properties = await provider.getChannelProperties(item.queueName);

                const title = `Channel Properties: ${item.label}`;
                vscode.window.createWebviewPanel('mqexplorerChannelProperties', title, vscode.ViewColumn.One, { enableScripts: false })
                    .webview.html = propertiesPage(title, properties);
            } catch (error) {
                vscode.window.showErrorMessage(`Error getting channel properties: ${(error as Error).message}`);
            }
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('mqexplorer.startChannel', async (item: MQTreeItem) => {
            if (!item.profileId || !item.queueName) {
                vscode.window.showErrorMessage('No channel selected');
                return;
            }

            try {
                const provider = connectionManager.getProvider(item.profileId);

                if (!provider) {
                    throw new Error('Provider not found');
                }

                // Check if the provider supports starting channels
                if (!provider.startChannel) {
                    throw new Error('Starting channels not supported by this provider');
                }

                // Confirm with the user
                const result = await vscode.window.showWarningMessage(
                    `Are you sure you want to start channel "${item.label}"?`,
                    { modal: true },
                    'Start',
                    'Cancel'
                );

                if (result !== 'Start') {
                    return;
                }

                // Start the channel
                await provider.startChannel(item.queueName);

                vscode.window.showInformationMessage(`Channel ${item.label} started successfully`);

                // Refresh the tree view
                treeDataProvider.refresh();
            } catch (error) {
                showOperationError('Error starting channel', error, item.profileId);
            }
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('mqexplorer.stopChannel', async (item: MQTreeItem) => {
            if (!item.profileId || !item.queueName) {
                vscode.window.showErrorMessage('No channel selected');
                return;
            }

            try {
                const provider = connectionManager.getProvider(item.profileId);

                if (!provider) {
                    throw new Error('Provider not found');
                }

                // Check if the provider supports stopping channels
                if (!provider.stopChannel) {
                    throw new Error('Stopping channels not supported by this provider');
                }

                // Confirm with the user
                const result = await vscode.window.showWarningMessage(
                    `Are you sure you want to stop channel "${item.label}"?`,
                    { modal: true },
                    'Stop',
                    'Cancel'
                );

                if (result !== 'Stop') {
                    return;
                }

                // Stop the channel
                await provider.stopChannel(item.queueName);

                vscode.window.showInformationMessage(`Channel ${item.label} stopped successfully`);

                // Refresh the tree view
                treeDataProvider.refresh();
            } catch (error) {
                showOperationError('Error stopping channel', error, item.profileId);
            }
        })
    );

    // General commands
    context.subscriptions.push(
        vscode.commands.registerCommand('mqexplorer.refreshTreeView', () => {
            treeDataProvider.refresh();
        })
    );

    // Search/Filter commands
    context.subscriptions.push(
        vscode.commands.registerCommand('mqexplorer.searchFilter', async () => {
            const currentFilter = treeDataProvider.getFilter();

            const filter = await vscode.window.showInputBox({
                prompt: 'Enter search filter',
                placeHolder: 'Filter by name, type, etc.',
                value: currentFilter
            });

            if (filter !== undefined) {
                if (filter) {
                    treeDataProvider.setFilter(filter);
                    vscode.window.showInformationMessage(`Filter applied: "${filter}"`);
                } else {
                    treeDataProvider.clearFilter();
                    vscode.window.showInformationMessage('Filter cleared');
                }
            }
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('mqexplorer.clearFilter', () => {
            treeDataProvider.clearFilter();
            vscode.window.showInformationMessage('Filter cleared');
        })
    );

    // Import/Export commands
    context.subscriptions.push(
        vscode.commands.registerCommand('mqexplorer.exportConnectionProfiles', async () => {
            try {
                const json = await connectionManager.exportConnectionProfiles();

                // Show save dialog
                const uri = await vscode.window.showSaveDialog({
                    defaultUri: vscode.Uri.file('mqexplorer-profiles.json'),
                    filters: {
                        'JSON files': ['json'],
                        'All files': ['*']
                    },
                    title: 'Export Connection Profiles'
                });

                if (!uri) {
                    return; // User cancelled
                }

                // Write to file
                await vscode.workspace.fs.writeFile(uri, Buffer.from(json, 'utf8'));

                vscode.window.showInformationMessage(`Connection profiles exported to ${uri.fsPath}. Passwords and keys are not included.`);
            } catch (error) {
                vscode.window.showErrorMessage(`Error exporting connection profiles: ${(error as Error).message}`);
            }
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('mqexplorer.importConnectionProfiles', async () => {
            try {
                // Show open dialog
                const uri = await vscode.window.showOpenDialog({
                    canSelectFiles: true,
                    canSelectFolders: false,
                    canSelectMany: false,
                    filters: {
                        'JSON files': ['json'],
                        'All files': ['*']
                    },
                    title: 'Import Connection Profiles'
                });

                if (!uri || uri.length === 0) {
                    return; // User cancelled
                }

                // Read file
                const buffer = await vscode.workspace.fs.readFile(uri[0]);
                const json = new TextDecoder().decode(buffer);

                const imported = await connectionManager.importConnectionProfiles(json);
                treeDataProvider.refresh();

                // Exports hold no secrets, so ask for the ones that are needed
                let skipped = 0;
                for (const profile of imported) {
                    for (const secret of await connectionManager.missingSecrets(profile)) {
                        const value = await vscode.window.showInputBox({
                            title: `${secret.label} for "${profile.name}"`,
                            prompt: 'Stored in VS Code secret storage. Press Escape to skip.',
                            password: true,
                            ignoreFocusOut: true
                        });
                        if (value) {
                            await connectionManager.storeSecret(secret, value);
                        } else {
                            skipped++;
                        }
                    }
                }

                vscode.window.showInformationMessage(`Imported ${imported.length} connection profiles` +
                    (skipped ? `. ${skipped} passwords or keys were skipped; add them by editing the profile.` : ''));
            } catch (error) {
                vscode.window.showErrorMessage(`Error importing connection profiles: ${(error as Error).message}`);
            }
        })
    );
}
