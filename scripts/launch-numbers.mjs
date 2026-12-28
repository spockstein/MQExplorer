// Records installs, reviews and GitHub stars, one line per run, in docs/launch-numbers.csv.
// Run: npm run launch-numbers. It only reads public pages and needs no account.
import * as fs from 'node:fs';
import * as path from 'node:path';

const root = path.join(import.meta.dirname, '..');
const { publisher, name, repository } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const repo = /github\.com\/([^/]+\/[^/.]+)/.exec(repository.url)[1];
// Tests point these at a local server and another file
const marketplace = process.env.MARKETPLACE_URL ?? 'https://marketplace.visualstudio.com';
const github = process.env.GITHUB_API_URL ?? 'https://api.github.com';
const file = process.env.LAUNCH_NUMBERS_FILE ?? path.join(root, 'docs', 'launch-numbers.csv');

async function read(url, options) {
    const response = await fetch(url, options);
    if (!response.ok) {
        throw new Error(`${new URL(url).host} answered ${response.status}. Nothing was recorded.`);
    }
    return response.json();
}

const [found, project] = await Promise.all([
    read(`${marketplace}/_apis/public/gallery/extensionquery`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json;api-version=3.0-preview.1' },
        // Filter 7 is the full name; flag 256 adds the statistics
        body: JSON.stringify({ filters: [{ criteria: [{ filterType: 7, value: `${publisher}.${name}` }] }], flags: 256 })
    }),
    read(`${github}/repos/${repo}`, { headers: { 'user-agent': 'launch-numbers' } })
]);
const extension = found.results[0].extensions[0];
if (!extension) {
    throw new Error(`${publisher}.${name} is not on the Marketplace. Nothing was recorded.`);
}
const statistic = wanted => extension.statistics?.find(s => s.statisticName === wanted)?.value ?? 0;
const row = {
    time: new Date().toISOString(),
    installs: statistic('install'),
    reviews: statistic('ratingcount'),
    rating: statistic('averagerating'),
    stars: project.stargazers_count,
    forks: project.forks_count,
    openIssues: project.open_issues_count
};
if (!fs.existsSync(file)) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${Object.keys(row).join(',')}\n`);
}
fs.appendFileSync(file, `${Object.values(row).join(',')}\n`);
console.table([row]);
