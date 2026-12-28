import * as crypto from 'crypto';
import type { ConnectionProfile } from '../models/connectionProfile';
import type { BulkHooks, BulkReport, BulkRequest, EntityRef, IMQProvider } from '../providers/IMQProvider';
import { entityLabel, runBulk } from '../core/bulkRunner';
import { PartialDeleteError } from '../core/deleteResult';
import { classify, decide, isReadOnly, UnlockState } from '../core/safetyPolicy';
import type { AuditEntry, AuditLog } from './auditLog';

/** The user closed a prompt. Callers show nothing, because nothing went wrong. */
export class OperationCancelledError extends Error {
    constructor() {
        super('Cancelled');
        this.name = 'OperationCancelledError';
    }
}

export class BlockedError extends Error {
    constructor(reason: string) {
        super(reason);
        this.name = 'BlockedError';
    }
}

/** Kept separate from VS Code so the guard can be tested without it. */
export interface GuardPrompts {
    confirm(message: string, action: string): Promise<boolean>;
    typeText(title: string, prompt: string, expected: string): Promise<boolean>;
    warn(message: string): void;
}

/**
 * The one place that decides whether a call may reach a broker. The connection
 * manager only hands out providers wrapped by it.
 */
export class SafetyGuard {
    private readonly unlocks: UnlockState;

    constructor(
        private readonly prompts: GuardPrompts,
        private readonly audit: Pick<AuditLog, 'write'>,
        private readonly unlockMinutes: () => number,
        now?: () => number
    ) {
        this.unlocks = new UnlockState(now);
    }

    unlockedUntil(profileId: string): number | undefined {
        return this.unlocks.until(profileId);
    }

    isLocked(profile: ConnectionProfile): boolean {
        return isReadOnly(profile) && this.unlocks.until(profile.id) === undefined;
    }

    async unlock(profile: ConnectionProfile): Promise<boolean> {
        const minutes = this.unlockMinutes();
        const ok = await this.prompts.typeText(
            `Unlock ${profile.name} for changes`,
            `Type the profile name "${profile.name}" to allow changes for ${minutes} minutes`,
            profile.name
        );
        if (ok) {
            this.unlocks.unlock(profile.id, minutes);
        }
        return ok;
    }

    lock(profileId: string): void {
        this.unlocks.lock(profileId);
    }

    /**
     * @param getProfile Read on every call, so a changed environment applies at once
     */
    wrap<T extends IMQProvider>(provider: T, getProfile: () => ConnectionProfile): T {
        return new Proxy(provider, {
            get: (target, name) => {
                if (name === 'runBulk') {
                    return target.openSettlement && ((request: BulkRequest, hooks?: BulkHooks) =>
                        this.bulk(getProfile(), target, request, hooks));
                }
                if ((name === 'openSettlement' || name === 'openSender') && target[name]) {
                    return () => { throw new BlockedError('Use runBulk, which is checked and recorded'); };
                }
                const member = Reflect.get(target, name, target);
                if (typeof member !== 'function' || typeof name !== 'string') {
                    return member;
                }
                if (classify(name) === 'read') {
                    return member.bind(target);
                }
                // Bound to the target, so a provider's calls to itself are checked once
                return (...args: unknown[]) => this.run(getProfile(), name, args, () => member.apply(target, args));
            },
            set: () => {
                throw new Error('A guarded provider cannot be changed');
            }
        });
    }

    private bulk(profile: ConnectionProfile, provider: IMQProvider, request: BulkRequest, hooks?: BulkHooks): Promise<BulkReport> {
        // Checked once at the start, so a run may finish after the unlock ends
        return this.run(profile, request.action === 'resend' ? 'bulkResend' : 'bulkDelete', [request.from, request.keys],
            () => runBulk(provider, request, hooks), request.note);
    }

    private async run<R>(profile: ConnectionProfile, method: string, args: unknown[], call: () => Promise<R>, note?: string): Promise<R> {
        const decision = decide(profile, this.unlocks.until(profile.id) !== undefined, method, args);
        if (decision.action === 'block') {
            throw new BlockedError(decision.reason);
        }

        const ref = args[0] && typeof args[0] === 'object' ? args[0] as EntityRef : undefined;
        const queue = ref ? entityLabel(ref) : typeof args[0] === 'string' ? args[0] : undefined;
        const requested = Array.isArray(args[1]) && method !== 'putMessage' ? args[1].length : 1;
        if (decision.action === 'confirm' && !await this.prompts.confirm(
            `Delete 1 message from "${queue}" on ${profile.name}? This cannot be undone.`, 'Delete')) {
            throw new OperationCancelledError();
        }
        if (decision.action === 'typeName') {
            const what = Array.isArray(args[1]) ? `Delete ${requested} messages` : 'Clear all messages';
            const name = ref?.name ?? queue ?? '';
            if (!await this.prompts.typeText(
                `${what} from ${queue} on ${profile.name}`,
                `This cannot be undone. Type the queue name "${name}" to continue`,
                name)) {
                throw new OperationCancelledError();
            }
            // The unlock can run out while the prompt is open
            const again = decide(profile, this.unlocks.until(profile.id) !== undefined, method, args);
            if (again.action === 'block') {
                throw new BlockedError(again.reason);
            }
        }

        const operation = classify(method, args);
        if (operation === 'browse') {
            return call();
        }

        const entry = {
            runId: crypto.randomUUID(),
            profile: profile.name,
            environment: profile.environment,
            queue,
            action: method,
            note
        };
        await this.record({ ...entry, phase: 'started' }, profile, operation !== 'write');

        try {
            const result = await call();
            const count = isReport(result)
                ? { ok: result.ok, failed: result.failed.length, skipped: result.skipped.length }
                : method === 'clearQueue' || method === 'startRedrive' ? undefined : { ok: requested, failed: 0 };
            await this.record({ ...entry, phase: 'finished', count }, profile, false);
            return result;
        } catch (error) {
            const count = error instanceof PartialDeleteError
                ? { ok: error.deleted, failed: error.failures.length }
                : { ok: 0, failed: requested };
            // Only the kind of error: broker messages can quote message content
            await this.record({ ...entry, phase: 'finished', count, error: errorCode(error) }, profile, false);
            throw error;
        }
    }

    private async record(entry: AuditEntry, profile: ConnectionProfile, destructive: boolean): Promise<void> {
        try {
            await this.audit.write(entry);
        } catch (error) {
            const reason = (error as Error).message;
            if (destructive && profile.environment === 'prod') {
                throw new BlockedError(`Blocked, because the audit log could not be written: ${reason}`);
            }
            this.prompts.warn(`The audit log could not be written: ${reason}`);
        }
    }
}

function isReport(result: unknown): result is BulkReport {
    return !!result && typeof result === 'object' && 'ok' in result && 'skipped' in result;
}

function errorCode(error: unknown): string {
    const e = error as { code?: unknown; mqrc?: unknown; name?: string };
    return String(e?.mqrc ?? e?.code ?? e?.name ?? 'Error');
}
