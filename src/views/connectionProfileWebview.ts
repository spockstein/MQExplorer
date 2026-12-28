import * as vscode from 'vscode';
import { ConnectionManager, createProvider } from '../services/connectionManager';
import { ConnectionProfile } from '../models/connectionProfile';
import { migrateProfile, sendsLoginInPlainText } from '../core/profileMigration';
import { isReadOnly } from '../core/safetyPolicy';
import { getSetting } from '../settings';
import { showConnectError } from './operationError';
import { createNonce, cspMeta, escapeHtml, scriptJson } from './webviewHtml';

/**
 * Manages the webview for connection profile management
 */
export class ConnectionProfileWebview {
    private panel: vscode.WebviewPanel | undefined;
    private context: vscode.ExtensionContext;
    private connectionManager: ConnectionManager;
    private editingProfile: ConnectionProfile | undefined;
    private defaultProviderType: string = 'ibmmq';
    private prefill: Partial<ConnectionProfile> | undefined;

    constructor(context: vscode.ExtensionContext) {
        this.context = context;
        this.connectionManager = ConnectionManager.getInstance(context);
    }

    /**
     * Show the connection profile webview
     * @param profile Optional connection profile to edit
     * @param defaultProviderType Optional default provider type for new profiles
     * @param prefill Values to start a new profile with
     */
    public show(profile?: ConnectionProfile, defaultProviderType: string = 'ibmmq', prefill?: Partial<ConnectionProfile>): void {
        this.prefill = prefill;
        this.editingProfile = profile;
        this.defaultProviderType = defaultProviderType;

        // If panel already exists, reveal it
        if (this.panel) {
            this.panel.reveal();
            this.updateWebviewContent();
            return;
        }

        // Create a new panel
        this.panel = vscode.window.createWebviewPanel(
            'mqexplorerConnectionProfile',
            profile ? `Edit Connection: ${profile.name}` : 'New Connection Profile',
            vscode.ViewColumn.One,
            {
                enableScripts: true,
                retainContextWhenHidden: true
            }
        );

        // Set initial content
        this.updateWebviewContent();

        // Handle messages from the webview
        this.panel.webview.onDidReceiveMessage(
            async (message) => {
                switch (message.command) {
                    case 'saveProfile':
                        await this.saveProfile(message.profile);
                        break;
                    case 'testConnection':
                        await this.testConnection(message.profile);
                        break;
                    case 'cancel':
                        this.panel?.dispose();
                        break;
                    case 'error':
                        vscode.window.showErrorMessage(message.message);
                        break;
                    case 'info':
                        vscode.window.showInformationMessage(message.message);
                        break;
                }
            },
            undefined,
            this.context.subscriptions
        );

        // Handle panel disposal
        this.panel.onDidDispose(
            () => {
                this.panel = undefined;
            },
            null,
            this.context.subscriptions
        );
    }

    /**
     * Update the webview content
     */
    private updateWebviewContent(): void {
        if (!this.panel) {
            return;
        }

        this.panel.webview.html = this.getWebviewContent();
    }

    /**
     * Get default connection parameters for a provider type
     * @param providerType The provider type
     * @returns Default connection parameters for the provider type
     */
    private getDefaultConnectionParams(providerType: string): any {
        switch (providerType) {
            case 'ibmmq':
                return {
                    queueManager: '',
                    host: '',
                    port: 1414,
                    channel: 'SYSTEM.DEF.SVRCONN',
                    username: '',
                    useTLS: false
                };
            case 'rabbitmq':
                return {
                    host: '',
                    port: 5672,
                    vhost: '/',
                    username: 'guest',
                    useTLS: false
                };
            case 'kafka':
                return {
                    brokers: ['localhost:9092'],
                    clientId: 'mqexplorer',
                    ssl: false,
                    connectionTimeout: 30000,
                    authenticationTimeout: 10000
                };
            case 'activemq':
                return {
                    host: 'localhost',
                    port: 61613,
                    ssl: false,
                    connectTimeout: 10000,
                    reconnectOpts: {
                        maxReconnects: 10,
                        initialReconnectDelay: 1000,
                        maxReconnectDelay: 30000,
                        useExponentialBackOff: true,
                        maxReconnectAttempts: 10
                    }
                };
            case 'azureservicebus':
                return {
                    entityPath: '',
                    retryOptions: {
                        maxRetries: 3,
                        retryDelayInMs: 1000,
                        maxRetryDelayInMs: 30000
                    }
                };
            case 'awssqs':
                return {
                    region: 'us-east-1',
                    maxRetries: 3,
                    retryMode: 'standard'
                };
            default:
                return {};
        }
    }

