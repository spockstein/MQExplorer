import * as crypto from 'crypto';
import type * as vscode from 'vscode';

export function createNonce(): string {
    return crypto.randomBytes(18).toString('base64');
}

export function escapeHtml(value: unknown): string {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
}

/** JSON that is safe inside a script tag: a value cannot close the tag. */
export function scriptJson(value: unknown): string {
    return (JSON.stringify(value) ?? 'null')
        .replace(/</g, '\\u003c')
        .replace(/\u2028/g, '\\u2028')
        .replace(/\u2029/g, '\\u2029');
}

/** Without a nonce no script can run. Nothing is ever loaded from outside. */
export function cspMeta(nonce?: string): string {
    const script = nonce ? ` script-src 'nonce-${nonce}';` : '';
    return `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';${script}">`;
}

/** A page whose script and style are files in media/. The script fills #app. */
export function mediaPage(webview: vscode.Webview, extensionUri: vscode.Uri, name: string, title: string, data?: unknown): string {
    const nonce = createNonce();
    const file = (path: string) => webview.asWebviewUri(extensionUri.with({ path: `${extensionUri.path}/media/${path}` })).toString();
    return `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}'">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>${escapeHtml(title)}</title>
    <link rel="stylesheet" href="${file('ui.css')}">
    <link rel="stylesheet" href="${file(`${name}.css`)}">
</head>
<body>
    <main id="app"></main>
    <script nonce="${nonce}">window.initialData = ${scriptJson(data ?? null)};</script>
    <script nonce="${nonce}" src="${file(`${name}.js`)}"></script>
</body>
</html>`;
}

/** A static page listing properties. It has no scripts. */
export function propertiesPage(title: string, properties: Record<string, unknown>): string {
    const rows = Object.entries(properties).map(([name, value]) => {
        const text = value instanceof Date ? value.toLocaleString()
            : value !== null && typeof value === 'object' ? JSON.stringify(value) : value;
        return `<tr><td>${escapeHtml(name)}</td><td>${escapeHtml(text)}</td></tr>`;
    }).join('\n');

    return `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    ${cspMeta()}
    <title>${escapeHtml(title)}</title>
    <style>
        body { font-family: var(--vscode-font-family); padding: 20px; color: var(--vscode-foreground); }
        table { width: 100%; border-collapse: collapse; }
        th, td { padding: 8px; text-align: left; border-bottom: 1px solid var(--vscode-panel-border); }
    </style>
</head>
<body>
    <h1>${escapeHtml(title)}</h1>
    <table>
        <tr><th scope="col">Property</th><th scope="col">Value</th></tr>
        ${rows}
    </table>
</body>
</html>`;
}
