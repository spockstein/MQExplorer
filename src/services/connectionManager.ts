import * as vscode from 'vscode';
import * as crypto from 'crypto';
import { EventEmitter } from 'events';
import { ConnectionProfile } from '../models/connectionProfile';
import type { IMQProvider } from '../providers/IMQProvider';
import { allSecretKeys, joinSecrets, RequiredSecret, requiredSecrets, splitSecrets } from '../core/profileSecrets';
import { migrateProfile, PROFILE_VERSION } from '../core/profileMigration';
import type { SafetyGuard } from './safetyGuard';
import { getSetting } from '../settings';

const PROFILES_KEY = 'mqexplorer.connectionProfiles';
const BACKUP_KEY = 'mqexplorer.connectionProfiles.backup';
const VERSION_KEY = 'mqexplorer.profileVersion';

/** Each broker library loads on the first connect, so activation stays fast. */
export function createProvider(providerType: string): IMQProvider {
    switch (providerType) {
        case 'ibmmq': return new (require('../providers/IBMMQProviderWrapper').IBMMQProviderWrapper)();
        case 'rabbitmq': return new (require('../providers/RabbitMQProvider').RabbitMQProvider)();
        case 'kafka': return new (require('../providers/KafkaProvider').KafkaProvider)();
        case 'activemq': return new (require('../providers/ActiveMQProvider').ActiveMQProvider)();
        case 'azureservicebus': return new (require('../providers/AzureServiceBusProvider').AzureServiceBusProvider)();
        case 'awssqs': return new (require('../providers/AWSSQSProvider').AWSSQSProvider)();
        default: throw new Error(`Unsupported provider type: ${providerType}`);
    }
}

/**
 * Manages connection profiles and active connections
 */
export class ConnectionManager {
    private static instance: ConnectionManager;
    private context: vscode.ExtensionContext;
    private activeConnections: Map<string, IMQProvider> = new Map();
    private outputChannel: vscode.OutputChannel;
    private profileUpgrade: Promise<void> | undefined;
    private guard: SafetyGuard | undefined;

    // Event emitter for queue depth changes
    private eventEmitter: EventEmitter = new EventEmitter().setMaxListeners(0);

    // Event names
    public static readonly QUEUE_DEPTH_CHANGED = 'queueDepthChanged';
    public static readonly QUEUE_UPDATED = 'queueUpdated';
    public static readonly CONNECTIONS_CHANGED = 'connectionsChanged';
    /** A profile was locked, unlocked, tagged, connected or disconnected. */
    public static readonly ACCESS_CHANGED = 'accessChanged';

    // Private constructor for singleton pattern
    private constructor(context: vscode.ExtensionContext) {
        this.context = context;
        this.outputChannel = vscode.window.createOutputChannel('MQExplorer: Connection Manager');
    }

    /**
     * Subscribe to events
     * @param event Event name
     * @param listener Callback function
     */
    public on(event: string, listener: (...args: any[]) => void): void {
        this.eventEmitter.on(event, listener);
    }

    public off(event: string, listener: (...args: any[]) => void): void {
        this.eventEmitter.off(event, listener);
    }

    /** True if the profile is read-only and not unlocked now. */
    public isLocked(profileId: string): boolean {
        const profile = this.getStoredProfile(profileId);
        return !!profile && this.guard?.isLocked(profile) !== false;
    }

    /**
     * Emit an event
     * @param event Event name
     * @param args Event arguments
     */
    public emit(event: string, ...args: any[]): void {
        this.eventEmitter.emit(event, ...args);
    }

    /**
     * Get the singleton instance of ConnectionManager
     */
    public static getInstance(context: vscode.ExtensionContext): ConnectionManager {
        if (!ConnectionManager.instance) {
            ConnectionManager.instance = new ConnectionManager(context);
        }
        return ConnectionManager.instance;
    }

    /**
     * Must be set before connecting: without a guard no provider is handed out
     */
    public setGuard(guard: SafetyGuard): void {
        this.guard = guard;
    }

