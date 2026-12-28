import * as vscode from 'vscode';
import { entityLabel } from '../core/bulkRunner';
import { AlertKind, isDeadLetterPin, Pin, pinKey, PinState, Watcher } from '../core/watcher';
import { ConnectionManager } from '../services/connectionManager';
import { getSetting } from '../settings';
import { MessageBrowserWebview } from './messageBrowserWebview';
import type { MQTreeItem } from './mqExplorerTreeDataProvider';

const PINS_KEY = 'mqexplorer.pins';

class PinItem extends vscode.TreeItem {
    constructor(public readonly pin: Pin, state: PinState, profileName: string) {
        super(entityLabel(pin.ref));
        const counts = state.counts;
        const dead = isDeadLetterPin(pin);
        const parts = !state.connected ? ['not connected']
            : state.error ? ['cannot read the count']
            : !counts ? ['reading...']
            : dead ? [`${(pin.ref.subQueue ? counts.deadLetter : counts.active) ?? '?'} DL`]
            : [`${counts.active}`, counts.deadLetter ? `${counts.deadLetter} DL` : ''];
        // In words, so it does not depend on the colour of the icon
        const over = state.over.length > 0 && state.connected ? 'over threshold' : '';
        this.description = [...parts, over, profileName].filter(Boolean).join(' · ');
        this.tooltip = [`${this.label}: ${this.description}`, state.error].filter(Boolean).join('\n\n');
        this.contextValue = 'pin';
        this.iconPath = !state.connected ? new vscode.ThemeIcon('debug-disconnect')
            : state.error ? new vscode.ThemeIcon('error')
            : over ? new vscode.ThemeIcon('warning', new vscode.ThemeColor('charts.yellow')) : new vscode.ThemeIcon('pinned');
        this.command = { command: 'mqexplorer.browsePinned', title: 'Browse Messages', arguments: [this] };
    }
}

