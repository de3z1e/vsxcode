import { StringDecoder } from 'string_decoder';
import { fileURLToPath } from 'url';
import type { TestNodeKind } from './testTree';

/**
 * A test run's results as xcodebuild writes them to its result stream (`-resultStreamPath`, measured with Xcode 27.2 on a
 * simulator and the Mac), and the decisions a run takes from them and from XCTest's console lines. No `vscode` here:
 * the Testing view's controller applies the decisions to its run.
 */

export type StreamEvent =
    /** A test began. The identifier is `Class/method()` or `Suite/Nested/test()`, with no target. */
    | { kind: 'started'; identifier: string }
    /** A test, or one argument of a parameterized test, ended; target and path in `-only-testing`'s form. */
    | { kind: 'finished'; target: string; path: string; status: string; durationMs: number | undefined }
    /** A test failed here; `name` normalized to a path's end, `line` 0-based as the stream gives it. */
    | { kind: 'issue'; name: string; message: string; file?: string; line?: number };

/** The stream's typed JSON as plain values: `{ "_type": …, "_value": … }` becomes its value, `_values` its list. */
function plain(value: unknown): unknown {
    if (value === null || typeof value !== 'object') {
        return value;
    }
    if (Array.isArray(value)) {
        return value.map(plain);
    }
    const record = value as Record<string, unknown>;
    if ('_value' in record && Object.keys(record).every((key) => key === '_type' || key === '_value')) {
        return plain(record._value);
    }
    if ('_values' in record) {
        return plain(record._values);
    }
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(record)) {
        if (key !== '_type') {
            out[key] = plain(inner);
        }
    }
    return out;
}

/**
 * An issue's test as the stream names it, made the end of an item's path: `-[S t(l:)]` and `S.t()` give `S/t()`, and a
 * nested suite's `Inner.t()` gives `Inner/t()`, which `Outer/Inner/t()` ends with. Dots inside parentheses stay.
 */
export function normalizeIssueName(name: string): string {
    const trimmed = name.trim();
    const bracketed = /^-\[(.+) (.+)\]$/.exec(trimmed);
    const joined = bracketed ? `${bracketed[1]}.${bracketed[2]}` : trimmed;
    let out = '';
    let depth = 0;
    for (const character of joined) {
        if (character === '(') { depth += 1; }
        if (character === ')') { depth = Math.max(0, depth - 1); }
        out += character === '.' && depth === 0 ? '/' : character;
    }
    return out;
}

function eventOf(raw: string): StreamEvent | undefined {
    let parsed: Record<string, unknown>;
    try {
        parsed = plain(JSON.parse(raw)) as Record<string, unknown>;
    } catch {
        return undefined;
    }
    const payload = (parsed.structuredPayload ?? {}) as Record<string, any>;
    switch (parsed.name) {
        case 'testStarted': {
            const identifier = payload.testIdentifier?.identifier;
            return typeof identifier === 'string' ? { kind: 'started', identifier } : undefined;
        }
        case 'testFinished': {
            const test = payload.test ?? {};
            const url = typeof test.identifierURL === 'string' ? test.identifierURL : '';
            // test://com.apple.xcode/<project>/<target>/<path>[?args=…], percent-encoded.
            const segments = url.replace(/^test:\/\/[^/]+\//, '').replace(/\?.*$/, '').split('/').map((segment: string) => {
                try { return decodeURIComponent(segment); } catch { return segment; }
            });
            if (segments.length < 3 || typeof test.testStatus !== 'string') {
                return undefined;
            }
            const seconds = Number(test.duration);
            return { kind: 'finished', target: segments[1], path: segments.slice(2).join('/'), status: test.testStatus, durationMs: Number.isFinite(seconds) ? seconds * 1000 : undefined };
        }
        case 'issueEmitted': {
            if (payload.severity !== 'testFailure' || typeof payload.issue?.testCaseName !== 'string') {
                return undefined;
            }
            const issue = payload.issue;
            const location = typeof issue.documentLocationInCreatingWorkspace?.url === 'string' ? issue.documentLocationInCreatingWorkspace.url as string : undefined;
            let file: string | undefined;
            let line: number | undefined;
            if (location?.startsWith('file:')) {
                try { file = fileURLToPath(location.split('#')[0]); } catch { file = undefined; }
                const starting = /StartingLineNumber=(\d+)/.exec(location);
                line = starting ? Number(starting[1]) : undefined;
            }
            return { kind: 'issue', name: normalizeIssueName(issue.testCaseName), message: String(issue.message ?? ''), file, line };
        }
        default:
            return undefined;
    }
}

