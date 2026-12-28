import * as vscode from 'vscode';
import type { AccessToken, GetTokenOptions, TokenCredential } from '@azure/identity';

const SCOPE = 'https://servicebus.azure.net/.default';

/** Signs in with the Microsoft account in VS Code, so no secret is stored. */
export class VsCodeAzureCredential implements TokenCredential {
    constructor(private readonly tenantId?: string) {}

    /** Asks the user to sign in if needed. Call this only when they clicked Connect. */
    async signIn(): Promise<void> {
        await this.session({ createIfNone: true });
    }

    /** Never opens a prompt, because the Watch view gets tokens too. */
    async getToken(_scopes: string | string[], _options?: GetTokenOptions): Promise<AccessToken> {
        const session = await this.session({ silent: true });
        if (!session) {
            throw new Error('The Microsoft sign-in has ended. Disconnect and connect again to sign in.');
        }
        return { token: session.accessToken, expiresOnTimestamp: expiryOf(session.accessToken) };
    }

    private session(options: vscode.AuthenticationGetSessionOptions): Thenable<vscode.AuthenticationSession | undefined> {
        const scopes = this.tenantId ? [SCOPE, `VSCODE_TENANT:${this.tenantId}`] : [SCOPE];
        return vscode.authentication.getSession('microsoft', scopes, options);
    }
}

/** VS Code does not say when a token ends, but the token does. */
export function expiryOf(token: string): number {
    try {
        const { exp } = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
        if (Number.isFinite(exp)) {
            return exp * 1000;
        }
    } catch {
        // Not a readable token
    }
    return Date.now() + 5 * 60000;
}
