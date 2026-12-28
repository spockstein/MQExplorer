/**
 * The messages a run still has to find. RabbitMQ gives identical messages the keys
 * hash#1, hash#2 and so on. They are interchangeable, so only the number matters.
 */
export class KeySelection {
    private readonly byBase = new Map<string, string[]>();

    constructor(keys: string[]) {
        for (const key of new Set(keys)) {
            const base = baseOf(key);
            this.byBase.set(base, [...this.byBase.get(base) ?? [], key]);
        }
    }

    /** True if this message was selected, by key or by ID. Each selection matches once. */
    take(key: string, id?: string): boolean {
        return this.remove(baseOf(key)) || (id !== undefined && this.remove(id));
    }

    remaining(): string[] {
        return [...this.byBase.values()].flat();
    }

    private remove(base: string): boolean {
        const keys = this.byBase.get(base);
        if (!keys) {
            return false;
        }
        keys.pop();
        if (keys.length === 0) {
            this.byBase.delete(base);
        }
        return true;
    }
}

function baseOf(key: string): string {
    return /^([0-9a-f]{64})#\d+$/.exec(key)?.[1] ?? key;
}
