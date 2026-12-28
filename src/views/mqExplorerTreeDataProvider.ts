import * as vscode from 'vscode';
import type { SafetyGuard } from '../services/safetyGuard';
import type { ConnectionProfile } from '../models/connectionProfile';
import { ChannelStatus, type EntityRef, type IMQProvider, type QueueInfo } from '../providers/IMQProvider';
import { isReadOnly } from '../core/safetyPolicy';
import {
    bindingDescription, contextValue, deadLetterNodes, queueActions, queueDescription, subscriptionDescription
} from '../core/treeModel';
import { ConnectionManager } from '../services/connectionManager';

export enum MQTreeItemType {
    CONNECTION_PROFILE = 'connectionProfile',
    QUEUE_MANAGER = 'queueManager',
    QUEUES_FOLDER = 'queuesFolder',
    QUEUE = 'queue',
    DEAD_LETTERS = 'deadLetters',
    TOPICS_FOLDER = 'topicsFolder',
    TOPIC = 'topic',
    BINDING = 'binding',
    SUBSCRIPTION = 'subscription',
    CHANNELS_FOLDER = 'channelsFolder',
    CHANNEL = 'channel',
    INFO = 'info'
}

interface ItemOptions {
    profileId?: string;
    description?: string;
    tooltip?: string;
    icon?: string;
    color?: string;
    context?: string;
    children?: 'collapsed' | 'expanded';
    /** Name of the queue, topic or channel, as the broker knows it. */
    name?: string;
    /** What browse, resend and watch work on. */
    ref?: EntityRef;
    /** The queue whose dead letters these are. */
    source?: EntityRef;
    queue?: QueueInfo;
}

export class MQTreeItem extends vscode.TreeItem {
    public readonly profileId?: string;
    public readonly queueName?: string;
    public readonly ref?: EntityRef;
    public readonly source?: EntityRef;
    public readonly queue?: QueueInfo;

    constructor(public readonly label: string, public readonly type: MQTreeItemType, options: ItemOptions = {}) {
        super(label, options.children === 'expanded' ? vscode.TreeItemCollapsibleState.Expanded
            : options.children === 'collapsed' ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
        this.profileId = options.profileId;
        this.queueName = options.name;
        this.ref = options.ref;
        this.source = options.source;
        this.queue = options.queue;
        this.description = options.description;
        this.tooltip = [`${label}${options.description ? ` (${options.description})` : ''}`, options.tooltip].filter(Boolean).join('\n\n');
        this.contextValue = options.context ?? type;
        if (options.icon) {
            this.iconPath = new vscode.ThemeIcon(options.icon, options.color ? new vscode.ThemeColor(options.color) : undefined);
        }
    }
}

const ENVIRONMENT_COLORS: Record<string, string> = { prod: 'charts.red', test: 'charts.yellow', local: 'charts.green' };

const CHANNELS: Partial<Record<ChannelStatus, { icon: string; context: string }>> = {
    [ChannelStatus.RUNNING]: { icon: 'play', context: 'runningChannel' },
    [ChannelStatus.RETRYING]: { icon: 'sync', context: 'retryingChannel' },
    [ChannelStatus.STOPPED]: { icon: 'stop', context: 'stoppedChannel' }
};

export class MQExplorerTreeDataProvider implements vscode.TreeDataProvider<MQTreeItem> {
    private readonly changed = new vscode.EventEmitter<MQTreeItem | undefined | void>();
    readonly onDidChangeTreeData = this.changed.event;

    private readonly connections: ConnectionManager;
    private guard: SafetyGuard | undefined;
    private filter = '';
    private later: NodeJS.Timeout | undefined;

    constructor(context: vscode.ExtensionContext) {
        this.connections = ConnectionManager.getInstance(context);
        this.connections.on(ConnectionManager.QUEUE_DEPTH_CHANGED, () => this.refresh());
        this.connections.on(ConnectionManager.QUEUE_UPDATED, () => {
            this.refresh();
            // RabbitMQ and SQS give counts that are some seconds old, so look once more
            clearTimeout(this.later);
            this.later = setTimeout(() => this.refresh(), 6000);
        });
    }

    setGuard(guard: SafetyGuard): void {
        this.guard = guard;
    }

    refresh(): void {
        this.changed.fire();
    }

    setFilter(filter: string): void {
        this.filter = filter;
        this.refresh();
    }

    getFilter(): string {
        return this.filter;
    }

    clearFilter(): void {
        this.setFilter('');
    }

    getTreeItem(element: MQTreeItem): vscode.TreeItem {
        return element;
    }