/**
 * Reads the stream as it grows: bytes cut anywhere go in, the events of every object completed by them come out. The
 * stream is one JSON object after another, mostly log events.
 */
export class ResultStreamReader {
    private readonly decoder = new StringDecoder('utf8');
    private text = '';
    private depth = 0;
    private inString = false;
    private escaped = false;
    private objectStart = -1;

    push(bytes: Buffer | string): StreamEvent[] {
        const scanFrom = this.text.length;
        this.text += typeof bytes === 'string' ? bytes : this.decoder.write(bytes);
        const events: StreamEvent[] = [];
        for (let index = scanFrom; index < this.text.length; index++) {
            const character = this.text[index];
            if (this.inString) {
                if (this.escaped) {
                    this.escaped = false;
                } else if (character === '\\') {
                    this.escaped = true;
                } else if (character === '"') {
                    this.inString = false;
                }
                continue;
            }
            if (character === '"') {
                this.inString = true;
            } else if (character === '{') {
                if (this.depth === 0) {
                    this.objectStart = index;
                }
                this.depth += 1;
            } else if (character === '}' && this.depth > 0) {
                this.depth -= 1;
                if (this.depth === 0 && this.objectStart >= 0) {
                    const event = eventOf(this.text.slice(this.objectStart, index + 1));
                    if (event) {
                        events.push(event);
                    }
                    this.objectStart = -1;
                }
            }
        }
        // Only an object still open is kept.
        if (this.depth > 0 && this.objectStart >= 0) {
            this.text = this.text.slice(this.objectStart);
            this.objectStart = 0;
        } else {
            this.text = '';
        }
        return events;
    }
}

/** A failure's message, at its file's 0-based line when it has one. */
export interface RunMessage {
    text: string;
    file?: string;
    line?: number;
}

export type RunDecision =
    /** An item the tree doesn't hold, under `parent` (the root when undefined). */
    | { kind: 'create'; id: string; label: string; parent: string | undefined; nodeKind: TestNodeKind }
    | { kind: 'started'; id: string }
    | { kind: 'passed'; id: string; durationMs?: number }
    | { kind: 'skipped'; id: string }
    /** Set the item failed, adding these messages to those it has (VS Code appends them). */
    | { kind: 'failed'; id: string; durationMs?: number; messages: RunMessage[] }
    | { kind: 'output'; text: string };

type Source = 'console' | 'stream';
interface ItemState {
    started: boolean;
    settledBy?: Source;
    state?: 'passed' | 'failed' | 'skipped';
    durationMs?: number;
    messaged: boolean;
}

/**
 * One run's decisions, from XCTest's console lines and the result stream alike. Each test is started once and settled
 * once, by whichever source comes first; after the stream settled one, a failure of another of its arguments still makes
 * it failed, and nothing makes it pass again. A test the stream reports that the tree doesn't hold is created with its
 * missing parents. An issue goes to the test that failed last by the stream whose path ends with its name, is dropped
 * for a test the console settled (its failure line is in the output already), and else goes to the output.
 */
export class RunResults {
    private readonly ids: Set<string>;
    private readonly states = new Map<string, ItemState>();
    private readonly failedByStream: string[] = [];

    constructor(ids: Iterable<string>) {
        this.ids = new Set(ids);
    }

    private state(id: string): ItemState {
        let found = this.states.get(id);
        if (!found) {
            found = { started: false, messaged: false };
            this.states.set(id, found);
        }
        return found;
    }

    /** Whether either source has reported the item, started or settled. */
    reported(id: string): boolean {
        const found = this.states.get(id);
        return found !== undefined && (found.started || found.settledBy !== undefined);
    }

    counts(): { passed: number; failed: number; skipped: number } {
        const counts = { passed: 0, failed: 0, skipped: 0 };
        for (const found of this.states.values()) {
            if (found.state) {
                counts[found.state] += 1;
            }
        }
        return counts;
    }

    consoleStarted(id: string): RunDecision[] {
        const found = this.state(id);
        if (found.started || found.settledBy) {
            return [];
        }
        found.started = true;
        return [{ kind: 'started', id }];
    }

