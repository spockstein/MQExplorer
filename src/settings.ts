import * as vscode from 'vscode';

const DEFAULTS = {
    'safety.unlockMinutes': 15,
    'safety.prodReadOnlyByDefault': true,
    'browse.maxMessages': 100,
    'deadLetters.removeOriginalAfterResend': false,
    'sqs.browseVisibilitySeconds': 5,
    'watch.intervalSeconds': 10,
    'watch.defaultBacklogThreshold': 1000,
    'watch.defaultDeadLetterThreshold': 1,
    'templates.folder': '.mqexplorer/messages',
    messageSizeLimit: 1048576,
    defaultMessageFormat: 'auto' as 'auto' | 'text' | 'json' | 'xml' | 'hex',
    connectionTimeout: 30,
    showStatusBarItem: true,
    'developer.showTestCommands': false
};

type Settings = typeof DEFAULTS;

const MINIMUMS: Partial<Record<keyof Settings, number>> = {
    'safety.unlockMinutes': 1,
    'browse.maxMessages': 1,
    'sqs.browseVisibilitySeconds': 1,
    'watch.intervalSeconds': 5,
    'watch.defaultBacklogThreshold': 1,
    'watch.defaultDeadLetterThreshold': 1,
    messageSizeLimit: 1024,
    connectionTimeout: 1
};

/** Read at the time of use, so a changed setting applies without a reload. */
export function getSetting<K extends keyof Settings>(name: K): Settings[K] {
    const value = vscode.workspace.getConfiguration('mqexplorer').get(name, DEFAULTS[name]) as Settings[K];
    if (typeof DEFAULTS[name] !== 'number') {
        return value;
    }
    // settings.json can hold anything, whatever package.json says
    const usable = typeof value === 'number' && Number.isFinite(value) ? value : DEFAULTS[name] as number;
    return Math.max(MINIMUMS[name] ?? 0, usable) as Settings[K];
}