/** Pinned queues with their counts. Never connects by itself, and never reads a message. */
export function registerWatch(context: vscode.ExtensionContext): void {
    const connections = ConnectionManager.getInstance(context);
    const changed = new vscode.EventEmitter<void>();
    const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 49);
    status.name = 'MQ Explorer Watch';
    status.command = 'mqexplorer.watch.focus';
    const profileName = (id: string) => connections.getStoredProfile(id)?.name ?? 'deleted connection';

    const browse = (pin: Pin) => {
        if (!connections.isConnected(pin.profileId)) {
            vscode.window.showInformationMessage(`Connect to "${profileName(pin.profileId)}" first.`);
            return;
        }
        MessageBrowserWebview.show(context, { profileId: pin.profileId, ref: pin.ref, deadLetters: isDeadLetterPin(pin) });
    };

    const alert = async (pin: Pin, kind: AlertKind, count: number, threshold: number) => {
        const open = 'Browse Messages';
        const answer = await vscode.window.showWarningMessage(
            `${entityLabel(pin.ref)} on ${profileName(pin.profileId)} has ${count} ` +
            `${kind === 'deadLetter' ? 'dead letters' : 'messages'} (threshold: ${threshold}).`, open);
        if (answer === open) {
            browse(pin);
        }
    };

    const updateStatus = () => {
        const over = watcher.pins().filter(p => p.state.connected && p.state.over.length > 0);
        if (over.length === 0) {
            status.hide();
            return;
        }
        status.text = `$(warning) ${over.length} ${over.length === 1 ? 'queue' : 'queues'} over threshold`;
        status.tooltip = over.map(p => entityLabel(p.pin.ref)).join('\n');
        status.accessibilityInformation = { label: `MQ Explorer: ${over.length} queues over their threshold`, role: 'button' };
        status.show();
    };

    const watcher = new Watcher({
        isConnected: id => connections.isConnected(id),
        getCounts: pin => {
            const provider = connections.getProvider(pin.profileId);
            if (!provider?.getCounts) {
                throw new Error('This broker does not give counts');
            }
            return provider.getCounts(pin.ref);
        },
        thresholds: () => ({
            backlog: getSetting('watch.defaultBacklogThreshold'), deadLetter: getSetting('watch.defaultDeadLetterThreshold')
        }),
        intervalMs: () => getSetting('watch.intervalSeconds') * 1000,
        onAlert: (...args) => void alert(...args),
        onChange: () => {
            changed.fire();
            updateStatus();
        }
    });

    const stored = () => context.workspaceState.get<Pin[]>(PINS_KEY, []);
    const store = async (pins: Pin[]) => {
        await context.workspaceState.update(PINS_KEY, pins);
        watcher.setPins(pins);
    };

    const provider: vscode.TreeDataProvider<PinItem> = {
        onDidChangeTreeData: changed.event,
        getTreeItem: item => item,
        getChildren: item => item ? [] : watcher.pins().map(({ pin, state }) => new PinItem(pin, state, profileName(pin.profileId)))
    };

    const register = (name: string, run: (...args: any[]) => unknown) =>
        context.subscriptions.push(vscode.commands.registerCommand(name, run));

    register('mqexplorer.pinQueue', async (item: MQTreeItem) => {
        if (!item?.profileId || !item.ref) {
            return;
        }
        const pin: Pin = {
            profileId: item.profileId, ref: item.ref,
            deadLetters: item.type === 'deadLetters' || !!item.queue?.deadLetterOf?.length || undefined
        };
        const pins = stored();
        if (!pins.some(p => pinKey(p) === pinKey(pin))) {
            await store([...pins, pin]);
        }
        await vscode.commands.executeCommand('mqexplorer.watch.focus');
    });
    register('mqexplorer.unpinQueue', (item: PinItem) => item?.pin && store(stored().filter(p => pinKey(p) !== pinKey(item.pin))));
    register('mqexplorer.browsePinned', (item: PinItem) => item?.pin && browse(item.pin));
    register('mqexplorer.setThresholds', async (item: PinItem) => {
        if (!item?.pin) {
            return;
        }
        const ask = async (what: string, value: number | undefined, fallback: number) => {
            const text = await vscode.window.showInputBox({
                title: `Alert for ${entityLabel(item.pin.ref)}`,
                prompt: `Alert at this many ${what}. Leave empty for the default (${fallback}).`,
                value: value === undefined ? '' : String(value),
                validateInput: input => !input.trim() || /^[1-9]\d*$/.test(input.trim()) ? undefined : 'Enter a whole number above 0'
            });
            return text === undefined ? null : text.trim() ? Number(text) : undefined;
        };
        const pin = { ...stored().find(p => pinKey(p) === pinKey(item.pin)) ?? item.pin };
        if (!isDeadLetterPin(pin)) {
            const backlog = await ask('messages', pin.backlogThreshold, getSetting('watch.defaultBacklogThreshold'));
            if (backlog === null) {
                return;
            }
            pin.backlogThreshold = backlog;
        }
        // Only Service Bus counts dead letters together with the queue
        if (isDeadLetterPin(pin) || connections.getStoredProfile(pin.profileId)?.providerType === 'azureservicebus') {
            const dead = await ask('dead letters', pin.deadLetterThreshold, getSetting('watch.defaultDeadLetterThreshold'));
            if (dead === null) {
                return;
            }
            pin.deadLetterThreshold = dead;
        }
        await store(stored().map(p => pinKey(p) === pinKey(pin) ? pin : p));
    });

    const connectionsChanged = () => {
        // A deleted profile takes its pins with it
        const pins = stored().filter(p => connections.getStoredProfile(p.profileId));
        if (pins.length < stored().length) {
            void store(pins);
        } else {
            watcher.schedule();
        }
    };
    connections.on(ConnectionManager.CONNECTIONS_CHANGED, connectionsChanged);
    context.subscriptions.push(
        vscode.window.createTreeView('mqexplorer.watch', { treeDataProvider: provider }),
        vscode.workspace.onDidChangeConfiguration(event => {
            if (event.affectsConfiguration('mqexplorer.watch')) {
                watcher.setPins(stored());
            }
        }),
        { dispose: () => watcher.dispose() }, status, changed
    );
    watcher.setPins(stored());
}