    async getChildren(element?: MQTreeItem): Promise<MQTreeItem[]> {
        if (!element) {
            return this.profiles();
        }
        const { profileId } = element;
        const provider = profileId ? this.connections.getProvider(profileId) : undefined;
        if (!profileId || !provider) {
            return [];
        }
        try {
            switch (element.type) {
                case MQTreeItemType.CONNECTION_PROFILE: return this.connected(profileId, provider);
                case MQTreeItemType.QUEUE_MANAGER: return this.folders(profileId, provider);
                case MQTreeItemType.QUEUES_FOLDER: return await this.queues(profileId, provider);
                case MQTreeItemType.QUEUE: return this.deadLetters(profileId, provider, element.queue!);
                case MQTreeItemType.TOPICS_FOLDER: return await this.topics(profileId, provider);
                case MQTreeItemType.TOPIC: return await this.topicChildren(profileId, provider, element.queueName!);
                case MQTreeItemType.SUBSCRIPTION: return [this.subscriptionDeadLetters(profileId, element.ref!, Number(element.queue?.counts?.deadLetter))];
                case MQTreeItemType.CHANNELS_FOLDER: return await this.channels(profileId, provider);
                default: return [];
            }
        } catch (error) {
            const { message } = error as Error;
            vscode.window.showErrorMessage(message);
            return [new MQTreeItem(`Error: ${message}`, MQTreeItemType.INFO, { icon: 'error', tooltip: message })];
        }
    }

    private matches(...values: Array<string | undefined>): boolean {
        const text = this.filter.toLowerCase();
        return !text || values.some(value => value?.toLowerCase().includes(text));
    }

    private orNone(items: MQTreeItem[], what: string): MQTreeItem[] {
        return items.length > 0 ? items
            : [new MQTreeItem(this.filter ? `No ${what} match the filter` : `No ${what} found`, MQTreeItemType.INFO, { icon: 'info' })];
    }

    private async profiles(): Promise<MQTreeItem[]> {
        const profiles = (await this.connections.getConnectionProfiles()).filter(profile => {
            const { queueManager, host, channel } = profile.connectionParams ?? {};
            // A connected profile stays, because the filter is also for its queues
            return this.connections.isConnected(profile.id) || this.matches(profile.name, queueManager, host, channel);
        });
        return this.orNone(profiles.map(profile => this.profile(profile)), 'connection profiles');
    }

    private profile(profile: ConnectionProfile): MQTreeItem {
        const connected = this.connections.isConnected(profile.id);
        const readOnly = isReadOnly(profile);
        const unlocked = readOnly && this.guard?.isLocked(profile) === false;
        const badge = profile.environment ? `[${profile.environment.toUpperCase()}]` : '[NO ENV]';
        const item = new MQTreeItem(`${badge} ${profile.name}`, MQTreeItemType.CONNECTION_PROFILE, {
            profileId: profile.id,
            children: connected ? 'expanded' : undefined,
            description: [
                profile.providerType,
                readOnly ? (unlocked ? 'unlocked' : 'read-only') : '',
                connected ? '' : 'disconnected'
            ].filter(Boolean).join(' · '),
            context: (connected ? 'connectedProfile' : 'disconnectedProfile') +
                (readOnly && connected ? (unlocked ? '.unlocked' : '.locked') : ''),
            icon: readOnly ? (unlocked ? 'unlock' : 'lock') : connected ? 'plug' : 'debug-disconnect',
            color: ENVIRONMENT_COLORS[profile.environment ?? '']
        });
        // VS Code remembers by ID what is folded, so a new one lets the profile open when it connects
        item.id = `${profile.id}:${connected}`;
        return item;
    }

    private connected(profileId: string, provider: IMQProvider): MQTreeItem[] {
        const profile = this.connections.getStoredProfile(profileId);
        if (profile?.providerType !== 'ibmmq') {
            return this.folders(profileId, provider);
        }
        return [new MQTreeItem(profile.connectionParams.queueManager || profile.name, MQTreeItemType.QUEUE_MANAGER, {
            profileId, children: 'expanded', description: 'Queue Manager', icon: 'server'
        })];
    }

    private folders(profileId: string, provider: IMQProvider): MQTreeItem[] {
        const type = this.connections.getStoredProfile(profileId)?.providerType;
        const folder = (label: string, kind: MQTreeItemType, icon: string) =>
            new MQTreeItem(label, kind, { profileId, children: 'collapsed', icon });
        const folders = [folder('Queues', MQTreeItemType.QUEUES_FOLDER, 'database')];
        if (provider.listTopics && type !== 'awssqs') {
            folders.push(folder(type === 'rabbitmq' ? 'Exchanges' : 'Topics', MQTreeItemType.TOPICS_FOLDER, 'broadcast'));
        }
        if (provider.listChannels && type !== 'rabbitmq' && type !== 'azureservicebus' && type !== 'awssqs') {
            folders.push(folder('Channels', MQTreeItemType.CHANNELS_FOLDER, 'circuit-board'));
        }
        return folders;
    }

