import * as vscode from 'vscode';
import { isReadOnly } from '../core/safetyPolicy';
import type { ConnectionProfile } from '../models/connectionProfile';
import { getSetting } from '../settings';
import type { ConnectionManager } from './connectionManager';
import type { SafetyGuard } from './safetyGuard';

/** Shows the lock state of connected read-only profiles. Clicking it toggles the lock. */
export class SafetyStatusBar implements vscode.Disposable {
    private readonly item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
    private readonly timer: NodeJS.Timeout;
    private shown = '';

    constructor(
        private readonly connections: ConnectionManager,
        private readonly guard: SafetyGuard,
        private readonly onChange: () => void
    ) {
        this.item.command = 'mqexplorer.toggleLock';
        this.item.name = 'MQ Explorer';
        // An unlock can expire without any other event
        this.timer = setInterval(() => this.update(), 5000);
    }

    protectedProfiles(): ConnectionProfile[] {
        return [...this.connections.getActiveConnections().keys()]
            .map(id => this.connections.getStoredProfile(id))
            .filter((p): p is ConnectionProfile => p !== undefined && isReadOnly(p));
    }

    update(): void {
        const profiles = this.protectedProfiles();
        const text = profiles.map(profile => this.describe(profile)).join('   ');
        if (text !== this.shown) {
            this.shown = text;
            this.onChange();
        }
        if (!text || !getSetting('showStatusBarItem')) {
            this.item.hide();
            return;
        }
        const unlocked = profiles.some(p => !this.guard.isLocked(p));
        this.item.text = text;
        this.item.tooltip = profiles.map(p => p.name).join(', ') + '\nClick to lock or unlock';
        this.item.accessibilityInformation = { label: `MQ Explorer: ${text}`, role: 'button' };
        this.item.backgroundColor = unlocked ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
        this.item.show();
    }

    dispose(): void {
        clearInterval(this.timer);
        this.item.dispose();
    }

    private describe(profile: ConnectionProfile): string {
        const label = profile.environment?.toUpperCase() ?? profile.name;
        const until = this.guard.unlockedUntil(profile.id);
        if (until === undefined) {
            return `$(lock) ${label} · read-only`;
        }
        const time = new Date(until).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        return `$(unlock) ${label} · unlocked until ${time}`;
    }
}
