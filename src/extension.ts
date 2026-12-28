import * as vscode from 'vscode';
import { registerCommands } from './commands/mqCommands';
import { registerQueueCommands } from './commands/queueCommands';
import { registerSendCommands } from './commands/sendCommands';
import { registerDeveloperCommands } from './commands/developerCommands';
import { registerSafety } from './commands/safetyCommands';
import { registerWatch } from './views/watchView';
import { MQExplorerTreeDataProvider } from './views/mqExplorerTreeDataProvider';

export function activate(context: vscode.ExtensionContext) {
	const treeDataProvider = new MQExplorerTreeDataProvider(context);

	// First, because nothing can connect without the safety guard
	registerSafety(context, treeDataProvider);
	registerCommands(context, treeDataProvider);
	registerQueueCommands(context);
	registerSendCommands(context);
	registerWatch(context);
	registerDeveloperCommands(context);

	context.subscriptions.push(
		vscode.window.createTreeView('mqexplorer', { treeDataProvider, showCollapseAll: true })
	);
}

export function deactivate() {
	// Everything is disposed through context.subscriptions
}
