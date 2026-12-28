import * as vscode from 'vscode';
import type { ConnectionProfile } from '../models/connectionProfile';
import type { EntityRef, IMQProvider } from '../providers/IMQProvider';
import { OperationCancelledError } from '../services/safetyGuard';

const POLL_MS = 1000;

/** Has the broker move every dead letter back to its source queue. */
export async function runRedrive(provider: IMQProvider, ref: EntityRef, profile?: ConnectionProfile): Promise<void> {
    if (!provider.startRedrive) {
        throw new Error('This broker cannot redrive messages.');
    }
    const count = (await provider.getCounts?.(ref).catch(() => undefined))?.active;
    const go = 'Redrive All';
    const answer = await vscode.window.showWarningMessage(
        `Move ${count === undefined ? 'all' : `about ${count}`} messages from "${ref.name}" back to the queues they came from?`,
        {
            modal: true,
            detail: `Connection: ${profile?.name ?? ''}${profile?.environment ? ` (${profile.environment})` : ''}\n\n` +
                'AWS moves the messages, so none stay in the dead-letter queue, whatever the resend setting says. ' +
                'Messages that already moved stay moved if you cancel.'
        }, go);
    if (answer !== go) {
        throw new OperationCancelledError();
    }

    const task = await provider.startRedrive(ref);
    const last = await vscode.window.withProgress({
        location: vscode.ProgressLocation.Notification, title: `Redriving ${ref.name}`, cancellable: true
    }, async (progress, token) => {
        let cancelled: Promise<void> | undefined;
        let failure: unknown;
        token.onCancellationRequested(() => { cancelled ??= task.cancel().catch(error => { failure = error; }); });
        for (;;) {
            const status = await task.status();
            progress.report({ message: `${status.moved}${status.total ? ` of about ${status.total}` : ''} moved` });
            if (!status.running) {
                return { ...status, cancelled: !!cancelled };
            }
            await new Promise(resolve => setTimeout(resolve, POLL_MS));
            await cancelled;
            if (failure) {
                throw failure;
            }
        }
    });
    if (last.failure) {
        throw new Error(`${last.failure} (${last.moved} messages were moved)`);
    }
    vscode.window.showInformationMessage(`Redrive ${last.cancelled ? 'cancelled' : 'finished'}: ${last.moved} messages moved from ${ref.name}.`);
}
