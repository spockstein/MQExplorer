import * as vscode from 'vscode';
import { BlockedError, OperationCancelledError } from '../services/safetyGuard';

/** Shows why connecting failed. An expired AWS sign-in gets a button that prepares the command. */
export async function showConnectError(error: unknown): Promise<void> {
    const { name, message, profile } = error as Error & { profile?: string };
    if (name === 'SsoExpiredError' && profile) {
        const open = 'Open Terminal';
        if (await vscode.window.showErrorMessage(message, open) === open) {
            const terminal = vscode.window.createTerminal('AWS sign-in');
            terminal.show();
            // Typed in but not run, so the user sees it first
            terminal.sendText(`aws sso login --profile ${/^[\w.@-]+$/.test(profile) ? profile : JSON.stringify(profile)}`, false);
        }
        return;
    }
    vscode.window.showErrorMessage(`Connection error: ${message}`);
}

/**
 * Shows why an operation failed. Shows nothing if the user cancelled it, and
 * offers to unlock if the profile is read-only.
 */
export function showOperationError(prefix: string, error: unknown, profileId?: string): void {
    if (error instanceof OperationCancelledError) {
        return;
    }
    if (error instanceof BlockedError) {
        const unlock = 'Unlock for Changes';
        vscode.window.showWarningMessage(error.message, ...(profileId ? [unlock] : [])).then(choice => {
            if (choice === unlock) {
                vscode.commands.executeCommand('mqexplorer.unlockProfile', { profileId });
            }
        });
        return;
    }
    vscode.window.showErrorMessage(`${prefix}: ${(error as Error).message}`);
}
