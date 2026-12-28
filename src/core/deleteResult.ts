/** One message that a bulk delete could not remove. */
export interface DeleteFailure {
    messageId: string;
    reason: string;
}

/**
 * Thrown by deleteMessages when some messages were not removed, so callers
 * never report a partial delete as a success.
 */
export class PartialDeleteError extends Error {
    constructor(
        public readonly deleted: number,
        public readonly failures: DeleteFailure[]
    ) {
        super(PartialDeleteError.describe(deleted, failures));
        this.name = 'PartialDeleteError';
    }

    private static describe(deleted: number, failures: DeleteFailure[]): string {
        const reasons = [...new Set(failures.map(f => f.reason))];
        const shown = reasons.slice(0, 3).join('; ');
        const more = reasons.length > 3 ? `; and ${reasons.length - 3} other reasons` : '';
        return `${deleted} of ${deleted + failures.length} messages deleted. Not deleted: ${shown}${more}`;
    }
}

export const NOT_FOUND = 'message is no longer on the queue';

/** Throws PartialDeleteError if anything failed. */
export function assertAllDeleted(deleted: number, failures: DeleteFailure[]): void {
    if (failures.length > 0) {
        throw new PartialDeleteError(deleted, failures);
    }
}
