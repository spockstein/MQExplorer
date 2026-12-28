// Lets provider code run in plain Node. Import this before any provider.
import Module = require('module');

const channel = { appendLine() { /* quiet */ }, append() { /* quiet */ }, show() { /* quiet */ }, dispose() { /* quiet */ } };
const stub = {
    window: { createOutputChannel: () => channel },
    // Tests that sign in put their own getSession here
    authentication: {},
    workspace: { getConfiguration: () => ({ get: (_name: string, fallback: unknown) => fallback }) }
};

const load = (Module as any)._load;
(Module as any)._load = function (request: string, ...rest: any[]) {
    return request === 'vscode' ? stub : load.call(this, request, ...rest);
};

if (!process.env.TEST_VERBOSE) {
    console.log = () => undefined;
    console.error = () => undefined;
}