    consoleSettled(id: string, status: 'passed' | 'failed' | 'skipped', durationMs: number | undefined, messages: RunMessage[]): RunDecision[] {
        const found = this.state(id);
        if (found.settledBy) {
            return [];
        }
        found.settledBy = 'console';
        found.state = status;
        found.durationMs = durationMs;
        if (status === 'failed') {
            found.messaged = true;
            return [{ kind: 'failed', id, durationMs, messages }];
        }
        return [status === 'passed' ? { kind: 'passed', id, durationMs } : { kind: 'skipped', id }];
    }

    stream(event: StreamEvent): RunDecision[] {
        switch (event.kind) {
            case 'started': {
                const asGiven = `/${event.identifier}`;
                const withoutCall = event.identifier.endsWith('()') ? `/${event.identifier.slice(0, -2)}` : undefined;
                const matches = [...this.ids].filter((id) => id.endsWith(asGiven) || (withoutCall !== undefined && id.endsWith(withoutCall)));
                if (matches.length !== 1) {
                    return [];
                }
                const found = this.state(matches[0]);
                if (found.started || found.settledBy) {
                    return [];
                }
                found.started = true;
                return [{ kind: 'started', id: matches[0] }];
            }
            case 'finished': {
                const id = `${event.target}/${event.path}`;
                const decisions = this.created(id);
                const found = this.state(id);
                if (found.settledBy === 'console') {
                    return decisions;
                }
                if (event.status === 'Failure') {
                    if (found.state !== 'failed') {
                        found.state = 'failed';
                        found.settledBy = 'stream';
                        found.durationMs = event.durationMs;
                        this.failedByStream.push(id);
                        decisions.push({ kind: 'failed', id, durationMs: event.durationMs, messages: [] });
                    }
                    return decisions;
                }
                if (found.settledBy === 'stream') {
                    // Another argument that passed or was skipped: a failure stays, a pass needs nothing more.
                    return decisions;
                }
                found.settledBy = 'stream';
                found.durationMs = event.durationMs;
                if (event.status === 'Skipped') {
                    found.state = 'skipped';
                    decisions.push({ kind: 'skipped', id });
                } else {
                    // Success, and Expected Failure (a known issue): VS Code has no state of its own for the latter.
                    found.state = 'passed';
                    decisions.push({ kind: 'passed', id, durationMs: event.durationMs });
                }
                return decisions;
            }
            case 'issue': {
                const ends = (id: string): boolean => id.endsWith(`/${event.name}`)
                    || (event.name.endsWith('()') && id.endsWith(`/${event.name.slice(0, -2)}`));
                for (let index = this.failedByStream.length - 1; index >= 0; index--) {
                    const id = this.failedByStream[index];
                    if (ends(id)) {
                        const found = this.state(id);
                        found.messaged = true;
                        return [{ kind: 'failed', id, durationMs: found.durationMs, messages: [{ text: event.message, file: event.file, line: event.line }] }];
                    }
                }
                for (const [id, found] of this.states) {
                    if (found.settledBy === 'console' && ends(id)) {
                        return [];
                    }
                }
                return [{ kind: 'output', text: `${event.name}: ${event.message}` }];
            }
        }
    }

    /** At the run's end: a failure the stream settled with no message gets one. */
    end(): RunDecision[] {
        return this.failedByStream.filter((id) => !this.state(id).messaged)
            .map((id): RunDecision => ({ kind: 'failed', id, durationMs: this.state(id).durationMs, messages: [{ text: 'Test failed' }] }));
    }

    /** The items an id needs created, its missing parents first; XCTest's methods are labelled with `()` as the tree labels them. */
    private created(id: string): RunDecision[] {
        if (this.ids.has(id)) {
            return [];
        }
        const segments = id.split('/');
        const decisions: RunDecision[] = [];
        let parent: string | undefined;
        for (let index = 0; index < segments.length; index++) {
            const nodeId = segments.slice(0, index + 1).join('/');
            if (!this.ids.has(nodeId)) {
                const last = index === segments.length - 1;
                const label = last && !segments[index].endsWith(')') ? `${segments[index]}()` : segments[index];
                decisions.push({ kind: 'create', id: nodeId, label, parent, nodeKind: index === 0 ? 'target' : last ? 'test' : 'suite' });
                this.ids.add(nodeId);
            }
            parent = nodeId;
        }
        return decisions;
    }
}