    /** The profile as stored, without waiting. Undefined if it was deleted. */
    public getStoredProfile(profileId: string): ConnectionProfile | undefined {
        return this.context.workspaceState.get<ConnectionProfile[]>(PROFILES_KEY, []).find(p => p.id === profileId);
    }

    /** The profile with its secrets, for connecting. Never store or show the result. */
    public withSecrets(profile: ConnectionProfile): Promise<ConnectionProfile> {
        return joinSecrets(profile, key => this.context.secrets.get(key));
    }

    /**
     * Save a connection profile
     */
    public async saveConnectionProfile(profile: ConnectionProfile): Promise<void> {
        try {
            this.log(`Saving connection profile: ${profile.name}`);

            // Generate ID if not provided
            if (!profile.id) {
                profile.id = crypto.randomUUID();
            }

            // Take the secrets out first, so they are never written to workspace storage
            const { profile: cleanProfile, secrets } = splitSecrets(profile);
            await this.storeSecrets(profile, secrets);

            // Get existing profiles
            const profiles = [...await this.getConnectionProfiles()];

            // Check if profile with same ID already exists
            const existingIndex = profiles.findIndex(p => p.id === profile.id);

            if (existingIndex >= 0) {
                // Update existing profile
                profiles[existingIndex] = cleanProfile;
            } else {
                // Add new profile
                profiles.push(cleanProfile);
            }

            // Save profiles to workspace state
            await this.context.workspaceState.update(PROFILES_KEY, profiles);

            this.log(`Connection profile saved: ${profile.name}`);
        } catch (error) {
            this.log(`Error saving connection profile: ${(error as Error).message}`, true);
            throw error;
        }
    }

    /**
     * Get all saved connection profiles
     */
    public async getConnectionProfiles(): Promise<ConnectionProfile[]> {
        // Retried on the next call if it fails
        this.profileUpgrade ??= this.upgradeProfiles().catch(error => {
            this.profileUpgrade = undefined;
            this.log(`Could not update the stored profiles: ${(error as Error).message}`, true);
        });
        await this.profileUpgrade;

        const profiles = this.context.workspaceState.get<ConnectionProfile[]>(PROFILES_KEY, []);
        return profiles;
    }

    /**
     * Runs once per window and is safe to repeat. Moves secrets left behind by
     * versions before 0.5.19, then brings older profiles up to date. A value
     * already in secret storage is newer, so it wins.
     */
    private async upgradeProfiles(): Promise<void> {
        const state = this.context.workspaceState;
        const stored = state.get<ConnectionProfile[]>(PROFILES_KEY, []);
        const split = stored.map(profile => splitSecrets(profile));

        for (const { key, value } of split.flatMap(entry => entry.secrets)) {
            if (!await this.context.secrets.get(key)) {
                await this.context.secrets.store(key, value);
            }
        }

        let profiles = split.map(entry => entry.profile);
        const upgrade = state.get<number>(VERSION_KEY, 0) < PROFILE_VERSION;
        if (upgrade && profiles.length > 0) {
            await state.update(BACKUP_KEY, profiles);
            profiles = profiles.map(profile => {
                try {
                    return migrateProfile(profile);
                } catch (error) {
                    this.log(`Profile "${profile.name}" was left as it was: ${(error as Error).message}`, true);
                    return profile;
                }
            });
        }

        // Always rewrite: older versions changed the profile in memory only after
        // saving it, so the file can hold a secret that is not visible here
        if (profiles.length > 0) {
            await state.update(PROFILES_KEY, profiles);
        }
        if (upgrade) {
            await state.update(VERSION_KEY, PROFILE_VERSION);
        }
    }

    /** Secrets this profile needs to connect that are not stored, for asking after an import. */
    public async missingSecrets(profile: ConnectionProfile): Promise<RequiredSecret[]> {
        const missing: RequiredSecret[] = [];
        for (const secret of requiredSecrets(profile)) {
            if (!await this.context.secrets.get(secret.key)) {
                missing.push(secret);
            }
        }
        return missing;
    }

    public async storeSecret(secret: RequiredSecret, value: string): Promise<void> {
        await this.context.secrets.store(secret.key, value);
    }

