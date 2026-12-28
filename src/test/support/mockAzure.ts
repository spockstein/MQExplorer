import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { AzureServiceBusProvider } from '../../providers/AzureServiceBusProvider';

export interface MockQueue {
    name: string;
    active: number;
    deadLetter: number;
}

const segment = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');

/** Looks like a token from Microsoft Entra ID. The mock reads the role from it. */
export function fakeToken(role: string, secondsLeft = 3600): string {
    return `${segment({ alg: 'none' })}.${segment({ role, exp: Math.floor(Date.now() / 1000) + secondsLeft })}.x`;
}

function entry({ name, active, deadLetter }: MockQueue): string {
    return `<entry xmlns="http://www.w3.org/2005/Atom"><id>https://mock/${name}?api-version=2021-05</id><title type="text">${name}</title><content type="application/xml">
<QueueDescription xmlns="http://schemas.microsoft.com/netservices/2010/10/servicebus/connect">
<SizeInBytes>0</SizeInBytes><CreatedAt>2026-01-01T00:00:00Z</CreatedAt><UpdatedAt>2026-01-01T00:00:00Z</UpdatedAt><AccessedAt>2026-01-01T00:00:00Z</AccessedAt><MessageCount>${active + deadLetter}</MessageCount>
<CountDetails xmlns:d2p1="http://schemas.microsoft.com/netservices/2011/06/servicebus">
<d2p1:ActiveMessageCount>${active}</d2p1:ActiveMessageCount><d2p1:DeadLetterMessageCount>${deadLetter}</d2p1:DeadLetterMessageCount>
<d2p1:ScheduledMessageCount>0</d2p1:ScheduledMessageCount></CountDetails>
</QueueDescription></content></entry>`;
}

/**
 * Stands in for the management side of a Service Bus namespace: a paged queue list
 * with counts, checked against the role in the token. It has no messages; the
 * emulator covers those. Which roles Azure itself lets through is an assumption here.
 */
export async function startMockAzure(queues: MockQueue[], delayMs = 0) {
    const requests: string[] = [];
    const server = http.createServer((request, response) => {
        const url = new URL(request.url!, 'http://mock');
        requests.push(url.pathname + url.search);
        const answer = (status: number, body: string) => setTimeout(() => {
            response.writeHead(status, { 'content-type': 'application/atom+xml' }).end(body);
        }, delayMs);

        let claims: { role?: string; exp?: number } = {};
        try {
            claims = JSON.parse(Buffer.from(request.headers.authorization!.split('.')[1], 'base64url').toString());
        } catch {
            // No readable token
        }
        if (claims.role !== 'Data Owner' || claims.exp! * 1000 < Date.now()) {
            return answer(401, '<Error><Code>401</Code><Detail>Manage,EntityRead claims required for this operation.</Detail></Error>');
        }
        if (!/^\/\$Resources\/Queues$/i.test(url.pathname)) {
            const queue = queues.find(q => q.name === decodeURIComponent(url.pathname.slice(1)));
            return queue ? answer(200, entry(queue)) : answer(200, '<feed xmlns="http://www.w3.org/2005/Atom"></feed>');
        }
        // Service Bus returns 100 at most
        const skip = Number(url.searchParams.get('$skip') ?? 0);
        const top = Math.min(Number(url.searchParams.get('$top') ?? 100), 100);
        const next = skip + top < queues.length
            ? `<link rel="next" href="https://mock/$Resources/Queues?api-version=2021-05&amp;%24skip=${skip + top}&amp;%24top=${top}"/>` : '';
        answer(200, `<feed xmlns="http://www.w3.org/2005/Atom"><title type="text">Queues</title>
<link rel="self" href="https://mock/$Resources/Queues"/>${next}${queues.slice(skip, skip + top).map(entry).join('')}</feed>`);
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;

    return {
        requests,
        /** Sends the management calls of a connected provider here, after the token was added. */
        attach(provider: AzureServiceBusProvider): void {
            (provider as any).adminClient.pipeline.addPolicy({
                name: 'mockAzure',
                sendRequest: (request: any, next: (request: any) => Promise<any>) => {
                    const url = new URL(request.url);
                    request.url = `http://127.0.0.1:${port}${url.pathname}${url.search}`;
                    request.allowInsecureConnection = true;
                    return next(request);
                }
            }, { afterPhase: 'Sign' });
        },
        close: () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); })
    };
}
