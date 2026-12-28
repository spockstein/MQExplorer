import type { ConnectionProfile } from '../models/connectionProfile';

interface SecretField {
    /** Path inside connectionParams. */
    path: string[];
    /** SecretStorage key without the profile ID. */
    storageKey: string;
    /** Value left in the profile; undefined removes the field. */
    placeholder?: string;
}

const SECRET_FIELDS: Record<string, SecretField[]> = {
    ibmmq: [
        { path: ['password'], storageKey: 'mqexplorer.password' }
    ],
    rabbitmq: [
        { path: ['password'], storageKey: 'mqexplorer.password' },
        { path: ['tlsOptions', 'passphrase'], storageKey: 'mqexplorer.tlspassphrase' }
    ],
    kafka: [
        { path: ['sasl', 'password'], storageKey: 'mqexplorer.password', placeholder: '' }
    ],
    activemq: [
        { path: ['connectHeaders', 'passcode'], storageKey: 'mqexplorer.password' }
    ],
    azureservicebus: [
        { path: ['connectionString'], storageKey: 'mqexplorer.connectionstring' },
        { path: ['credential', 'clientSecret'], storageKey: 'mqexplorer.clientsecret' }
    ],
    awssqs: [
        { path: ['credentials', 'secretAccessKey'], storageKey: 'mqexplorer.secretaccesskey', placeholder: '' },
        { path: ['credentials', 'sessionToken'], storageKey: 'mqexplorer.sessiontoken' }
    ]
};

export interface ExtractedSecret {
    key: string;
    value: string;
}

/**
 * Returns a copy of the profile without secrets, plus the secrets to put in
 * SecretStorage. The input is not changed.
 */
export function splitSecrets<T extends ConnectionProfile>(profile: T): { profile: T; secrets: ExtractedSecret[] } {
    const clean = JSON.parse(JSON.stringify(profile)) as T;
    const secrets: ExtractedSecret[] = [];

    for (const field of SECRET_FIELDS[profile.providerType] || []) {
        const name = field.path[field.path.length - 1];
        let parent: any = clean.connectionParams;
        for (const step of field.path.slice(0, -1)) {
            parent = parent?.[step];
        }
        if (!parent?.[name]) {
            continue;
        }
        secrets.push({ key: `${field.storageKey}.${profile.id}`, value: String(parent[name]) });
        if (field.placeholder === undefined) {
            delete parent[name];
        } else {
            parent[name] = field.placeholder;
        }
    }

    return { profile: clean, secrets };
}

/** Every SecretStorage key a profile could have used, for any provider type. */
export function allSecretKeys(profileId: string): string[] {
    const keys = Object.values(SECRET_FIELDS).flat().map(field => field.storageKey);
    return [...new Set(keys)].map(key => `${key}.${profileId}`);
}