    /**
     * Put a profile's secrets in secret storage
     */
    private async storeSecrets(profile: ConnectionProfile, secrets: Array<{ key: string; value: string }>): Promise<void> {
        for (const { key, value } of secrets) {
            await this.context.secrets.store(key, value);
        }

        // New AWS keys without a session token replace temporary ones, so the
        // old token must not be used with them
        const sessionKey = `mqexplorer.sessiontoken.${profile.id}`;
        if (secrets.some(s => s.key.startsWith('mqexplorer.secretaccesskey.')) && !secrets.some(s => s.key === sessionKey)) {
            await this.context.secrets.delete(sessionKey);
        }
    }

    /**
     * Delete a connection profile
     */
    public async deleteConnectionProfile(profileId: string): Promise<void> {
        try {
            this.log(`Deleting connection profile: ${profileId}`);

            // Get existing profiles
            const profiles = await this.getConnectionProfiles();

            // Filter out the profile to delete
            const updatedProfiles = profiles.filter(p => p.id !== profileId);

            // Save updated profiles to workspace state
            await this.context.workspaceState.update(PROFILES_KEY, updatedProfiles);

            // Delete any stored secrets for this profile
            for (const key of allSecretKeys(profileId)) {
                await this.context.secrets.delete(key);
            }

            // If there's an active connection for this profile, disconnect it
            if (this.activeConnections.has(profileId)) {
                await this.disconnect(profileId);
            }

            this.log(`Connection profile deleted: ${profileId}`);
        } catch (error) {
            this.log(`Error deleting connection profile: ${(error as Error).message}`, true);
            throw error;
        }
    }

    /**
     * Connect to a message queue system using a saved profile
     */
    public async connect(profileId: string): Promise<IMQProvider> {
        try {
            this.log(`Connecting using profile: ${profileId}`);

            // Check if already connected
            if (this.activeConnections.has(profileId)) {
                this.log(`Already connected to profile: ${profileId}`);
                return this.activeConnections.get(profileId)!;
            }

            // Get the profile
            const profiles = await this.getConnectionProfiles();
            const profile = profiles.find(p => p.id === profileId);

            if (!profile) {
                throw new Error(`Connection profile not found: ${profileId}`);
            }

            if (!this.guard) {
                throw new Error('MQ Explorer is still starting. Try again in a moment.');
            }

            const provider = createProvider(profile.providerType);
            // Lets IBM MQ report queue changes
            (provider as any).setConnectionManager?.(this);

            const { connectionParams } = await this.withSecrets(profile);
            await this.connectInTime(provider, connectionParams);

            // Only the guarded provider leaves this class, so nothing can skip the checks
            const guarded = this.guard.wrap(provider, () => this.getStoredProfile(profileId) ?? profile);

            // Store the active connection
            this.activeConnections.set(profileId, guarded);
            this.emit(ConnectionManager.CONNECTIONS_CHANGED);

            this.log(`Connected to profile: ${profileId}`);
            return guarded;
        } catch (error) {
            this.log(`Error connecting to profile: ${profileId} - ${(error as Error).message}`, true);
            throw error;
        }
    }

    /** Gives up after the connectionTimeout setting. */
    private async connectInTime(provider: IMQProvider, params: Record<string, any>): Promise<void> {
        const seconds = getSetting('connectionTimeout');
        const connecting = provider.connect(params, this.context);
        let timer: NodeJS.Timeout | undefined;
        try {
            await Promise.race([connecting, new Promise((_, reject) => {
                timer = setTimeout(() => {
                    // It may still connect later, and nothing would ever close it
                    connecting.then(() => provider.disconnect()).catch(() => undefined);
                    reject(new Error(`No connection after ${seconds} seconds. Check the host and port, or raise "mqexplorer.connectionTimeout".`));
                }, seconds * 1000);
            })]);
        } finally {
            clearTimeout(timer);
        }
    }

