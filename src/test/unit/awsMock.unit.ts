import '../support/vscodeStub';
import { after, before, beforeEach, test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import * as vscode from 'vscode';
import { AWSSQSProvider } from '../../providers/AWSSQSProvider';
import { MFA_CODE, startMockAws } from '../support/mockAws';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mqx-aws-'));
const oldEnv = { ...process.env };
let aws: Awaited<ReturnType<typeof startMockAws>>;
let prompts: string[] = [];
let typedCode: string | undefined;

const hours = (count: number) => new Date(Date.now() + count * 3600000).toISOString();

/** What "aws sso login" leaves behind. */
function saveSsoToken(session: string, token: object): void {
    const folder = path.join(home, '.aws', 'sso', 'cache');
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, `${createHash('sha1').update(session).digest('hex')}.json`), JSON.stringify(token));
}

const ssoProfile = (name: string) => `
[sso-session ${name}]
sso_start_url = https://${name}.awsapps.com/start
sso_region = us-east-1
sso_registration_scopes = sso:account:access
[profile ${name}]
sso_session = ${name}
sso_account_id = 000000000000
sso_role_name = Reader
region = us-east-1
`;
const roleProfile = (name: string, role: string, mfa: boolean) => `
[profile ${name}]
role_arn = arn:aws:iam::000000000000:role/${role}
source_profile = base
region = us-east-1
${mfa ? 'mfa_serial = arn:aws:iam::000000000000:mfa/me' : ''}
`;

before(async () => {
    aws = await startMockAws();
    fs.writeFileSync(path.join(home, 'config'), [
        ...['sso-ok', 'sso-expired', 'sso-revoked', 'sso-never', 'sso-refresh'].map(ssoProfile),
        roleProfile('mfa', 'reader', true), roleProfile('forbidden', 'forbidden', false)
    ].join(''));
    fs.writeFileSync(path.join(home, 'credentials'), '[base]\naws_access_key_id = KEY-BASE\naws_secret_access_key = s\n');
    saveSsoToken('sso-ok', { accessToken: 'good-token', expiresAt: hours(1) });
    saveSsoToken('sso-expired', { accessToken: 'old-token', expiresAt: hours(-1) });
    saveSsoToken('sso-revoked', { accessToken: 'revoked-token', expiresAt: hours(1) });
    saveSsoToken('sso-refresh', { accessToken: 'old-token', expiresAt: hours(-1), refreshToken: 'r', clientId: 'c', clientSecret: 's', registrationExpiresAt: hours(24) });

    // Nothing from the real AWS setup of this computer may be used
    Object.keys(process.env).filter(name => name.startsWith('AWS_')).forEach(name => delete process.env[name]);
    Object.assign(process.env, {
        HOME: home, USERPROFILE: home, AWS_CONFIG_FILE: path.join(home, 'config'), AWS_SHARED_CREDENTIALS_FILE: path.join(home, 'credentials'),
        AWS_EC2_METADATA_DISABLED: 'true', AWS_ENDPOINT_URL: aws.url
    });
    (vscode.window as any).showInputBox = async ({ prompt }: { prompt: string }) => { prompts.push(prompt); return typedCode; };
});
beforeEach(() => { aws.calls.length = 0; prompts = []; typedCode = MFA_CODE; });
after(async () => {
    process.env = oldEnv;
    await aws.close();
    fs.rmSync(home, { recursive: true, force: true });
});

async function connect(params: object) {
    const provider = new AWSSQSProvider();
    try {
        await provider.connect({ region: 'us-east-1', ...params });
        return { provider, names: (await provider.listQueues()).map(q => q.name).sort() };
    } finally {
        await provider.disconnect();
    }
}
const withProfile = (profile: string) => connect({ authMethod: 'profile', profile });
/** Connecting itself has to fail, not only the first listing after it. */
const refused = async (profile: string, reason: RegExp) => {
    const provider = new AWSSQSProvider();
    await assert.rejects(provider.connect({ region: 'us-east-1', authMethod: 'profile', profile }), reason);
    assert.equal(provider.isConnected(), false);
};
const ALL = ['queue-0', 'queue-1', 'queue-2'];