    /**
     * Get the HTML content for the webview
     */
    private getWebviewContent(): string {
        const isEditing = !!this.editingProfile;
        const nonce = createNonce();
        const profile: ConnectionProfile = this.editingProfile || {
            id: '',
            name: '',
            providerType: this.defaultProviderType,
            ...this.prefill,
            connectionParams: { ...this.getDefaultConnectionParams(this.defaultProviderType), ...this.prefill?.connectionParams }
        };

        // Pre-compute all the values that need type assertions to avoid using 'as' in template literals
        const ibmmqParams = profile.providerType === 'ibmmq' ? profile.connectionParams : null;
        const rabbitmqParams = profile.providerType === 'rabbitmq' ? profile.connectionParams : null;
        const kafkaParams = profile.providerType === 'kafka' ? profile.connectionParams : null;
        const activemqParams = profile.providerType === 'activemq' ? profile.connectionParams : null;
        const azureParams = profile.providerType === 'azureservicebus' ? profile.connectionParams : null;
        const awssqsParams = profile.providerType === 'awssqs' ? profile.connectionParams : null;

        const azureAuth = azureParams?.authMethod ?? (azureParams?.useAadAuth ? 'clientSecret' : 'connectionString');
        const awsAuth = awssqsParams?.authMethod ?? (awssqsParams?.credentials ? 'keys' : 'profile');
        const options = (chosen: string, all: Array<[string, string]>) => all.map(([value, label]) =>
            `<option value="${value}" ${value === chosen ? 'selected' : ''}>${label}</option>`).join('');

        return `<!DOCTYPE html>
        <html lang="en">
        <head>
            <meta charset="UTF-8">
            ${cspMeta(nonce)}
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
            <title>${isEditing ? 'Edit' : 'New'} Connection Profile</title>
            <style>
                body {
                    font-family: var(--vscode-font-family);
                    padding: 20px;
                    color: var(--vscode-foreground);
                }
                .form-group {
                    margin-bottom: 15px;
                }
                label {
                    display: block;
                    margin-bottom: 5px;
                    font-weight: bold;
                }
                input, select, textarea {
                    width: 100%;
                    padding: 8px;
                    box-sizing: border-box;
                    background-color: var(--vscode-input-background);
                    color: var(--vscode-input-foreground);
                    border: 1px solid var(--vscode-input-border);
                }
                button {
                    padding: 8px 16px;
                    margin-right: 10px;
                    background-color: var(--vscode-button-background);
                    color: var(--vscode-button-foreground);
                    border: none;
                    cursor: pointer;
                }
                button:hover {
                    background-color: var(--vscode-button-hoverBackground);
                }
                .checkbox-group {
                    display: flex;
                    align-items: center;
                }
                textarea {
                    min-height: 70px;
                    resize: vertical;
                    font-family: var(--vscode-editor-font-family);
                }
                input::placeholder, textarea::placeholder {
                    color: var(--vscode-input-placeholderForeground);
                }
                .checkbox-group input {
                    width: auto;
                    margin-right: 10px;
                }
                .known-queues-section {
                    display: flex;
                    flex-direction: column;
                    gap: 8px;
                }
                .known-queues-section textarea {
                    min-height: 80px;
                    resize: vertical;
                    font-family: 'Courier New', monospace;
                    font-size: 12px;
                }
                .known-queues-controls {
                    display: flex;
                    gap: 8px;
                    flex-wrap: wrap;
                }
                .secondary-button {
                    background: var(--vscode-button-secondaryBackground);
                    color: var(--vscode-button-secondaryForeground);
                    border: 1px solid var(--vscode-button-border);
                    padding: 6px 12px;
                    border-radius: 2px;
                    cursor: pointer;
                    font-size: 12px;
                }
                .secondary-button:hover {
                    background: var(--vscode-button-secondaryHoverBackground);
                }
                .help-text {
                    color: var(--vscode-descriptionForeground);
                    font-size: 11px;
                    line-height: 1.4;
                }
                .actions {
                    margin-top: 20px;
                    display: flex;
                }
                .provider-specific {
                    margin-top: 20px;
                    border-top: 1px solid var(--vscode-input-border);
                    padding-top: 20px;
                }
                h2 {
                    margin-top: 0;
                }
            </style>
        </head>
        <body>
            <h1>${isEditing ? 'Edit' : 'New'} Connection Profile</h1>

            <div class="form-group">
                <label for="name">Profile Name</label>
                <input type="text" id="name" value="${escapeHtml(profile.name)}" required>
            </div>

            <div class="form-group">
                <label for="providerType">Provider Type</label>
                <select id="providerType">
                    <option value="ibmmq" ${profile.providerType === 'ibmmq' ? 'selected' : ''}>IBM MQ</option>
                    <option value="rabbitmq" ${profile.providerType === 'rabbitmq' ? 'selected' : ''}>RabbitMQ</option>
                    <option value="kafka" ${profile.providerType === 'kafka' ? 'selected' : ''}>Kafka</option>
                    <option value="activemq" ${profile.providerType === 'activemq' ? 'selected' : ''}>ActiveMQ</option>
                    <option value="azureservicebus" ${profile.providerType === 'azureservicebus' ? 'selected' : ''}>Azure Service Bus</option>
                    <option value="awssqs" ${profile.providerType === 'awssqs' ? 'selected' : ''}>AWS SQS</option>
                </select>
            </div>

            <div class="form-group">
                <label for="environment">Environment</label>
                <select id="environment">
                    <option value="" ${!profile.environment ? 'selected' : ''}>Not chosen</option>
                    <option value="local" ${profile.environment === 'local' ? 'selected' : ''}>Local</option>
                    <option value="test" ${profile.environment === 'test' ? 'selected' : ''}>Test</option>
                    <option value="prod" ${profile.environment === 'prod' ? 'selected' : ''}>Prod</option>
                </select>
            </div>

            <div class="form-group checkbox-group">
                <input type="checkbox" id="readOnly" ${isReadOnly(profile) ? 'checked' : ''}>
                <label for="readOnly">Read-only until unlocked</label>
            </div>

            <div class="form-group checkbox-group" id="allowBrowseGroup">
                <input type="checkbox" id="allowBrowse" ${profile.allowBrowseWithSideEffects ? 'checked' : ''}>
                <label for="allowBrowse">Allow browsing while read-only (RabbitMQ and SQS browsing changes messages)</label>
            </div>

            <div id="ibmmqParams" class="provider-specific" style="display: ${profile.providerType === 'ibmmq' ? 'block' : 'none'}">
                <h2>IBM MQ Connection Parameters</h2>

                <div class="form-group">
                    <label for="queueManager">Queue Manager</label>
                    <input type="text" id="queueManager" value="${escapeHtml(ibmmqParams ? ibmmqParams.queueManager || '' : '')}" required>
                </div>

                <div class="form-group">
                    <label for="ibmmq_host">Host</label>
                    <input type="text" id="ibmmq_host" value="${escapeHtml(ibmmqParams ? ibmmqParams.host || '' : '')}" required>
                </div>

                <div class="form-group">
                    <label for="ibmmq_port">Port</label>
                    <input type="number" id="ibmmq_port" value="${escapeHtml(ibmmqParams ? ibmmqParams.port || 1414 : 1414)}" required>
                </div>

                <div class="form-group">
                    <label for="channel">Channel</label>
                    <input type="text" id="channel" value="${escapeHtml(ibmmqParams ? ibmmqParams.channel || 'SYSTEM.DEF.SVRCONN' : 'SYSTEM.DEF.SVRCONN')}" required>
                </div>

                <div class="form-group">
                    <label for="ibmmq_username">Username (optional)</label>
                    <input type="text" id="ibmmq_username" value="${escapeHtml(ibmmqParams ? ibmmqParams.username || '' : '')}">
                </div>

                <div class="form-group">
                    <label for="ibmmq_password">Password (optional)</label>
                    <input type="password" id="ibmmq_password" placeholder="Enter password">
                </div>

                <div class="form-group checkbox-group">
                    <input type="checkbox" id="ibmmq_useTLS" ${ibmmqParams && ibmmqParams.useTLS ? 'checked' : ''}>
                    <label for="ibmmq_useTLS">Use TLS</label>
                </div>

                <div class="form-group">
                    <label for="knownQueues">Known Queues (Optional)</label>
                    <div class="known-queues-section">
                        <textarea id="knownQueues" rows="4" placeholder="Enter queue names separated by commas or new lines&#10;Example: DEV.QUEUE.1, DEV.QUEUE.2, PROD.QUEUE.1">${escapeHtml(ibmmqParams?.knownQueues?.join(', '))}</textarea>
                        <div class="help-text">
                            <small>💡 Specify queue names you have access to. These will be used as fallback when dynamic discovery fails due to authorization issues.</small>
                        </div>
                        <div class="known-queues-controls">
                            <button type="button" id="validateKnownQueues" class="secondary-button">Validate Queue Names</button>
                            <button type="button" id="clearKnownQueues" class="secondary-button">Clear All</button>
                        </div>
                    </div>
                </div>
            </div>

            <div id="rabbitmqParams" class="provider-specific" style="display: ${profile.providerType === 'rabbitmq' ? 'block' : 'none'}">
                <h2>RabbitMQ Connection Parameters</h2>

                <div class="form-group">
                    <label for="rabbitmq_host">Host</label>
                    <input type="text" id="rabbitmq_host" value="${escapeHtml(rabbitmqParams ? rabbitmqParams.host || '' : '')}" required>
                </div>

                <div class="form-group">
                    <label for="rabbitmq_port">Port (AMQP)</label>
                    <input type="number" id="rabbitmq_port" value="${escapeHtml(rabbitmqParams ? rabbitmqParams.port || 5672 : 5672)}" required>
                </div>

                <div class="form-group">
                    <label for="rabbitmq_management_url">Management API URL</label>
                    <input type="text" id="rabbitmq_management_url" value="${escapeHtml(rabbitmqParams ? rabbitmqParams.managementUrl || '' : '')}" placeholder="Leave empty for https://host:15671 (http://localhost:15672 for a local broker)">
                </div>

                <div class="form-group">
                    <label for="rabbitmq_management_username">Management Username (optional)</label>
                    <input type="text" id="rabbitmq_management_username" value="${escapeHtml(rabbitmqParams ? rabbitmqParams.managementUsername || '' : '')}">
                </div>

                <div class="form-group">
                    <label for="rabbitmq_management_password">Management Password (optional)</label>
                    <input type="password" id="rabbitmq_management_password" placeholder="Only if it has its own username">
                </div>

                <div class="form-group">
                    <label for="rabbitmq_management_ca">Management CA Certificate, PEM (optional)</label>
                    <textarea id="rabbitmq_management_ca" rows="4">${escapeHtml(rabbitmqParams?.managementTls?.ca)}</textarea>
                </div>

                <div class="form-group checkbox-group">
                    <input type="checkbox" id="rabbitmq_management_verify" ${rabbitmqParams?.managementTls?.rejectUnauthorized === false ? '' : 'checked'}>
                    <label for="rabbitmq_management_verify">Check the management API certificate</label>
                    <div class="help-text">
                        <small>&nbsp;Turning this off lets anyone on the network read the login.</small>
                    </div>
                </div>

                <div class="form-group">
                    <label for="vhost">Virtual Host (optional)</label>
                    <input type="text" id="vhost" value="${escapeHtml(rabbitmqParams ? rabbitmqParams.vhost || '/' : '/')}">
                </div>

                <div class="form-group">
                    <label for="rabbitmq_username">Username (optional)</label>
                    <input type="text" id="rabbitmq_username" value="${escapeHtml(rabbitmqParams ? rabbitmqParams.username || 'guest' : 'guest')}">
                </div>

                <div class="form-group">
                    <label for="rabbitmq_password">Password (optional)</label>
                    <input type="password" id="rabbitmq_password" placeholder="Enter password">
                </div>

                <div class="form-group checkbox-group">
                    <input type="checkbox" id="rabbitmq_useTLS" ${rabbitmqParams && rabbitmqParams.useTLS ? 'checked' : ''}>
                    <label for="rabbitmq_useTLS">Use TLS</label>
                </div>
            </div>

            <div id="kafkaParams" class="provider-specific" style="display: ${profile.providerType === 'kafka' ? 'block' : 'none'}">
                <h2>Kafka Connection Parameters</h2>

                <div class="form-group">
                    <label for="kafka_brokers">Brokers (comma-separated list of host:port)</label>
                    <input type="text" id="kafka_brokers" value="${escapeHtml(kafkaParams ? kafkaParams.brokers?.join(',') || 'localhost:9092' : 'localhost:9092')}" required>
                </div>

                <div class="form-group">
                    <label for="kafka_clientId">Client ID (optional)</label>
                    <input type="text" id="kafka_clientId" value="${escapeHtml(kafkaParams ? kafkaParams.clientId || 'mqexplorer' : 'mqexplorer')}">
                </div>

                <div class="form-group checkbox-group">
                    <input type="checkbox" id="kafka_ssl" ${kafkaParams && kafkaParams.ssl ? 'checked' : ''}>
                    <label for="kafka_ssl">Use SSL/TLS</label>
                </div>

                <div class="form-group checkbox-group">
                    <input type="checkbox" id="kafka_sasl" ${kafkaParams && kafkaParams.sasl ? 'checked' : ''}>
                    <label for="kafka_sasl">Use SASL Authentication</label>
                </div>

                <div id="kafka_sasl_params" style="display: ${kafkaParams && kafkaParams.sasl ? 'block' : 'none'}">
                    <div class="form-group">
                        <label for="kafka_sasl_mechanism">SASL Mechanism</label>
                        <select id="kafka_sasl_mechanism">
                            <option value="plain" ${kafkaParams && kafkaParams.sasl?.mechanism === 'plain' ? 'selected' : ''}>PLAIN</option>
                            <option value="scram-sha-256" ${kafkaParams && kafkaParams.sasl?.mechanism === 'scram-sha-256' ? 'selected' : ''}>SCRAM-SHA-256</option>
                            <option value="scram-sha-512" ${kafkaParams && kafkaParams.sasl?.mechanism === 'scram-sha-512' ? 'selected' : ''}>SCRAM-SHA-512</option>
                        </select>
                    </div>

                    <div class="form-group">
                        <label for="kafka_sasl_username">Username</label>
                        <input type="text" id="kafka_sasl_username" value="${escapeHtml(kafkaParams && kafkaParams.sasl ? kafkaParams.sasl.username || '' : '')}">
                    </div>

                    <div class="form-group">
                        <label for="kafka_sasl_password">Password</label>
                        <input type="password" id="kafka_sasl_password" placeholder="Enter password">
                    </div>
                </div>

                <div class="form-group">
                    <label for="kafka_connectionTimeout">Connection Timeout (ms)</label>
                    <input type="number" id="kafka_connectionTimeout" value="${escapeHtml(kafkaParams ? kafkaParams.connectionTimeout || 30000 : 30000)}">
                </div>

                <div class="form-group">
                    <label for="kafka_authenticationTimeout">Authentication Timeout (ms)</label>
                    <input type="number" id="kafka_authenticationTimeout" value="${escapeHtml(kafkaParams ? kafkaParams.authenticationTimeout || 10000 : 10000)}">
                </div>
            </div>

            <div id="activemqParams" class="provider-specific" style="display: ${profile.providerType === 'activemq' ? 'block' : 'none'}">
                <h2>ActiveMQ Connection Parameters</h2>

                <div class="form-group">
                    <label for="activemq_host">Host</label>
                    <input type="text" id="activemq_host" value="${escapeHtml(activemqParams ? activemqParams.host || 'localhost' : 'localhost')}" required>
                </div>

                <div class="form-group">
                    <label for="activemq_port">Port</label>
                    <input type="number" id="activemq_port" value="${escapeHtml(activemqParams ? activemqParams.port || 61613 : 61613)}" required>
                </div>

                <div class="form-group checkbox-group">
                    <input type="checkbox" id="activemq_ssl" ${activemqParams && activemqParams.ssl ? 'checked' : ''}>
                    <label for="activemq_ssl">Use SSL/TLS</label>
                </div>

                <h3>Connect Headers</h3>

                <div class="form-group">
                    <label for="activemq_login">Login (optional)</label>
                    <input type="text" id="activemq_login" value="${escapeHtml(activemqParams && activemqParams.connectHeaders ? activemqParams.connectHeaders.login || '' : '')}">
                </div>

                <div class="form-group">
                    <label for="activemq_passcode">Passcode (optional)</label>
                    <input type="password" id="activemq_passcode" placeholder="Enter passcode">
                </div>

                <div class="form-group">
                    <label for="activemq_host_header">Host Header (optional)</label>
                    <input type="text" id="activemq_host_header" value="${escapeHtml(activemqParams && activemqParams.connectHeaders ? activemqParams.connectHeaders.host || '' : '')}">
                </div>

                <div class="form-group">
                    <label for="activemq_heart_beat">Heart Beat (optional, format: cx,cy)</label>
                    <input type="text" id="activemq_heart_beat" value="${escapeHtml(activemqParams && activemqParams.connectHeaders ? activemqParams.connectHeaders['heart-beat'] || '10000,10000' : '10000,10000')}">
                </div>

                <div class="form-group">
                    <label for="activemq_accept_version">Accept Version (optional)</label>
                    <input type="text" id="activemq_accept_version" value="${escapeHtml(activemqParams && activemqParams.connectHeaders ? activemqParams.connectHeaders['accept-version'] || '1.0,1.1,1.2' : '1.0,1.1,1.2')}">
                </div>

                <div class="form-group">
                    <label for="activemq_connect_timeout">Connection Timeout (ms)</label>
                    <input type="number" id="activemq_connect_timeout" value="${escapeHtml(activemqParams ? activemqParams.connectTimeout || 10000 : 10000)}">
                </div>

                <h3>Reconnect Options</h3>

                <div class="form-group">
                    <label for="activemq_max_reconnects">Max Reconnects</label>
                    <input type="number" id="activemq_max_reconnects" value="${escapeHtml(activemqParams && activemqParams.reconnectOpts ? activemqParams.reconnectOpts.maxReconnects || 10 : 10)}">
                </div>

                <div class="form-group">
                    <label for="activemq_initial_reconnect_delay">Initial Reconnect Delay (ms)</label>
                    <input type="number" id="activemq_initial_reconnect_delay" value="${escapeHtml(activemqParams && activemqParams.reconnectOpts ? activemqParams.reconnectOpts.initialReconnectDelay || 1000 : 1000)}">
                </div>

                <div class="form-group">
                    <label for="activemq_max_reconnect_delay">Max Reconnect Delay (ms)</label>
                    <input type="number" id="activemq_max_reconnect_delay" value="${escapeHtml(activemqParams && activemqParams.reconnectOpts ? activemqParams.reconnectOpts.maxReconnectDelay || 30000 : 30000)}">
                </div>

                <div class="form-group checkbox-group">
                    <input type="checkbox" id="activemq_use_exponential_backoff" ${activemqParams && activemqParams.reconnectOpts?.useExponentialBackOff ? 'checked' : 'checked'}>
                    <label for="activemq_use_exponential_backoff">Use Exponential Backoff</label>
                </div>

                <div class="form-group">
                    <label for="activemq_max_reconnect_attempts">Max Reconnect Attempts</label>
                    <input type="number" id="activemq_max_reconnect_attempts" value="${escapeHtml(activemqParams && activemqParams.reconnectOpts ? activemqParams.reconnectOpts.maxReconnectAttempts || 10 : 10)}">
                </div>
            </div>

            <div id="azureservicebusParams" class="provider-specific" style="display: ${profile.providerType === 'azureservicebus' ? 'block' : 'none'}">
                <h2>Azure Service Bus Connection Parameters</h2>

                <div class="form-group">
                    <label for="azure_auth">Sign in with</label>
                    <select id="azure_auth">
                        ${options(azureAuth, [['connectionString', 'Connection string'], ['vscode', 'Microsoft Entra ID, with my VS Code account'], ['clientSecret', 'Microsoft Entra ID, with a client secret']])}
                    </select>
                </div>

                <div class="form-group" data-auth="connectionString">
                    <label for="azure_connection_string">Connection String</label>
                    <input type="password" id="azure_connection_string" placeholder="${isEditing ? 'Leave empty to keep the saved one' : 'Enter connection string'}">
                </div>

                <div class="form-group" data-auth="vscode clientSecret">
                    <label for="azure_namespace">Namespace</label>
                    <input type="text" id="azure_namespace" value="${escapeHtml(azureParams?.fullyQualifiedNamespace)}" placeholder="my-namespace.servicebus.windows.net">
                </div>

                <div class="form-group" data-auth="vscode clientSecret">
                    <label for="azure_tenant_id">Tenant ID</label>
                    <input type="text" id="azure_tenant_id" value="${escapeHtml(azureParams?.credential?.tenantId || azureParams?.tenantId)}" aria-describedby="azure_tenant_hint">
                    <span class="hint" id="azure_tenant_hint">With a VS Code account this is only needed for a tenant that is not your default</span>
                </div>

                <div class="form-group" data-auth="clientSecret">
                    <label for="azure_client_id">Client ID</label>
                    <input type="text" id="azure_client_id" value="${escapeHtml(azureParams?.credential?.clientId)}">
                </div>

                <div class="form-group" data-auth="clientSecret">
                    <label for="azure_client_secret">Client Secret</label>
                    <input type="password" id="azure_client_secret" placeholder="${isEditing ? 'Leave empty to keep the saved one' : 'Enter client secret'}">
                </div>

                <div class="form-group">
                    <label for="azure_known_queues">Queue names (optional)</label>
                    <input type="text" id="azure_known_queues" value="${escapeHtml(azureParams?.knownQueues?.join(', '))}" placeholder="orders, invoices" aria-describedby="azure_known_hint">
                    <span class="hint" id="azure_known_hint">Used when your role does not allow listing. Listing needs "Azure Service Bus Data Owner"</span>
                </div>

                <div class="form-group">
                    <label for="azure_known_subscriptions">Subscriptions (optional)</label>
                    <input type="text" id="azure_known_subscriptions" value="${escapeHtml(azureParams?.knownSubscriptions?.join(', '))}" placeholder="topic/subscription, topic/other">
                </div>

                <div class="form-group">
                    <label for="azure_entity_path">Entity Path (Queue or Topic name, optional)</label>
                    <input type="text" id="azure_entity_path" value="${escapeHtml(azureParams?.entityPath)}">
                </div>

                <h3>Retry Options</h3>

                <div class="form-group">
                    <label for="azure_max_retries">Max Retries</label>
                    <input type="number" id="azure_max_retries" value="${escapeHtml(azureParams && azureParams.retryOptions ? azureParams.retryOptions.maxRetries || 3 : 3)}">
                </div>

                <div class="form-group">
                    <label for="azure_retry_delay">Retry Delay (ms)</label>
                    <input type="number" id="azure_retry_delay" value="${escapeHtml(azureParams && azureParams.retryOptions ? azureParams.retryOptions.retryDelayInMs || 1000 : 1000)}">
                </div>

                <div class="form-group">
                    <label for="azure_max_retry_delay">Max Retry Delay (ms)</label>
                    <input type="number" id="azure_max_retry_delay" value="${escapeHtml(azureParams && azureParams.retryOptions ? azureParams.retryOptions.maxRetryDelayInMs || 30000 : 30000)}">
                </div>

                <div class="form-group">
                    <label for="azure_retry_mode">Retry Mode</label>
                    <select id="azure_retry_mode">
                        <option value="exponential" ${azureParams && azureParams.retryOptions?.mode === 'exponential' ? 'selected' : 'selected'}>Exponential</option>
                        <option value="fixed" ${azureParams && azureParams.retryOptions?.mode === 'fixed' ? 'selected' : ''}>Fixed</option>
                    </select>
                </div>
            </div>

            <div id="awssqsParams" class="provider-specific" style="display: ${profile.providerType === 'awssqs' ? 'block' : 'none'}">
                <h2>AWS SQS Connection Parameters</h2>

                <div class="form-group">
                    <label for="aws_region">Region</label>
                    <input type="text" id="aws_region" value="${escapeHtml(awssqsParams ? awssqsParams.region || 'us-east-1' : 'us-east-1')}" required>
                </div>

                <div class="form-group">
                    <label for="aws_auth">Sign in with</label>
                    <select id="aws_auth">
                        ${options(awsAuth, [['profile', 'AWS profile, including IAM Identity Center (SSO)'], ['default', 'Default credential chain'], ['keys', 'Access keys']])}
                    </select>
                </div>

                <div class="form-group" data-auth="profile">
                    <label for="aws_profile">Profile Name</label>
                    <input type="text" id="aws_profile" value="${escapeHtml(awssqsParams?.profile || 'default')}" aria-describedby="aws_profile_hint">
                    <span class="hint" id="aws_profile_hint">From your AWS config files. If it needs an MFA code, you are asked when you connect</span>
                </div>

                <div class="form-group" data-auth="default">
                    <span class="hint">Uses environment variables, your default profile or the role of this machine, in the order the AWS tools use.</span>
                </div>

                <div class="form-group" data-auth="keys">
                    <label for="aws_access_key_id">Access Key ID</label>
                    <input type="text" id="aws_access_key_id" value="${escapeHtml(awssqsParams?.credentials?.accessKeyId)}">
                </div>

                <div class="form-group" data-auth="keys">
                    <label for="aws_secret_access_key">Secret Access Key</label>
                    <input type="password" id="aws_secret_access_key" placeholder="${isEditing ? 'Leave empty to keep the saved one' : 'Enter secret access key'}">
                </div>

                <div class="form-group" data-auth="keys">
                    <label for="aws_session_token">Session Token (optional)</label>
                    <input type="password" id="aws_session_token">
                </div>

                <div class="form-group">
                    <label for="aws_known_queues">Queue names (optional)</label>
                    <input type="text" id="aws_known_queues" value="${escapeHtml(awssqsParams?.knownQueues?.join(', '))}" placeholder="orders, invoices" aria-describedby="aws_known_hint">
                    <span class="hint" id="aws_known_hint">Used when your permissions do not include sqs:ListQueues</span>
                </div>

                <div class="form-group">
                    <label for="aws_endpoint">Custom Endpoint URL (optional)</label>
                    <input type="text" id="aws_endpoint" value="${escapeHtml(awssqsParams ? awssqsParams.endpoint || '' : '')}" placeholder="e.g., http://localhost:4566 for LocalStack">
                </div>

                <div class="form-group">
                    <label for="aws_queue_url_prefix">Queue URL Prefix (optional)</label>
                    <input type="text" id="aws_queue_url_prefix" value="${escapeHtml(awssqsParams ? awssqsParams.queueUrlPrefix || '' : '')}" placeholder="e.g., https://sqs.us-east-1.amazonaws.com/123456789012">
                </div>

                <h3>Retry Options</h3>

                <div class="form-group">
                    <label for="aws_max_retries">Max Retries</label>
                    <input type="number" id="aws_max_retries" value="${escapeHtml(awssqsParams ? awssqsParams.maxRetries || 3 : 3)}">
                </div>

                <div class="form-group">
                    <label for="aws_retry_mode">Retry Mode</label>
                    <select id="aws_retry_mode">
                        <option value="standard" ${awssqsParams && awssqsParams.retryMode === 'standard' ? 'selected' : 'selected'}>Standard</option>
                        <option value="adaptive" ${awssqsParams && awssqsParams.retryMode === 'adaptive' ? 'selected' : ''}>Adaptive</option>
                    </select>
                </div>
            </div>

            <div class="actions">
                <button id="saveBtn">Save</button>
                <button id="testBtn">Test Connection</button>
                <button id="cancelBtn">Cancel</button>
            </div>

            <script nonce="${nonce}">
                (function() {
                    const vscode = acquireVsCodeApi();
                    const isEditing = ${scriptJson(isEditing)};

                    // Initialize form based on selected provider type when page loads
                    // Run immediately since the DOM is already loaded in a webview
                    const providerType = document.getElementById('providerType').value;

                    // Show only the parameters for the selected provider type
                    updateProviderSpecificParams(providerType);

                    // Add event listener for provider type change
                    document.getElementById('providerType').addEventListener('change', (event) => {
                        const newProviderType = event.target.value;
                        updateProviderSpecificParams(newProviderType);
                    });

                    // If this is a new profile (not editing), initialize form fields with default values
                    if (!${scriptJson(profile.id)}) {
                        // We'll initialize the form fields after all functions are defined
                        setTimeout(() => {
                            if (typeof setDefaultValues === 'function') {
                                setDefaultValues(providerType);
                            }
                        }, 0);
                    }

                    function readManagement() {
                        const value = id => document.getElementById(id).value.trim() || undefined;
                        const ca = value('rabbitmq_management_ca');
                        const verify = document.getElementById('rabbitmq_management_verify').checked;
                        return {
                            managementUrl: value('rabbitmq_management_url'),
                            managementUsername: value('rabbitmq_management_username'),
                            managementPassword: document.getElementById('rabbitmq_management_password').value || undefined,
                            managementTls: ca || !verify ? { ca, rejectUnauthorized: verify } : undefined
                        };
                    }

                    // Fields shared by every provider
                    function readSafety() {
                        return {
                            environment: document.getElementById('environment').value || undefined,
                            readOnly: document.getElementById('readOnly').checked,
                            allowBrowseWithSideEffects: document.getElementById('allowBrowse').checked || undefined
                        };
                    }

                    document.getElementById('environment').addEventListener('change', event => {
                        document.getElementById('readOnly').checked =
                            event.target.value === 'prod' && ${scriptJson(getSetting('safety.prodReadOnlyByDefault'))};
                    });

                    // An empty secret means "keep the saved one"
                    if (isEditing) {
                        document.querySelectorAll('input[type="password"]').forEach(input => {
                            input.placeholder = 'Leave empty to keep the saved value';
                        });
                    }

                    // Function to update provider-specific parameters visibility
                    function updateProviderSpecificParams(providerType) {
                        // Hide all provider-specific sections
                        document.getElementById('ibmmqParams').style.display = 'none';
                        document.getElementById('rabbitmqParams').style.display = 'none';
                        document.getElementById('kafkaParams').style.display = 'none';
                        document.getElementById('activemqParams').style.display = 'none';
                        document.getElementById('azureservicebusParams').style.display = 'none';
                        document.getElementById('awssqsParams').style.display = 'none';

                        // Show the selected provider's section
                        if (providerType === 'ibmmq') {
                            document.getElementById('ibmmqParams').style.display = 'block';
                        } else if (providerType === 'rabbitmq') {
                            document.getElementById('rabbitmqParams').style.display = 'block';
                        } else if (providerType === 'kafka') {
                            document.getElementById('kafkaParams').style.display = 'block';
                        } else if (providerType === 'activemq') {
                            document.getElementById('activemqParams').style.display = 'block';
                        } else if (providerType === 'azureservicebus') {
                            document.getElementById('azureservicebusParams').style.display = 'block';
                        } else if (providerType === 'awssqs') {
                            document.getElementById('awssqsParams').style.display = 'block';
                        }
                    }

                    // Handle save button
                    document.getElementById('saveBtn').addEventListener('click', () => {
                        const name = document.getElementById('name').value;
                        const providerType = document.getElementById('providerType').value;

                        if (!name) {
                            vscode.postMessage({
                                command: 'error',
                                message: 'Profile name is required'
                            });
                            return;
                        }

                        let newProfile = {
                            id: ${scriptJson(profile.id)},
                            name,
                            providerType,
                            ...readSafety()
                        };

                        // Add provider-specific parameters
                        if (providerType === 'ibmmq') {
                            const queueManager = document.getElementById('queueManager').value;
                            const host = document.getElementById('ibmmq_host').value;
                            const port = parseInt(document.getElementById('ibmmq_port').value, 10);
                            const channel = document.getElementById('channel').value;
                            const username = document.getElementById('ibmmq_username').value;
                            const password = document.getElementById('ibmmq_password').value;
                            const useTLS = document.getElementById('ibmmq_useTLS').checked;
                            const knownQueuesText = document.getElementById('knownQueues').value.trim();

                            if (!queueManager || !host || !channel) {
                                vscode.postMessage({
                                    command: 'error',
                                    message: 'Queue Manager, Host, and Channel are required'
                                });
                                return;
                            }

                            // Parse known queues
                            const knownQueues = knownQueuesText ? parseKnownQueues(knownQueuesText) : [];

                            newProfile.connectionParams = {
                                queueManager,
                                host,
                                port,
                                channel,
                                username: username || undefined,
                                password: password || undefined,
                                useTLS,
                                knownQueues: knownQueues.length > 0 ? knownQueues : undefined
                            };
                        } else if (providerType === 'rabbitmq') {
                            const host = document.getElementById('rabbitmq_host').value;
                            const port = parseInt(document.getElementById('rabbitmq_port').value, 10);
                            const management = readManagement();
                            const vhost = document.getElementById('vhost').value;
                            const username = document.getElementById('rabbitmq_username').value;
                            const password = document.getElementById('rabbitmq_password').value;
                            const useTLS = document.getElementById('rabbitmq_useTLS').checked;

                            if (!host) {
                                vscode.postMessage({
                                    command: 'error',
                                    message: 'Host is required'
                                });
                                return;
                            }

                            newProfile.connectionParams = {
                                host,
                                port,
                                ...management,
                                vhost: vhost || '/',
                                username: username || 'guest',
                                password: password || undefined,
                                useTLS
                            };
                        } else if (providerType === 'kafka') {
                            const brokersString = document.getElementById('kafka_brokers').value;
                            const clientId = document.getElementById('kafka_clientId').value;
                            const ssl = document.getElementById('kafka_ssl').checked;
                            const useSasl = document.getElementById('kafka_sasl').checked;
                            const connectionTimeout = parseInt(document.getElementById('kafka_connectionTimeout').value, 10);
                            const authenticationTimeout = parseInt(document.getElementById('kafka_authenticationTimeout').value, 10);

                            if (!brokersString) {
                                vscode.postMessage({
                                    command: 'error',
                                    message: 'At least one broker is required'
                                });
                                return;
                            }

                            // Parse brokers string into array
                            const brokers = brokersString.split(',').map(broker => broker.trim());

                            // Create connection params
                            newProfile.connectionParams = {
                                brokers,
                                clientId: clientId || 'mqexplorer',
                                ssl,
                                connectionTimeout,
                                authenticationTimeout
                            };

                            // Add SASL if enabled
                            if (useSasl) {
                                const mechanism = document.getElementById('kafka_sasl_mechanism').value;
                                const saslUsername = document.getElementById('kafka_sasl_username').value;
                                const saslPassword = document.getElementById('kafka_sasl_password').value;

                                if (!saslUsername) {
                                    vscode.postMessage({
                                        command: 'error',
                                        message: 'SASL username is required when SASL is enabled'
                                    });
                                    return;
                                }

                                newProfile.connectionParams.sasl = {
                                    mechanism: mechanism,
                                    username: saslUsername,
                                    password: saslPassword
                                };
                            }
                        } else if (providerType === 'activemq') {
                            const host = document.getElementById('activemq_host').value;
                            const port = parseInt(document.getElementById('activemq_port').value, 10);
                            const ssl = document.getElementById('activemq_ssl').checked;
                            const connectTimeout = parseInt(document.getElementById('activemq_connect_timeout').value, 10);

                            // Get connect headers
                            const login = document.getElementById('activemq_login').value;
                            const passcode = document.getElementById('activemq_passcode').value;
                            const hostHeader = document.getElementById('activemq_host_header').value;
                            const heartBeat = document.getElementById('activemq_heart_beat').value;
                            const acceptVersion = document.getElementById('activemq_accept_version').value;

                            // Get reconnect options
                            const maxReconnects = parseInt(document.getElementById('activemq_max_reconnects').value, 10);
                            const initialReconnectDelay = parseInt(document.getElementById('activemq_initial_reconnect_delay').value, 10);
                            const maxReconnectDelay = parseInt(document.getElementById('activemq_max_reconnect_delay').value, 10);
                            const useExponentialBackOff = document.getElementById('activemq_use_exponential_backoff').checked;
                            const maxReconnectAttempts = parseInt(document.getElementById('activemq_max_reconnect_attempts').value, 10);

                            if (!host) {
                                vscode.postMessage({
                                    command: 'error',
                                    message: 'Host is required'
                                });
                                return;
                            }

                            // Create connection params
                            newProfile.connectionParams = {
                                host,
                                port,
                                ssl,
                                connectTimeout
                            };

                            // Add connect headers if any are provided
                            if (login || passcode || hostHeader || heartBeat || acceptVersion) {
                                newProfile.connectionParams.connectHeaders = {};

                                if (login) {
                                    newProfile.connectionParams.connectHeaders.login = login;
                                }

                                if (passcode) {
                                    newProfile.connectionParams.connectHeaders.passcode = passcode;
                                }

                                if (hostHeader) {
                                    newProfile.connectionParams.connectHeaders.host = hostHeader;
                                }

                                if (heartBeat) {
                                    newProfile.connectionParams.connectHeaders['heart-beat'] = heartBeat;
                                }

                                if (acceptVersion) {
                                    newProfile.connectionParams.connectHeaders['accept-version'] = acceptVersion;
                                }
                            }

                            // Add reconnect options
                            newProfile.connectionParams.reconnectOpts = {
                                maxReconnects,
                                initialReconnectDelay,
                                maxReconnectDelay,
                                useExponentialBackOff,
                                maxReconnectAttempts
                            };
                        } else if (providerType === 'azureservicebus' || providerType === 'awssqs') {
                            const params = providerType === 'awssqs' ? readAws() : readAzure();
                            if (!params) {
                                return;
                            }
                            newProfile.connectionParams = params;
                        }

                        vscode.postMessage({
                            command: 'saveProfile',
                            profile: newProfile
                        });
                    });

                    // Handle test connection button
                    document.getElementById('testBtn').addEventListener('click', () => {
                        const name = document.getElementById('name').value;
                        const providerType = document.getElementById('providerType').value;

                        let testProfile = {
                            id: ${scriptJson(profile.id)},
                            name,
                            providerType
                        };

                        // Add provider-specific parameters
                        if (providerType === 'ibmmq') {
                            const queueManager = document.getElementById('queueManager').value;
                            const host = document.getElementById('ibmmq_host').value;
                            const port = parseInt(document.getElementById('ibmmq_port').value, 10);
                            const channel = document.getElementById('channel').value;
                            const username = document.getElementById('ibmmq_username').value;
                            const password = document.getElementById('ibmmq_password').value;
                            const useTLS = document.getElementById('ibmmq_useTLS').checked;
                            const knownQueuesText = document.getElementById('knownQueues').value.trim();

                            // Parse known queues
                            const knownQueues = knownQueuesText ? parseKnownQueues(knownQueuesText) : [];

                            testProfile.connectionParams = {
                                queueManager,
                                host,
                                port,
                                channel,
                                username: username || undefined,
                                password: password || undefined,
                                useTLS,
                                knownQueues: knownQueues.length > 0 ? knownQueues : undefined
                            };
                        } else if (providerType === 'rabbitmq') {
                            const host = document.getElementById('rabbitmq_host').value;
                            const port = parseInt(document.getElementById('rabbitmq_port').value, 10);
                            const management = readManagement();
                            const vhost = document.getElementById('vhost').value;
                            const username = document.getElementById('rabbitmq_username').value;
                            const password = document.getElementById('rabbitmq_password').value;
                            const useTLS = document.getElementById('rabbitmq_useTLS').checked;

                            testProfile.connectionParams = {
                                host,
                                port,
                                ...management,
                                vhost: vhost || '/',
                                username: username || 'guest',
                                password: password || undefined,
                                useTLS
                            };
                        } else if (providerType === 'kafka') {
                            const brokersString = document.getElementById('kafka_brokers').value;
                            const clientId = document.getElementById('kafka_clientId').value;
                            const ssl = document.getElementById('kafka_ssl').checked;
                            const useSasl = document.getElementById('kafka_sasl').checked;
                            const connectionTimeout = parseInt(document.getElementById('kafka_connectionTimeout').value, 10);
                            const authenticationTimeout = parseInt(document.getElementById('kafka_authenticationTimeout').value, 10);

                            // Parse brokers string into array
                            const brokers = brokersString.split(',').map(broker => broker.trim());

                            // Create connection params
                            testProfile.connectionParams = {
                                brokers,
                                clientId: clientId || 'mqexplorer',
                                ssl,
                                connectionTimeout,
                                authenticationTimeout
                            };

                            // Add SASL if enabled
                            if (useSasl) {
                                const mechanism = document.getElementById('kafka_sasl_mechanism').value;
                                const saslUsername = document.getElementById('kafka_sasl_username').value;
                                const saslPassword = document.getElementById('kafka_sasl_password').value;

                                testProfile.connectionParams.sasl = {
                                    mechanism: mechanism,
                                    username: saslUsername,
                                    password: saslPassword
                                };
                            }
                        } else if (providerType === 'activemq') {
                            const host = document.getElementById('activemq_host').value;
                            const port = parseInt(document.getElementById('activemq_port').value, 10);
                            const ssl = document.getElementById('activemq_ssl').checked;
                            const connectTimeout = parseInt(document.getElementById('activemq_connect_timeout').value, 10);

                            // Get connect headers
                            const login = document.getElementById('activemq_login').value;
                            const passcode = document.getElementById('activemq_passcode').value;
                            const hostHeader = document.getElementById('activemq_host_header').value;
                            const heartBeat = document.getElementById('activemq_heart_beat').value;
                            const acceptVersion = document.getElementById('activemq_accept_version').value;

                            // Get reconnect options
                            const maxReconnects = parseInt(document.getElementById('activemq_max_reconnects').value, 10);
                            const initialReconnectDelay = parseInt(document.getElementById('activemq_initial_reconnect_delay').value, 10);
                            const maxReconnectDelay = parseInt(document.getElementById('activemq_max_reconnect_delay').value, 10);
                            const useExponentialBackOff = document.getElementById('activemq_use_exponential_backoff').checked;
                            const maxReconnectAttempts = parseInt(document.getElementById('activemq_max_reconnect_attempts').value, 10);

                            // Create connection params
                            testProfile.connectionParams = {
                                host,
                                port,
                                ssl,
                                connectTimeout
                            };

                            // Add connect headers if any are provided
                            if (login || passcode || hostHeader || heartBeat || acceptVersion) {
                                testProfile.connectionParams.connectHeaders = {};

                                if (login) {
                                    testProfile.connectionParams.connectHeaders.login = login;
                                }

                                if (passcode) {
                                    testProfile.connectionParams.connectHeaders.passcode = passcode;
                                }

                                if (hostHeader) {
                                    testProfile.connectionParams.connectHeaders.host = hostHeader;
                                }

                                if (heartBeat) {
                                    testProfile.connectionParams.connectHeaders['heart-beat'] = heartBeat;
                                }

                                if (acceptVersion) {
                                    testProfile.connectionParams.connectHeaders['accept-version'] = acceptVersion;
                                }
                            }

                            // Add reconnect options
                            testProfile.connectionParams.reconnectOpts = {
                                maxReconnects,
                                initialReconnectDelay,
                                maxReconnectDelay,
                                useExponentialBackOff,
                                maxReconnectAttempts
                            };
                        } else if (providerType === 'azureservicebus' || providerType === 'awssqs') {
                            const params = providerType === 'awssqs' ? readAws() : readAzure();
                            if (!params) {
                                return;
                            }
                            testProfile.connectionParams = params;
                        }

                        vscode.postMessage({
                            command: 'testConnection',
                            profile: testProfile
                        });
                    });

                    // Handle cancel button
                    document.getElementById('cancelBtn').addEventListener('click', () => {
                        vscode.postMessage({
                            command: 'cancel'
                        });
                    });

                    // Function to set default values based on provider type
                    function setDefaultValues(providerType) {
                        // Set default values based on provider type
                        switch (providerType) {
                            case 'ibmmq':
                                document.getElementById('ibmmq_port').value = '1414';
                                document.getElementById('channel').value = 'SYSTEM.DEF.SVRCONN';
                                document.getElementById('ibmmq_useTLS').checked = false;
                                break;

                            case 'rabbitmq':
                                document.getElementById('rabbitmq_port').value = '5672';
                                document.getElementById('vhost').value = '/';
                                document.getElementById('rabbitmq_username').value = 'guest';
                                document.getElementById('rabbitmq_password').value = 'guest';
                                document.getElementById('rabbitmq_useTLS').checked = false;
                                break;

                            case 'kafka':
                                document.getElementById('kafka_brokers').value = 'localhost:9092';
                                document.getElementById('kafka_clientId').value = 'mqexplorer';
                                document.getElementById('kafka_ssl').checked = false;
                                document.getElementById('kafka_sasl').checked = false;
                                document.getElementById('kafka_connectionTimeout').value = '30000';
                                document.getElementById('kafka_authenticationTimeout').value = '10000';
                                document.getElementById('kafka_sasl_params').style.display = 'none';
                                break;

                            case 'activemq':
                                document.getElementById('activemq_host').value = 'localhost';
                                document.getElementById('activemq_port').value = '61613';
                                document.getElementById('activemq_ssl').checked = false;
                                document.getElementById('activemq_heart_beat').value = '10000,10000';
                                document.getElementById('activemq_accept_version').value = '1.0,1.1,1.2';
                                document.getElementById('activemq_connect_timeout').value = '10000';
                                document.getElementById('activemq_max_reconnects').value = '10';
                                document.getElementById('activemq_initial_reconnect_delay').value = '1000';
                                document.getElementById('activemq_max_reconnect_delay').value = '30000';
                                document.getElementById('activemq_use_exponential_backoff').checked = true;
                                document.getElementById('activemq_max_reconnect_attempts').value = '10';
                                break;

                        }
                    }

                    // Handle Kafka SASL checkbox
                    document.getElementById('kafka_sasl').addEventListener('change', (event) => {
                        const useSasl = event.target.checked;
                        document.getElementById('kafka_sasl_params').style.display = useSasl ? 'block' : 'none';
                    });

                    const value = id => document.getElementById(id).value.trim();
                    const names = id => {
                        const list = value(id).split(',').map(name => name.trim()).filter(Boolean);
                        return list.length > 0 ? list : undefined;
                    };
                    const refuse = message => { vscode.postMessage({ command: 'error', message }); return undefined; };

                    // Shows only the fields the chosen sign-in needs
                    for (const [selectId, sectionId] of [['azure_auth', 'azureservicebusParams'], ['aws_auth', 'awssqsParams']]) {
                        const select = document.getElementById(selectId);
                        const update = () => document.querySelectorAll('#' + sectionId + ' [data-auth]').forEach(field => {
                            field.style.display = field.dataset.auth.split(' ').includes(select.value) ? '' : 'none';
                        });
                        select.addEventListener('change', update);
                        update();
                    }

                    // Secrets left empty keep the saved ones, so they are only required for a new profile
                    function readAzure() {
                        const authMethod = value('azure_auth');
                        const params = {
                            authMethod,
                            entityPath: value('azure_entity_path') || undefined,
                            knownQueues: names('azure_known_queues'),
                            knownSubscriptions: names('azure_known_subscriptions'),
                            retryOptions: {
                                maxRetries: parseInt(value('azure_max_retries'), 10),
                                retryDelayInMs: parseInt(value('azure_retry_delay'), 10),
                                maxRetryDelayInMs: parseInt(value('azure_max_retry_delay'), 10),
                                mode: value('azure_retry_mode')
                            }
                        };
                        if ((params.knownSubscriptions || []).some(name => name.split('/').length !== 2)) {
                            return refuse('Write each subscription as topic/subscription');
                        }
                        if (authMethod === 'connectionString') {
                            params.connectionString = value('azure_connection_string');
                            return params.connectionString || isEditing ? params : refuse('Enter the connection string');
                        }
                        params.fullyQualifiedNamespace = value('azure_namespace');
                        if (!params.fullyQualifiedNamespace) {
                            return refuse('Enter the namespace');
                        }
                        const tenantId = value('azure_tenant_id');
                        if (authMethod === 'vscode') {
                            params.tenantId = tenantId || undefined;
                            return params;
                        }
                        const clientId = value('azure_client_id');
                        const clientSecret = value('azure_client_secret');
                        params.credential = { tenantId, clientId, clientSecret };
                        return tenantId && clientId && (clientSecret || isEditing) ? params
                            : refuse('Enter the tenant ID, client ID and client secret');
                    }

                    function readAws() {
                        const authMethod = value('aws_auth');
                        const params = {
                            authMethod,
                            region: value('aws_region'),
                            endpoint: value('aws_endpoint') || undefined,
                            queueUrlPrefix: value('aws_queue_url_prefix') || undefined,
                            knownQueues: names('aws_known_queues'),
                            maxRetries: parseInt(value('aws_max_retries'), 10),
                            retryMode: value('aws_retry_mode')
                        };
                        if (!params.region) {
                            return refuse('Enter the region');
                        }
                        if (authMethod === 'profile') {
                            params.profile = value('aws_profile') || 'default';
                        } else if (authMethod === 'keys') {
                            const accessKeyId = value('aws_access_key_id');
                            const secretAccessKey = value('aws_secret_access_key');
                            params.credentials = { accessKeyId, secretAccessKey, sessionToken: value('aws_session_token') || undefined };
                            if (!accessKeyId || (!secretAccessKey && !isEditing)) {
                                return refuse('Enter the access key ID and secret access key');
                            }
                        }
                        return params;
                    }

                    // Handle Known Queues validation button
                    document.getElementById('validateKnownQueues').addEventListener('click', () => {
                        const knownQueuesText = document.getElementById('knownQueues').value.trim();
                        if (!knownQueuesText) {
                            vscode.postMessage({
                                command: 'info',
                                message: 'No queue names to validate'
                            });
                            return;
                        }

                        const queueNames = parseKnownQueues(knownQueuesText);
                        const validationResults = validateQueueNames(queueNames);

                        if (validationResults.valid.length === 0) {
                            vscode.postMessage({
                                command: 'error',
                                message: 'No valid queue names found. Please check the format.'
                            });
                        } else {
                            const message = validationResults.invalid.length > 0
                                ? \`Valid: \${validationResults.valid.length}, Invalid: \${validationResults.invalid.length}. Invalid names: \${validationResults.invalid.join(', ')}\`
                                : \`All \${validationResults.valid.length} queue names are valid\`;

                            vscode.postMessage({
                                command: 'info',
                                message: message
                            });
                        }
                    });

                    // Handle Known Queues clear button
                    document.getElementById('clearKnownQueues').addEventListener('click', () => {
                        document.getElementById('knownQueues').value = '';
                    });

                    // Helper function to parse known queues from text
                    function parseKnownQueues(text) {
                        return text
                            .split(/[,\\n\\r]+/)
                            .map(name => name.trim())
                            .filter(name => name.length > 0);
                    }

                    // Helper function to validate queue names
                    function validateQueueNames(queueNames) {
                        const valid = [];
                        const invalid = [];

                        queueNames.forEach(name => {
                            // IBM MQ queue name validation rules:
                            // - Max 48 characters
                            // - Can contain A-Z, 0-9, period (.), underscore (_), forward slash (/), percent (%)
                            // - Cannot start with SYSTEM. (reserved)
                            if (name.length > 48) {
                                invalid.push(name + ' (too long)');
                            } else if (!/^[A-Z0-9._/%]+$/i.test(name)) {
                                invalid.push(name + ' (invalid characters)');
                            } else if (name.toUpperCase().startsWith('SYSTEM.')) {
                                invalid.push(name + ' (reserved name)');
                            } else {
                                valid.push(name);
                            }
                        });

                        return { valid, invalid };
                    }
                })();
            </script>
        </body>
        </html>`;
    }

