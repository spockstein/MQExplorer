import type { ConnectionProfile } from '../models/connectionProfile';

/** Raise this when migrateProfile learns a new step. */
export const PROFILE_VERSION = 1;

export function isLocalHost(host: string): boolean {
    return /^(localhost|127(\.\d+){3}|::1|\[::1\])$/i.test(host.trim());
}

/** Remote brokers get HTTPS, so credentials are not sent in plain text. */
export function defaultManagementUrl(host: string): string {
    const name = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
    return isLocalHost(host) ? `http://${name}:15672` : `https://${name}:15671`;
}

/**
 * Brings a 0.5.x profile up to date without changing how it connects. The
 * environment is left unset: guessing it wrong is worse than not knowing it.
 * Running it again changes nothing, and the input is not modified.
 */
export function migrateProfile<T extends ConnectionProfile>(profile: T): T {
    const migrated = JSON.parse(JSON.stringify(profile)) as T;
    const params = migrated.connectionParams as Record<string, any> | undefined;
    if (!params) {
        return migrated;
    }

    if (migrated.providerType === 'rabbitmq' && !params.managementUrl && params.host) {
        const host = String(params.host);
        const name = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
        params.managementUrl = `http://${name}:${params.managementPort || 15672}`;
    }
    if (migrated.providerType === 'azureservicebus' && !params.authMethod) {
        params.authMethod = params.useAadAuth ? 'clientSecret' : 'connectionString';
    }
    if (migrated.providerType === 'awssqs' && !params.authMethod) {
        params.authMethod = params.useProfileCredentials ? 'profile' : params.credentials ? 'keys' : 'default';
    }
    return migrated;
}

/** True if this profile sends its RabbitMQ management login unencrypted over a network. */
export function sendsLoginInPlainText(profile: ConnectionProfile): boolean {
    const url = profile.connectionParams?.managementUrl;
    if (profile.providerType !== 'rabbitmq' || typeof url !== 'string' || !URL.canParse(url)) {
        return false;
    }
    const { protocol, hostname } = new URL(url);
    return protocol === 'http:' && !isLocalHost(hostname);
}