test('mock AWS: an SSO profile signs in with the saved session', async () => {
    assert.deepEqual((await withProfile('sso-ok')).names, ALL);
    assert.ok(aws.calls.includes('ListQueues KEY-SSO'));
});

test('mock AWS: an SSO session that ended is renewed when it can be', async () => {
    assert.deepEqual((await withProfile('sso-refresh')).names, ALL);
    assert.ok(aws.calls.includes('CreateToken'));
});

for (const profile of ['sso-expired', 'sso-revoked', 'sso-never']) {
    test(`mock AWS: ${profile} asks for "aws sso login"`, async () => {
        await assert.rejects(withProfile(profile), { name: 'SsoExpiredError', profile });
    });
}

test('mock AWS: an MFA profile asks for one code', async () => {
    assert.deepEqual((await withProfile('mfa')).names, ALL);
    assert.deepEqual(prompts, ['MFA code for arn:aws:iam::000000000000:mfa/me']);
    assert.ok(aws.calls.includes('ListQueues KEY-MFA'));
});

test('mock AWS: a wrong MFA code does not connect', async () => {
    typedCode = '000000';
    await refused('mfa', /MFA/);
    assert.ok(!aws.calls.some(call => call.startsWith('ListQueues')));
});

test('mock AWS: closing the MFA prompt cancels the sign-in', async () => {
    typedCode = undefined;
    await refused('mfa', /cancelled/);
});

test('mock AWS: a role that may not be used does not connect', async () => {
    await refused('forbidden', /sts:AssumeRole/);
});

test('mock AWS: the default chain reads the environment, and says when it finds nothing', async t => {
    Object.assign(process.env, { AWS_ACCESS_KEY_ID: 'KEY-ENV', AWS_SECRET_ACCESS_KEY: 's' });
    t.after(() => { delete process.env.AWS_ACCESS_KEY_ID; delete process.env.AWS_SECRET_ACCESS_KEY; });
    assert.deepEqual((await connect({ authMethod: 'default' })).names, ALL);
    assert.ok(aws.calls.includes('ListQueues KEY-ENV'));
    delete process.env.AWS_ACCESS_KEY_ID;
    await assert.rejects(connect({ authMethod: 'default' }), /No AWS credentials were found/);
});

test('mock AWS: refused and expired keys are explained', async () => {
    const keys = (accessKeyId: string) => connect({ authMethod: 'keys', credentials: { accessKeyId, secretAccessKey: 's' } });
    await assert.rejects(keys('KEY-EXPIRED'), /session token has expired/);
    await assert.rejects(keys('KEY-UNKNOWN'), /refused the access key/);
});

test('mock AWS: without the right to list, typed names are used, or the permission is named', async () => {
    const credentials = { accessKeyId: 'KEY-NO-LIST', secretAccessKey: 's' };
    assert.deepEqual((await connect({ authMethod: 'keys', credentials, knownQueues: ['orders-7'] })).names, ['orders-7']);
    await assert.rejects(connect({ authMethod: 'keys', credentials }), /sqs:ListQueues/);
});

test('mock AWS: 500 queues list with their counts', async t => {
    const big = await startMockAws(500);
    t.after(() => big.close());
    const provider = new AWSSQSProvider();
    await provider.connect({ region: 'us-east-1', endpoint: big.url, authMethod: 'keys', credentials: { accessKeyId: 'KEY', secretAccessKey: 's' } });
    t.after(() => provider.disconnect());
    const found = await provider.listQueues();
    assert.equal(found.length, 500);
    assert.equal(found.find(q => q.name === 'queue-499')?.counts?.active, 499);
});
