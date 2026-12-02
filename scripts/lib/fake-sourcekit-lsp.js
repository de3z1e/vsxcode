'use strict';
/**
 * A stand-in for SourceKit-LSP over stdio, for the client-life scenarios of test:language-support
 * (scripts/lib/client-life.js). The folder named in FAKE_LSP_CONTROL steers it:
 *  - `pids`: each start appends its process id;
 *  - `init-delay`: milliseconds to wait before answering `initialize`;
 *  - `exit-at-once`: exit before reading anything.
 * It offers `workspace/tests` (and answers it with no tests) and answers `shutdown`; every other request gets null.
 */
const fs = require('fs');
const path = require('path');

const control = process.env.FAKE_LSP_CONTROL;
const read = (name) => {
    try {
        return fs.readFileSync(path.join(control, name), 'utf8').trim();
    } catch {
        return undefined;
    }
};
fs.appendFileSync(path.join(control, 'pids'), `${process.pid}\n`);
if (read('exit-at-once') !== undefined) {
    process.exit(3);
}
const rpc = require(require.resolve('vscode-jsonrpc/node', { paths: [path.resolve(__dirname, '..', '..')] }));
const connection = rpc.createMessageConnection(new rpc.StreamMessageReader(process.stdin), new rpc.StreamMessageWriter(process.stdout));
connection.onRequest('initialize', async () => {
    const delay = Number(read('init-delay') || 0);
    if (delay > 0) {
        await new Promise((resolve) => setTimeout(resolve, delay));
    }
    return { capabilities: { experimental: { 'workspace/tests': { version: 2 } } } };
});
connection.onNotification('initialized', () => undefined);
connection.onRequest('workspace/tests', () => []);
connection.onRequest('shutdown', () => null);
connection.onNotification('exit', () => process.exit(0));
connection.onRequest(() => null);
connection.onNotification(() => undefined);
connection.listen();