    /** The form does not show TLS certificate options, so an edit must keep them. */
    private complete(profile: ConnectionProfile): ConnectionProfile {
        const saved = this.editingProfile;
        if (saved?.providerType === profile.providerType && saved.connectionParams.tlsOptions) {
            profile = {
                ...profile,
                connectionParams: { tlsOptions: saved.connectionParams.tlsOptions, ...profile.connectionParams }
            };
        }
        // An empty RabbitMQ management URL means the default for the host. Migration
        // would fill in the old http:// address instead
        return profile.providerType === 'rabbitmq' ? profile : migrateProfile(profile);
    }

    /**
     * Save a connection profile
     */
    private async saveProfile(profile: ConnectionProfile): Promise<void> {
        try {
            await this.connectionManager.saveConnectionProfile(this.complete(profile));

            if (sendsLoginInPlainText(profile)) {
                vscode.window.showWarningMessage(`"${profile.name}" is saved, but its management login is sent over plain HTTP. Use an https:// URL if your broker supports it.`);
            } else {
                vscode.window.showInformationMessage(`Connection profile "${profile.name}" saved`);
            }

            // Refresh the tree view
            vscode.commands.executeCommand('mqexplorer.refreshTreeView');

            // Close the panel
            this.panel?.dispose();
        } catch (error) {
            vscode.window.showErrorMessage(`Error saving connection profile: ${(error as Error).message}`);
        }
    }

    /**
     * Test a connection
     */
    private async testConnection(profile: ConnectionProfile): Promise<void> {
        try {
            const provider = createProvider(profile.providerType);
            // Fields left empty use the saved secrets
            const { connectionParams } = await this.connectionManager.withSecrets(this.complete(profile));
            await provider.connect(connectionParams);

            // Disconnect
            await provider.disconnect();

            vscode.window.showInformationMessage(`Connection test successful for "${profile.name}"`);
        } catch (error) {
            await showConnectError(error);
        }
    }
}
