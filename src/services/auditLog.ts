import * as fs from 'fs/promises';
import * as path from 'path';

const MAX_BYTES = 5 * 1024 * 1024;
const MAX_FILES = 5;

export interface AuditEntry {
    runId: string;
    phase: 'started' | 'finished';
    profile: string;
    environment?: string;
    queue?: string;
    action: string;
    count?: { ok: number; failed: number; skipped?: number };
    error?: string;
    note?: string;
}

/**
 * Local record of every change, one JSON object per line. Never pass message
 * bodies, headers or secrets to it.
 */
export class AuditLog {
    private queue: Promise<unknown> = Promise.resolve();

    constructor(private readonly folder: string, private readonly maxBytes = MAX_BYTES) {}

    get file(): string {
        return path.join(this.folder, 'audit.jsonl');
    }

    write(entry: AuditEntry): Promise<void> {
        return this.inOrder(async () => {
            await fs.mkdir(this.folder, { recursive: true });
            await this.rotate();
            await fs.appendFile(this.file, JSON.stringify({ time: new Date().toISOString(), ...entry }) + '\n', 'utf8');
        });
    }

    /** Every entry, oldest first, including rotated files. */
    readAll(): Promise<string> {
        return this.inOrder(async () => {
            let all = '';
            for (const file of [...this.rotatedFiles().reverse(), this.file]) {
                all += await fs.readFile(file, 'utf8').catch(ignoreMissing) ?? '';
            }
            return all;
        });
    }

    clear(): Promise<void> {
        return this.inOrder(async () => {
            for (const file of [this.file, ...this.rotatedFiles()]) {
                await fs.rm(file, { force: true });
            }
        });
    }

    private rotatedFiles(): string[] {
        return Array.from({ length: MAX_FILES - 1 }, (_, i) => path.join(this.folder, `audit.${i + 1}.jsonl`));
    }

    private async rotate(): Promise<void> {
        const stat = await fs.stat(this.file).catch(ignoreMissing);
        if (!stat || stat.size < this.maxBytes) {
            return;
        }
        const files = [this.file, ...this.rotatedFiles()];
        await fs.rm(files[files.length - 1], { force: true });
        for (let i = files.length - 2; i >= 0; i--) {
            await fs.rename(files[i], files[i + 1]).catch(ignoreMissing);
        }
    }

    private inOrder<T>(work: () => Promise<T>): Promise<T> {
        const result = this.queue.then(work);
        this.queue = result.catch(() => undefined);
        return result;
    }
}

function ignoreMissing(error: NodeJS.ErrnoException): undefined {
    if (error.code !== 'ENOENT') {
        throw error;
    }
    return undefined;
}
