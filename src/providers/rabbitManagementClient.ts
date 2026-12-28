import * as http from 'http';
import * as https from 'https';
import type { RabbitMQConnectionProfile } from '../models/connectionProfile';
import { defaultManagementUrl } from '../core/profileMigration';

type Params = RabbitMQConnectionProfile['connectionParams'];
const TIMEOUT_MS = 30000;

/**
 * Calls the RabbitMQ management API. Uses Node's https module because fetch
 * cannot take a custom CA certificate.
 */
export class RabbitManagementClient {
    private readonly base: string;
    private readonly vhost: string;
    private readonly authorization: string;

    constructor(private readonly params: Params) {
        const url = params.managementUrl ||
            (params.managementPort ? `http://${params.host}:${params.managementPort}` : defaultManagementUrl(params.host));
        if (!URL.canParse(url) || !/^https?:$/.test(new URL(url).protocol)) {
            throw new Error(`The management API URL is not valid: ${url}`);
        }
        this.base = url.replace(/\/+$/, '');
        // The broker's default vhost is "/"
        this.vhost = encodeURIComponent(params.vhost || '/');

        // Its own login if one is set, otherwise the broker login
        const user = params.managementUsername || params.username || 'guest';
        // RabbitMQ's built-in local account has a known password
        const password = (params.managementUsername ? params.managementPassword : params.password) ??
            (user === 'guest' ? 'guest' : '');
        this.authorization = 'Basic ' + Buffer.from(`${user}:${password}`).toString('base64');
    }

    queues(): Promise<any[]> {
        return this.get(`/api/queues/${this.vhost}`);
    }

    queue(name: string): Promise<any> {
        return this.get(`/api/queues/${this.vhost}/${encodeURIComponent(name)}`);
    }

    exchanges(): Promise<any[]> {
        return this.get(`/api/exchanges/${this.vhost}`);
    }

    exchange(name: string): Promise<any> {
        return this.get(`/api/exchanges/${this.vhost}/${encodeURIComponent(name)}`);
    }

    /** Every binding in the vhost. */
    bindings(): Promise<any[]> {
        return this.get(`/api/bindings/${this.vhost}`);
    }

    private get<T>(path: string): Promise<T> {
        const secure = this.base.startsWith('https:');
        const tls = this.params.managementTls;
        const options: https.RequestOptions = {
            headers: { Authorization: this.authorization, Accept: 'application/json' },
            timeout: TIMEOUT_MS,
            ...(secure ? { ca: tls?.ca || undefined, rejectUnauthorized: tls?.rejectUnauthorized !== false } : {})
        };

        return new Promise<T>((resolve, reject) => {
            const request = (secure ? https : http).get(this.base + path, options, response => {
                const chunks: Buffer[] = [];
                response.on('data', chunk => chunks.push(chunk));
                response.on('error', reject);
                response.on('end', () => {
                    const status = response.statusCode ?? 0;
                    if (status !== 200) {
                        reject(new Error(this.describe(status)));
                        return;
                    }
                    try {
                        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
                    } catch {
                        reject(new Error(`${this.base} did not answer like a RabbitMQ management API. Check the URL.`));
                    }
                });
            });
            request.on('timeout', () => request.destroy(new Error('no answer in 30 seconds')));
            request.on('error', error => {
                reject(new Error(`Could not reach the RabbitMQ management API at ${this.base}: ${error.message || (error as any).code}`));
            });
        });
    }

    private describe(status: number): string {
        switch (status) {
            case 401: return 'The RabbitMQ management API refused the login. The user needs the "management" tag.';
            case 403: return 'This user has no access to that virtual host in the RabbitMQ management API.';
            case 404: return 'Not found in the RabbitMQ management API.';
            default: return `The RabbitMQ management API answered with status ${status}.`;
        }
    }
}