    private async queues(profileId: string, provider: IMQProvider): Promise<MQTreeItem[]> {
        const can = provider.getCapabilities?.();
        const queues = (await provider.listQueues()).filter(queue => this.matches(queue.name, queue.description, queue.remote?.queue));
        return this.orNone(queues.map(queue => {
            const { actions, why } = queueActions(queue, can, provider.supportsClear !== false);
            const hasChildren = deadLetterNodes(queue).length > 0 || !!queue.deadLetterWarning;
            return new MQTreeItem(queue.name, MQTreeItemType.QUEUE, {
                profileId,
                name: queue.name,
                queue,
                ref: { kind: 'queue', name: queue.name },
                description: queueDescription(queue),
                tooltip: [queue.queueKind ? queue.description : '', why, queue.deadLetterWarning].filter(Boolean).join('\n\n'),
                icon: queue.deadLetterWarning ? 'warning' : queue.queueKind === 'remote' || queue.isTransmission ? 'arrow-swap'
                    : queue.queueKind === 'alias' ? 'link' : queue.queueKind === 'model' ? 'symbol-structure' : 'inbox',
                context: contextValue('queue', actions),
                children: hasChildren ? 'collapsed' : undefined
            });
        }), 'queues');
    }

    private deadLetters(profileId: string, provider: IMQProvider, queue: QueueInfo): MQTreeItem[] {
        const redrive = provider.getCapabilities?.().redrive ? ['redrive' as const] : [];
        const items = deadLetterNodes(queue).map(({ ref, label, description }) => new MQTreeItem(label, MQTreeItemType.DEAD_LETTERS, {
            profileId, ref, description, name: ref.name,
            source: { kind: 'queue', name: queue.name },
            icon: 'warning',
            context: contextValue('deadLetters', ['browse', ...redrive, 'pin'])
        }));
        if (queue.deadLetterWarning) {
            items.push(new MQTreeItem(queue.deadLetterWarning, MQTreeItemType.INFO, { icon: 'warning', tooltip: queue.deadLetterWarning }));
        }
        return items;
    }

    private async topics(profileId: string, provider: IMQProvider): Promise<MQTreeItem[]> {
        const topics = (await provider.listTopics!()).filter(topic => this.matches(topic.name, topic.topicString, topic.description));
        const exchanges = !!provider.listBindings;
        return this.orNone(topics.map(topic => new MQTreeItem(topic.name, MQTreeItemType.TOPIC, {
            profileId,
            name: topic.topicString,
            children: exchanges || (provider.listSubscriptions && topic.subscriptionCount) ? 'collapsed' : undefined,
            description: exchanges ? topic.type : topic.subscriptionCount !== undefined ? `${topic.subscriptionCount} subscriptions` : topic.topicString,
            icon: 'broadcast'
        })), exchanges ? 'exchanges' : 'topics');
    }

    private async topicChildren(profileId: string, provider: IMQProvider, name: string): Promise<MQTreeItem[]> {
        if (provider.listBindings) {
            const bindings = await provider.listBindings(name);
            return bindings.length > 0
                ? bindings.map(binding => new MQTreeItem(`→ ${binding.destination}`, MQTreeItemType.BINDING, {
                    description: bindingDescription(binding), icon: binding.destinationType === 'exchange' ? 'broadcast' : 'inbox'
                }))
                : [new MQTreeItem('No bindings: messages sent here are dropped', MQTreeItemType.INFO, { icon: 'info' })];
        }
        const subscriptions = await provider.listSubscriptions!(name);
        return this.orNone(subscriptions.map(sub => new MQTreeItem(sub.name, MQTreeItemType.SUBSCRIPTION, {
            profileId,
            name: sub.name,
            ref: { kind: 'subscription', topicName: name, name: sub.name },
            queue: { name: sub.name, counts: { active: sub.messageCount ?? 0, deadLetter: sub.deadLetterMessageCount } },
            description: subscriptionDescription(sub),
            icon: 'mail',
            context: contextValue('subscription', ['browse', 'pin']),
            // Without a count there may be some
            children: sub.deadLetterMessageCount === 0 ? undefined : 'collapsed'
        })), 'subscriptions');
    }

    private subscriptionDeadLetters(profileId: string, ref: EntityRef, count: number): MQTreeItem {
        return new MQTreeItem('Dead letters', MQTreeItemType.DEAD_LETTERS, {
            profileId, ref: { ...ref, subQueue: 'deadLetter' }, source: ref, name: ref.name,
            description: Number.isNaN(count) ? '?' : String(count),
            icon: 'warning',
            context: contextValue('deadLetters', ['browse', 'pin'])
        });
    }

    private async channels(profileId: string, provider: IMQProvider): Promise<MQTreeItem[]> {
        const channels = (await provider.listChannels!())
            .filter(channel => this.matches(channel.name, channel.type, channel.connectionName, channel.description));
        return this.orNone(channels.map(channel => {
            const { icon, context } = CHANNELS[channel.status ?? ChannelStatus.UNKNOWN] ?? { icon: 'debug-disconnect', context: 'inactiveChannel' };
            return new MQTreeItem(channel.name, MQTreeItemType.CHANNEL, {
                profileId, name: channel.name, icon, context,
                description: [channel.type, channel.status, channel.connectionName].filter(Boolean).join(' · ')
            });
        }), 'channels');
    }
}
