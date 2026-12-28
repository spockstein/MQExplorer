import type { EntityCounts, EntityRef } from '../providers/IMQProvider';

export interface Pin {
    profileId: string;
    ref: EntityRef;
    /** The queue only holds dead letters, so its count is compared with the dead-letter threshold. */
    deadLetters?: boolean;
    backlogThreshold?: number;
    deadLetterThreshold?: number;
}

export interface PinState {
    counts?: EntityCounts;
    error?: string;
    connected: boolean;
    /** What is at or over its threshold now. */
    over: AlertKind[];
}

export type AlertKind = 'backlog' | 'deadLetter';

export interface WatcherHost {
    isConnected(profileId: string): boolean;
    /** Must not receive messages. */
    getCounts(pin: Pin): Promise<EntityCounts>;
    thresholds(): { backlog: number; deadLetter: number };
    intervalMs(): number;
    onAlert(pin: Pin, kind: AlertKind, count: number, threshold: number): void;
    onChange(): void;
}

const MAX_BACKOFF_MS = 5 * 60000;
const PARALLEL = 10;

export const pinKey = ({ profileId, ref }: Pin): string =>
    [profileId, ref.kind, ref.topicName ?? '', ref.name, ref.subQueue ?? ''].join('\u0000');

interface Entry {
    pin: Pin;
    state: PinState;
    running: boolean;
    failures: number;
    nextAt: number;
}

/**
 * Reads the counts of pinned queues on a timer. A queue is asked at most once per
 * interval, and not again while an answer is still open. After an error the wait
 * doubles for that queue only, up to five minutes.
 */
export class Watcher {
    private readonly entries = new Map<string, Entry>();
    private readonly timers = new Map<string, NodeJS.Timeout>();

    constructor(private readonly host: WatcherHost, private readonly now: () => number = Date.now) {}

    /** Counts and alerts of pins that stay are kept. */
    setPins(pins: Pin[]): void {
        const keys = new Set(pins.map(pinKey));
        [...this.entries.keys()].filter(key => !keys.has(key)).forEach(key => this.entries.delete(key));
        for (const pin of pins) {
            const entry = this.entries.get(pinKey(pin));
            if (entry) {
                entry.pin = pin;
                if (entry.state.counts) {
                    this.compare(entry, entry.state.counts);
                }
            } else {
                this.entries.set(pinKey(pin), {
                    pin, state: { connected: false, over: [] }, running: false, failures: 0, nextAt: 0
                });
            }
        }
        this.schedule();
        this.host.onChange();
    }

    pins(): Array<{ pin: Pin; state: PinState }> {
        return [...this.entries.values()].map(({ pin, state }) => ({ pin, state }));
    }

    /** Call when a profile connects or disconnects, or the interval changes. */
    schedule(): void {
        this.timers.forEach(timer => clearInterval(timer));
        this.timers.clear();
        for (const profileId of new Set([...this.entries.values()].map(e => e.pin.profileId))) {
            const connected = this.host.isConnected(profileId);
            for (const entry of this.of(profileId)) {
                if (!connected || !entry.state.connected) {
                    // A new connection starts fresh. What was over its threshold still counts as alerted
                    entry.failures = 0;
                    entry.state = { ...entry.state, connected, error: undefined, counts: connected ? entry.state.counts : undefined };
                }
            }
            if (connected) {
                this.timers.set(profileId, setInterval(() => void this.poll(profileId), this.host.intervalMs()));
                void this.poll(profileId);
            }
        }
        this.host.onChange();
    }

    dispose(): void {
        this.timers.forEach(timer => clearInterval(timer));
        this.timers.clear();
        this.entries.clear();
    }

    private of(profileId: string): Entry[] {
        return [...this.entries.values()].filter(entry => entry.pin.profileId === profileId);
    }

    private async poll(profileId: string): Promise<void> {
        // A timer can fire slightly early, which must not skip a whole interval
        const due = this.of(profileId).filter(e => !e.running && e.nextAt <= this.now() + 50);
        due.forEach(entry => { entry.running = true; entry.nextAt = this.now() + this.host.intervalMs(); });
        let next = 0;
        await Promise.all(Array.from({ length: Math.min(PARALLEL, due.length) }, async () => {
            while (next < due.length) {
                await this.read(due[next++]);
            }
        }));
        if (due.length > 0) {
            this.host.onChange();
        }
    }

    private async read(entry: Entry): Promise<void> {
        try {
            const counts = await this.host.getCounts(entry.pin);
            entry.failures = 0;
            entry.state = { ...entry.state, counts, error: undefined };
            this.compare(entry, counts);
        } catch (error) {
            entry.failures++;
            entry.nextAt = this.now() + Math.min(MAX_BACKOFF_MS, this.host.intervalMs() * 2 ** entry.failures);
            entry.state = { ...entry.state, error: (error as Error).message };
        } finally {
            entry.running = false;
        }
    }

    /** Alerts once when a count reaches its threshold, and again only after it was below. */
    private compare(entry: Entry, counts: EntityCounts): void {
        const { pin, state } = entry;
        const defaults = this.host.thresholds();
        const limits = {
            backlog: pin.backlogThreshold ?? defaults.backlog,
            deadLetter: pin.deadLetterThreshold ?? defaults.deadLetter
        };
        const values: Partial<Record<AlertKind, number>> = isDeadLetterPin(pin)
            ? { deadLetter: pin.ref.subQueue ? counts.deadLetter : counts.active }
            : { backlog: counts.active, deadLetter: counts.deadLetter };
        const over = (Object.keys(values) as AlertKind[]).filter(kind => (values[kind] ?? 0) >= limits[kind]);
        const fresh = over.filter(kind => !state.over.includes(kind));
        entry.state = { ...state, over };
        // The pin may have been removed while its count was read
        if (this.entries.get(pinKey(pin)) === entry) {
            fresh.forEach(kind => this.host.onAlert(pin, kind, values[kind]!, limits[kind]));
        }
    }
}

export function isDeadLetterPin(pin: Pin): boolean {
    return !!pin.deadLetters || !!pin.ref.subQueue;
}
