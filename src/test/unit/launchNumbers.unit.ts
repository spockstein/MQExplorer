import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';

test('mock launch day: numbers are added to the file, and a failed read adds nothing', async t => {
    let installs = 100;
    let githubStatus = 200;
    const server = http.createServer((request, response) => {
        const marketplace = request.method === 'POST';
        response.writeHead(marketplace ? 200 : githubStatus, { 'content-type': 'application/json' }).end(JSON.stringify(marketplace
            ? { results: [{ extensions: [{ statistics: [{ statisticName: 'install', value: installs }, { statisticName: 'ratingcount', value: 2 }] }] }] }
            : { stargazers_count: 7, forks_count: 1, open_issues_count: 3 }));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'mqx-launch-'));
    t.after(() => { server.closeAllConnections(); server.close(); fs.rmSync(folder, { recursive: true, force: true }); });

    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const file = path.join(folder, 'numbers.csv');
    const run = () => promisify(execFile)(process.execPath, [path.join(__dirname, '../../../scripts/launch-numbers.mjs')],
        { env: { ...process.env, MARKETPLACE_URL: url, GITHUB_API_URL: url, LAUNCH_NUMBERS_FILE: file } });
    await run();
    installs = 150;
    await run();
    githubStatus = 500;
    await assert.rejects(run(), /answered 500/);

    const [header, ...rows] = fs.readFileSync(file, 'utf8').trim().split('\n');
    assert.equal(header, 'time,installs,reviews,rating,stars,forks,openIssues');
    assert.deepEqual(rows.map(row => row.split(',').slice(1)), [['100', '2', '0', '7', '1', '3'], ['150', '2', '0', '7', '1', '3']]);
});
