import * as http from 'node:http';
import type { AddressInfo } from 'node:net';

export const MFA_CODE = '123456';

/**
 * Stands in for the AWS services a sign-in needs: the IAM Identity Center portal and
 * its token service, STS, and as much of SQS as listing uses. Each way to sign in gives
 * its own access key, so a test can tell which one was used.
 */
export async function startMockAws(queueCount = 3) {
    const calls: string[] = [];
    const portalTokens = new Set(['good-token', 'refreshed-token']);
    const expiration = () => new Date(Date.now() + 3600000);

    const server = http.createServer(async (request, response) => {
        let body = '';
        for await (const chunk of request) {
            body += chunk;
        }
        const url = new URL(request.url!, 'http://mock');
        const send = (status: number, value: object | string, error?: string) => {
            response.writeHead(status, {
                'content-type': typeof value === 'string' ? 'text/xml' : 'application/json',
                ...(error ? { 'x-amzn-errortype': error } : {})
            }).end(typeof value === 'string' ? value : JSON.stringify(value));
        };

        if (url.pathname === '/federation/credentials') {
            calls.push('GetRoleCredentials');
            return portalTokens.has(String(request.headers['x-amz-sso_bearer_token']))
                ? send(200, { roleCredentials: { accessKeyId: 'KEY-SSO', secretAccessKey: 's', sessionToken: 't', expiration: expiration().getTime() } })
                : send(401, { message: 'Session token not found or invalid' }, 'UnauthorizedException');
        }
        if (url.pathname === '/token') {
            calls.push('CreateToken');
            return send(200, { accessToken: 'refreshed-token', expiresIn: 3600, tokenType: 'Bearer' });
        }

        const target = String(request.headers['x-amz-target'] ?? '').split('.')[1];
        if (!target) {
            const form = new URLSearchParams(body);
            calls.push(form.get('Action')!);
            const denied = form.get('RoleArn')!.endsWith('/forbidden')
                ? 'User is not authorized to perform: sts:AssumeRole'
                : form.has('SerialNumber') && form.get('TokenCode') !== MFA_CODE
                    ? 'MultiFactorAuthentication failed with invalid MFA one time pass code.' : undefined;
            return denied
                ? send(403, `<ErrorResponse><Error><Type>Sender</Type><Code>AccessDenied</Code><Message>${denied}</Message></Error></ErrorResponse>`)
                : send(200, `<AssumeRoleResponse><AssumeRoleResult><Credentials><AccessKeyId>KEY-MFA</AccessKeyId>
<SecretAccessKey>s</SecretAccessKey><SessionToken>t</SessionToken><Expiration>${expiration().toISOString()}</Expiration>
</Credentials></AssumeRoleResult></AssumeRoleResponse>`);
        }

        const key = /Credential=([^/]+)/.exec(request.headers.authorization ?? '')?.[1];
        calls.push(`${target} ${key}`);
        const input = JSON.parse(body || '{}');
        const urlOf = (name: string) => `http://${request.headers.host}/000000000000/${name}`;
        if (key === 'KEY-EXPIRED') {
            return send(403, { __type: 'com.amazon.coral.service#ExpiredTokenException', message: 'The security token included in the request is expired' });
        }
        if (key === 'KEY-UNKNOWN') {
            return send(403, { __type: 'com.amazon.coral.service#UnrecognizedClientException', message: 'The security token included in the request is invalid.' });
        }
        if (target === 'ListQueues') {
            if (key === 'KEY-NO-LIST') {
                return send(403, { __type: 'com.amazon.coral.service#AccessDeniedException', message: 'not authorized to perform: sqs:listqueues' });
            }
            const start = Number(input.NextToken ?? 0);
            const end = Math.min(start + (input.MaxResults ?? 1000), queueCount);
            return send(200, {
                QueueUrls: Array.from({ length: end - start }, (_, i) => urlOf(`queue-${start + i}`)),
                NextToken: end < queueCount ? String(end) : undefined
            });
        }
        if (target === 'GetQueueUrl') {
            return send(200, { QueueUrl: urlOf(input.QueueName) });
        }
        const index = Number(/(\d+)$/.exec(input.QueueUrl ?? '')?.[1] ?? 0);
        send(200, { Attributes: { ApproximateNumberOfMessages: String(index), ApproximateNumberOfMessagesNotVisible: '0', ApproximateNumberOfMessagesDelayed: '0' } });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));

    return {
        calls,
        url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        close: () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); })
    };
}