    /**
     * Disconnect from a message queue system
     */
    public async disconnect(profileId: string): Promise<void> {
        try {
            this.log(`Disconnecting from profile: ${profileId}`);

            // Check if connected
            if (!this.activeConnections.has(profileId)) {
                this.log(`Not connected to profile: ${profileId}`);
                return;
            }

            // Get the provider
            const provider = this.activeConnections.get(profileId)!;

            // An unlock ends with the connection, and a failed disconnect must not
            // leave a dead connection behind
            this.guard?.lock(profileId);
            this.activeConnections.delete(profileId);
            this.emit(ConnectionManager.CONNECTIONS_CHANGED);
            await provider.disconnect();

            this.log(`Disconnected from profile: ${profileId}`);
        } catch (error) {
            this.log(`Error disconnecting from profile: ${profileId} - ${(error as Error).message}`, true);
            throw error;
        }
    }

    /**
     * Get an active connection provider
     */
    public getProvider(profileId: string): IMQProvider | undefined {
        return this.activeConnections.get(profileId);
    }

    /**
     * Check if connected to a profile
     */
    public isConnected(profileId: string): boolean {
        return this.activeConnections.has(profileId) &&
               this.activeConnections.get(profileId)!.isConnected();
    }

    /**
     * Get all active connections
     */
    public getActiveConnections(): Map<string, IMQProvider> {
        return this.activeConnections;
    }

    /**
     * Export connection profiles to JSON. Secrets are never included.
     */
    public async exportConnectionProfiles(): Promise<string> {
        const profiles = await this.getConnectionProfiles();
        this.log(`Exported ${profiles.length} connection profiles`);
        return JSON.stringify(profiles.map(profile => splitSecrets(profile).profile), null, 2);
    }

    /**
     * Import connection profiles from a JSON string
     * @param json JSON string of connection profiles
     * @returns The imported profiles, without secrets
     */
    public async importConnectionProfiles(json: string): Promise<ConnectionProfile[]> {
        try {
            this.log('Importing connection profiles');

            // Parse the JSON
            const importedProfiles = JSON.parse(json) as ConnectionProfile[];

            if (!Array.isArray(importedProfiles)) {
                throw new Error('Invalid import format: expected an array of connection profiles');
            }

            // Get existing profiles
            const existingProfiles = [...await this.getConnectionProfiles()];

            // Track imported profiles
            const imported: ConnectionProfile[] = [];

            // Process each imported profile
            for (const importedProfile of importedProfiles) {
                // Validate required fields
                if (!importedProfile.name || !importedProfile.providerType) {
                    this.log(`Skipping invalid profile: ${importedProfile.name || 'unnamed'}`, true);
                    continue;
                }

                // Generate ID if not provided
                if (!importedProfile.id) {
                    importedProfile.id = crypto.randomUUID();
                }

                // Take the secrets out before the profile is stored
                const { profile, secrets } = splitSecrets(importedProfile);
                const cleanProfile = migrateProfile(profile);
                await this.storeSecrets(importedProfile, secrets);

                // Check if profile with same ID already exists
                const existingIndex = existingProfiles.findIndex(p => p.id === importedProfile.id);

                if (existingIndex >= 0) {
                    // Update existing profile. A file from before 0.6 has no
                    // environment, and must not remove the protection set here
                    const { environment, readOnly } = existingProfiles[existingIndex];
                    cleanProfile.environment ??= environment;
                    cleanProfile.readOnly ??= readOnly;
                    existingProfiles[existingIndex] = cleanProfile;
                } else {
                    // Add new profile
                    existingProfiles.push(cleanProfile);
                }

                imported.push(cleanProfile);
            }

            // Save updated profiles
            await this.context.workspaceState.update(PROFILES_KEY, existingProfiles);

            this.log(`Imported ${imported.length} connection profiles`);
            return imported;
        } catch (error) {
            this.log(`Error importing connection profiles: ${(error as Error).message}`, true);
            throw error;
        }
    }

    /**
     * Log a message to the output channel
     */
    private log(message: string, isError: boolean = false): void {
        const timestamp = new Date().toISOString();
        const logMessage = `[${timestamp}] ${message}`;

        this.outputChannel.appendLine(logMessage);

        if (isError) {
            console.error(logMessage);
        } else {
            console.log(logMessage);
        }
    }
}
