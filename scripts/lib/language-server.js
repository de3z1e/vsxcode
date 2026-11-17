'use strict';
/**
 * SourceKit-LSP driven over stdio the way an editor drives it, for the checks that hold VSXcode's build server and its
 * arguments against the real server (scripts/build-server-check.js, scripts/xcode-arguments-check.js).
 */

const { spawn } = require('child_process');

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

async function until(condition, timeoutMs, stepMs = 50) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        if (await condition()) { return true; }
        if (Date.now() >= deadline) { return false; }
        await sleep(stepMs);
    }
}

/** SourceKit-LSP as an editor runs it: over stdio, answering what it asks and recording when it asks. */
class LanguageServer {
    constructor(command, options) {
        this.nextId = 1;
        this.pending = new Map();
        /** Every request the server sent, with the time it arrived. */
        this.requests = [];
        this.exit = new Promise((resolve) => { this.resolveExit = resolve; });
        this.child = spawn(command, [], { ...options, stdio: ['pipe', 'pipe', 'pipe'] });
        this.child.on('exit', (code, signal) => this.resolveExit({ code, signal }));
        this.child.stderr.on('data', () => undefined);
        let buffered = Buffer.alloc(0);
        this.child.stdout.on('data', (chunk) => {
            buffered = Buffer.concat([buffered, chunk]);
            for (;;) {
                const headerEnd = buffered.indexOf('\r\n\r\n');
                if (headerEnd === -1) { return; }
                const length = Number(/Content-Length: (\d+)/i.exec(buffered.subarray(0, headerEnd).toString('ascii'))?.[1] ?? 0);
                if (buffered.length < headerEnd + 4 + length) { return; }
                const body = buffered.subarray(headerEnd + 4, headerEnd + 4 + length).toString('utf8');
                buffered = buffered.subarray(headerEnd + 4 + length);
                this.handle(JSON.parse(body));
            }
        });
    }

    send(message) {
        const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...message }), 'utf8');
        this.child.stdin.write(`Content-Length: ${body.length}\r\n\r\n`);
        this.child.stdin.write(body);
    }

    notify(method, params) {
        this.send({ method, params });
    }

    request(method, params, timeoutMs = 60000) {
        const id = this.nextId;
        this.nextId += 1;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(new Error(`${method} was not answered in ${timeoutMs} ms`));
            }, timeoutMs);
            this.pending.set(id, { resolve, reject, timer });
            this.send({ id, method, params });
        });
    }

    handle(message) {
        if (message.method === undefined) {
            const entry = this.pending.get(message.id);
            if (!entry) { return; }
            this.pending.delete(message.id);
            clearTimeout(entry.timer);
            if (message.error) { entry.reject(new Error(`${message.error.code}: ${message.error.message}`)); } else { entry.resolve(message.result); }
        } else if (message.id !== undefined) {
            this.requests.push({ method: message.method, at: Date.now() });
            const result = message.method === 'workspace/configuration' ? (message.params.items || []).map(() => null) : null;
            this.send({ id: message.id, result });
        }
    }

    /** The times the server asked the editor to pull diagnostics again, from `since` on. */
    refreshesSince(since) {
        return this.requests.filter((request) => request.method === 'workspace/diagnostic/refresh' && request.at >= since);
    }

    async diagnostics(uri) {
        const reply = await this.request('textDocument/diagnostic', { textDocument: { uri } }, 120000);
        return (reply && reply.items) || [];
    }

    /** Pull, as an editor does, until the diagnostics are on exactly these lines; the last answer either way. */
    async diagnosticsOnLines(uri, lines, timeoutMs) {
        let last = [];
        const matched = await until(async () => {
            last = await this.diagnostics(uri);
            const found = last.map((diagnostic) => diagnostic.range.start.line).sort((a, b) => a - b);
            return found.length === lines.length && found.every((line, index) => line === lines[index]);
        }, timeoutMs, 250);
        return { matched, summary: last.map((diagnostic) => `line ${diagnostic.range.start.line + 1}: ${diagnostic.message.split('\n')[0]}`).join(' | ') || 'no diagnostics' };
    }

    async stop() {
        try {
            await this.request('shutdown', null, 15000);
            this.notify('exit', null);
        } catch {
            // Killed below.
        }
        const exited = await Promise.race([this.exit, sleep(10000).then(() => undefined)]);
        if (!exited) { this.child.kill('SIGKILL'); }
        return exited;
    }
}

module.exports = { LanguageServer, until, sleep };
