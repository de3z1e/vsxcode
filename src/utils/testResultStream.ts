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
    /**
     * A test, or one argument of a parameterized test, ended; target and path in `-only-testing`'s form. `args` names the
     * argument (a hash, `?args=`), `iteration` the run of the test when the run repeats tests (`?i=`, else 1), and
     * `repeating` says whether the URL carried `?i=`: only a run that repeats tests does (measured).
     */
    | { kind: 'finished'; target: string; path: string; status: string; durationMs: number | undefined; args: string | undefined; iteration: number; repeating: boolean }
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
 * nested suite's `Inner.t()` gives `Inner/t()`, which `Outer/Inner/t()` ends with. Dots inside parentheses stay, and so
 * does everything inside a raw identifier's backticks: `-[S \`a b\`(v:)]` splits at the first space outside them, and
 * `S.\`version 1.2\`()` keeps its dot.
 */
export function normalizeIssueName(name: string): string {
    const trimmed = name.trim();
    let joined = trimmed;
    const bracketed = /^-\[(.+)\]$/.exec(trimmed);
    if (bracketed) {
        const inner = bracketed[1];
        let ticked = false;
        let split = -1;
        for (let index = 0; index < inner.length && split < 0; index++) {
            if (inner[index] === '`') {
                ticked = !ticked;
            } else if (inner[index] === ' ' && !ticked) {
                split = index;
            }
        }
        joined = split > 0 ? `${inner.slice(0, split)}.${inner.slice(split + 1)}` : inner;
    }
    let out = '';
    let depth = 0;
    let ticked = false;
    for (const character of joined) {
        if (character === '`') {
            ticked = !ticked;
        } else if (!ticked && character === '(') {
            depth += 1;
        } else if (!ticked && character === ')') {
            depth = Math.max(0, depth - 1);
        }
        out += character === '.' && depth === 0 && !ticked ? '/' : character;
    }
    return out;
}

/** One XCTest console line VSXcode reads: a test's start (with its iteration in a run that repeats tests), end, or assertion. */
export type ConsoleLine =
    | { kind: 'started'; className: string; method: string; iteration: number | undefined }
    | { kind: 'passed' | 'failed' | 'skipped'; className: string; method: string; durationMs: number }
    /** `<file>:<line>: error: -[Module.Class method] : message`; `line` is 0-based, and none for xcodebuild's line 0. */
    | { kind: 'assertion'; className: string; method: string; file: string; line: number | undefined; message: string };

/** The XCTest console line `line` is, if it is one VSXcode reads; `className` keeps its module (`Module.Class`). */
export function consoleLineOf(line: string): ConsoleLine | undefined {
    const started = /Test Case '-\[([\w.]+)\s+(\w+)\]' started(?: \(Iteration (\d+) of \d+\))?\./.exec(line);
    if (started) {
        return { kind: 'started', className: started[1], method: started[2], iteration: started[3] === undefined ? undefined : Number(started[3]) };
    }
    const ended = /Test Case '-\[([\w.]+)\s+(\w+)\]' (passed|failed|skipped) \((\d+\.\d+) seconds\)/.exec(line);
    if (ended) {
        return { kind: ended[3] as 'passed' | 'failed' | 'skipped', className: ended[1], method: ended[2], durationMs: parseFloat(ended[4]) * 1000 };
    }
    const assertion = /^(.+):(\d+): error: -\[([\w.]+)\s+(\w+)\]\s*:\s*(.+)$/.exec(line);
    if (assertion) {
        // The console's lines are 1-based; a message's line is 0-based, as VS Code counts. Line 0 names no line.
        const number = parseInt(assertion[2], 10);
        return { kind: 'assertion', className: assertion[3], method: assertion[4], file: assertion[1], line: number > 0 ? number - 1 : undefined, message: assertion[5].trim() };
    }
    return undefined;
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
            // test://com.apple.xcode/<project>/<target>/<path>[?args=<hash>][&i=<iteration>], percent-encoded.
            const segments = url.replace(/^test:\/\/[^/]+\//, '').replace(/\?.*$/, '').split('/').map((segment: string) => {
                try { return decodeURIComponent(segment); } catch { return segment; }
            });
            if (segments.length < 3 || typeof test.testStatus !== 'string') {
                return undefined;
            }
            const query = new URLSearchParams((/\?(.*)$/.exec(url) || [])[1] ?? '');
            const seconds = Number(test.duration);
            return {
                kind: 'finished', target: segments[1], path: segments.slice(2).join('/'), status: test.testStatus,
                durationMs: Number.isFinite(seconds) ? seconds * 1000 : undefined,
                args: query.get('args') ?? undefined, iteration: Number(query.get('i')) || 1, repeating: query.has('i')
            };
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

/** A failure's message in `RunResults.summary()`, at its file's 1-based line when it has one. */
export interface RunSummaryMessage {
    text: string;
    file?: string;
    line?: number;
}

export interface RunSummaryFailure {
    id: string;
    durationMs?: number;
    messages: RunSummaryMessage[];
}

export interface RunSummaryTest {
    id: string;
    status: 'passed' | 'failed' | 'skipped';
    durationMs?: number;
}

export interface RunResultsSummary {
    passed: number;
    failed: number;
    skipped: number;
    failures: RunSummaryFailure[];
    tests: RunSummaryTest[];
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

type Result = 'passed' | 'failed' | 'skipped';

/** VS Code's ranking of a test's states in one run (`TestResult.updateState`, 1.145.2): it never lowers one. */
const SHOWN_RANK: Record<Result, number> = { passed: 0, skipped: 1, failed: 2 };
/** How a parameterized test's arguments, or a test's iterations, combine: failure over pass over skip. */
const COMBINED_RANK: Record<Result, number> = { skipped: 0, passed: 1, failed: 2 };

const DID_NOT_FINISH = 'The test did not finish (an unexpected exit, a crash or a test timeout)';

/** One argument's one iteration, as either source reports it. */
interface Slot {
    started: boolean;
    result?: Result;
}

interface TestState {
    /** Slots per argument (`''` for a test without arguments) and iteration. */
    readonly argumentsOf: Map<string, Map<number, Slot>>;
    started: boolean;
    parameterized: boolean;
    durationMs?: number;
    /** The console's failure lines and the stream's issues; only one source's are ever given. */
    readonly consoleMessages: RunMessage[];
    readonly issueMessages: RunMessage[];
    /** Exact failure messages emitted by `give()`, including synthesized crash/timeout fallbacks. */
    readonly givenMessages: RunMessage[];
    source?: 'console' | 'stream';
    /** How many of the chosen source's messages were given. */
    given: number;
    /** What VS Code was given for it. */
    shown?: 'started' | Result;
}

function stripEmptyCall(value: string): string {
    return value.endsWith('()') ? value.slice(0, -2) : value;
}

function pathAfterTarget(id: string): string | undefined {
    const slash = id.indexOf('/');
    return slash >= 0 ? id.slice(slash + 1) : undefined;
}

function sameTestPath(left: string, right: string): boolean {
    return left === right || stripEmptyCall(left) === stripEmptyCall(right);
}

function endsWithPath(id: string, name: string): boolean {
    return stripEmptyCall(id).endsWith(`/${stripEmptyCall(name)}`);
}

/**
 * One run's decisions from XCTest's console lines and the result stream. When some argument ran again after passing
 * (fixed iterations, until-failure) any failed iteration fails a test, else each argument's last iteration decides; VS
 * Code never lowers a state, so a verdict is given only once it can't drop, and a failure's messages come from one source.
 */
export class RunResults {
    private readonly ids: Set<string>;
    private readonly defaultTarget?: string;
    private readonly tests = new Map<string, TestState>();
    /** Tests in the order a slot of theirs failed: exact path-after-target matches precede `/`-suffix matches. */
    private readonly failedOrder: string[] = [];
    /** Unlisted stream `started` identifiers awaiting `finished`, and any `issue` messages buffered for them. */
    private readonly pendingStarted = new Set<string>();
    private readonly pendingIssues = new Map<string, RunMessage[]>();
    /** Console failure lines of the iteration under way, per `Module.Class/method`. */
    private readonly consoleDetails = new Map<string, RunMessage[]>();
    private readonly consoleIteration = new Map<string, number>();
    /** Whether the run repeats tests (`?i=`, `(Iteration N of M)`), and whether it ran an argument again after it passed. */
    private repeating = false;
    private repeatsAfterPass = false;
    private ended = false;

    constructor(ids: Iterable<string>, options?: { defaultTarget?: string }) {
        this.ids = new Set(ids);
        this.defaultTarget = options?.defaultTarget;
    }

    private drainPending(path: string, target: TestState): void {
        for (const pending of [...this.pendingStarted]) {
            if (!sameTestPath(pending, path)) {
                continue;
            }
            this.pendingStarted.delete(pending);
            const queued = this.pendingIssues.get(pending);
            if (queued) {
                target.issueMessages.push(...queued);
                this.pendingIssues.delete(pending);
            }
        }
    }

    private test(id: string): TestState {
        let found = this.tests.get(id);
        if (!found) {
            found = { argumentsOf: new Map(), started: false, parameterized: false, consoleMessages: [], issueMessages: [], givenMessages: [], given: 0 };
            this.tests.set(id, found);
        }
        return found;
    }

    private slot(test: TestState, argument: string, iteration: number): Slot {
        let slots = test.argumentsOf.get(argument);
        if (!slots) {
            slots = new Map();
            test.argumentsOf.set(argument, slots);
        }
        let found = slots.get(iteration);
        if (!found) {
            found = { started: false };
            slots.set(iteration, found);
        }
        return found;
    }

    /** Whether some iteration of this argument passed and a later one ran: the run repeats passing tests. */
    private noteRepeats(slots: Map<number, Slot>): void {
        const iterations = [...slots.keys()];
        if (iterations.some((iteration) => slots.get(iteration)!.result === 'passed' && iterations.some((later) => later > iteration))) {
            this.repeatsAfterPass = true;
        }
    }

    private report(id: string, argument: string, iteration: number, result: Result, durationMs: number | undefined): void {
        const test = this.test(id);
        const slot = this.slot(test, argument, iteration);
        slot.started = true;
        if (slot.result === undefined || SHOWN_RANK[result] > SHOWN_RANK[slot.result]) {
            slot.result = result;
        }
        test.durationMs = durationMs ?? test.durationMs;
        if (result === 'failed' && !this.failedOrder.includes(id)) {
            this.failedOrder.push(id);
        }
        this.noteRepeats(test.argumentsOf.get(argument)!);
    }

    /** The test's verdict from its slots so far; at the end an iteration that started and never ended counts as failed. */
    private verdict(test: TestState, cancelled: boolean): Result | undefined {
        let combined: Result | undefined;
        for (const slots of test.argumentsOf.values()) {
            const ended = [...slots.entries()]
                .map(([iteration, slot]): [number, Result | undefined] => [iteration, slot.result ?? (this.ended && slot.started && !cancelled ? 'failed' : undefined)])
                .filter((entry): entry is [number, Result] => entry[1] !== undefined)
                .sort((left, right) => left[0] - right[0]);
            if (ended.length === 0) {
                continue;
            }
            const argument = this.repeatsAfterPass
                ? ended.map((entry) => entry[1]).reduce((worst, result) => (COMBINED_RANK[result] > COMBINED_RANK[worst] ? result : worst))
                : ended[ended.length - 1][1];
            combined = combined === undefined || COMBINED_RANK[argument] > COMBINED_RANK[combined] ? argument : combined;
        }
        return combined;
    }

    private messagesOf(test: TestState): RunMessage[] {
        return test.source === 'console' ? test.consoleMessages
            : test.source === 'stream' ? test.issueMessages
                : test.consoleMessages.length > 0 ? test.consoleMessages : test.issueMessages;
    }

    /** What VS Code is given for the test now: its verdict once that can't drop, and failure messages not given yet. */
    private show(id: string): RunDecision[] {
        const test = this.test(id);
        const verdict = this.verdict(test, false);
        if (verdict === undefined) {
            return [];
        }
        const final = verdict === 'passed' || (!this.repeating && !(verdict === 'skipped' && test.parameterized));
        if (!final) {
            return [];
        }
        return this.give(id, test, verdict, false);
    }

    private give(id: string, test: TestState, verdict: Result, ending: boolean): RunDecision[] {
        const shown = test.shown === 'started' ? undefined : test.shown;
        if (shown !== undefined && SHOWN_RANK[verdict] < SHOWN_RANK[shown]) {
            return [];
        }
        if (verdict === 'failed') {
            const all = this.messagesOf(test);
            if (test.source === undefined && all.length > 0) {
                test.source = all === test.consoleMessages ? 'console' : 'stream';
            }
            let fresh = all.slice(test.given);
            test.given = all.length;
            if (ending && all.length === 0) {
                fresh = [{ text: [...test.argumentsOf.values()].some((slots) => [...slots.values()].some((slot) => slot.started && slot.result === undefined)) || test.argumentsOf.size === 0 ? DID_NOT_FINISH : 'Test failed' }];
                test.given = 1;
            }
            if (shown === 'failed' && fresh.length === 0) {
                return [];
            }
            test.givenMessages.push(...fresh);
            test.shown = 'failed';
            return [{ kind: 'failed', id, durationMs: test.durationMs, messages: fresh }];
        }
        if (shown === verdict) {
            return [];
        }
        test.shown = verdict;
        return [verdict === 'passed' ? { kind: 'passed', id, durationMs: test.durationMs } : { kind: 'skipped', id }];
    }

    private started(id: string): RunDecision[] {
        const test = this.test(id);
        test.started = true;
        if (test.shown !== undefined) {
            return [];
        }
        test.shown = 'started';
        return [{ kind: 'started', id }];
    }

    /** The final verdicts, after `end`: how many passed, failed and were skipped. */
    counts(): { passed: number; failed: number; skipped: number } {
        const counts = { passed: 0, failed: 0, skipped: 0 };
        for (const test of this.tests.values()) {
            if (test.shown !== undefined && test.shown !== 'started') {
                counts[test.shown] += 1;
            }
        }
        return counts;
    }

    /** Read-only summary of final verdicts and failure messages (with 1-based line numbers) after `end`. */
    summary(): RunResultsSummary {
        let passed = 0;
        let failed = 0;
        let skipped = 0;
        const failures: RunSummaryFailure[] = [];
        const tests: RunSummaryTest[] = [];
        for (const [id, test] of this.tests) {
            if (test.shown === undefined || test.shown === 'started') {
                continue;
            }
            if (test.shown === 'passed') {
                passed += 1;
            } else if (test.shown === 'failed') {
                failed += 1;
                failures.push({
                    id,
                    ...(test.durationMs !== undefined ? { durationMs: test.durationMs } : {}),
                    messages: test.givenMessages.map((entry) => {
                        const line = entry.line !== undefined && Number.isSafeInteger(entry.line) && entry.line >= 0
                            ? entry.line + 1
                            : undefined;
                        return {
                            text: entry.text,
                            ...(entry.file !== undefined ? { file: entry.file } : {}),
                            ...(line !== undefined ? { line } : {}),
                        };
                    }),
                });
            } else {
                skipped += 1;
            }
            tests.push({
                id,
                status: test.shown,
                ...(test.durationMs !== undefined ? { durationMs: test.durationMs } : {}),
            });
        }
        return { passed, failed, skipped, failures, tests };
    }

    /** An XCTest console line's decisions, and the item it names (`idOf`) so the caller can route the line's output. */
    console(line: string, idOf: (className: string, method: string) => string | undefined): { parsed?: ConsoleLine; id?: string; decisions: RunDecision[] } {
        const parsed = consoleLineOf(line);
        if (!parsed) {
            return { decisions: [] };
        }
        const key = `${parsed.className}/${parsed.method}`;
        if (parsed.kind === 'assertion') {
            this.consoleDetails.set(key, [...(this.consoleDetails.get(key) || []), { text: parsed.message, file: parsed.file, line: parsed.line }]);
            return { parsed, decisions: [] };
        }
        const id = idOf(parsed.className, parsed.method);
        if (parsed.kind === 'started') {
            // An iteration's failure lines are its own: they come between its start and its end.
            this.consoleDetails.delete(key);
            if (parsed.iteration !== undefined) {
                this.repeating = true;
            }
            if (id === undefined) {
                return { parsed, decisions: [] };
            }
            const iteration = parsed.iteration ?? 1;
            this.consoleIteration.set(id, iteration);
            const test = this.test(id);
            const afterTarget = pathAfterTarget(id);
            if (afterTarget !== undefined) {
                this.drainPending(afterTarget, test);
            }
            this.slot(test, '', iteration).started = true;
            this.noteRepeats(test.argumentsOf.get('')!);
            return { parsed, id, decisions: this.started(id) };
        }
        if (id === undefined) {
            return { parsed, decisions: [] };
        }
        const test = this.test(id);
        if (parsed.kind === 'failed') {
            const details = this.consoleDetails.get(key);
            test.consoleMessages.push(...(details && details.length > 0 ? details : [{ text: 'Test failed' }]));
            this.consoleDetails.delete(key);
        }
        this.report(id, '', this.consoleIteration.get(id) ?? 1, parsed.kind, parsed.durationMs);
        return { parsed, id, decisions: this.show(id) };
    }

    stream(event: StreamEvent): RunDecision[] {
        switch (event.kind) {
            case 'started': {
                const exactId = (id: string): boolean => {
                    const afterTarget = pathAfterTarget(id);
                    return afterTarget !== undefined && sameTestPath(afterTarget, event.identifier);
                };
                const matches = [...this.ids].filter(exactId);
                if (matches.length === 1) {
                    return this.started(matches[0]);
                }
                if (matches.length > 1) {
                    return [];
                }
                const existing = [...this.tests.keys()].filter(exactId);
                if (existing.length === 1) {
                    return this.started(existing[0]);
                }
                if (existing.length === 0) {
                    this.pendingStarted.add(event.identifier);
                }
                return [];
            }
            case 'finished': {
                const id = `${event.target}/${event.path}`;
                const decisions = this.created(id);
                if (event.repeating) {
                    this.repeating = true;
                }
                const test = this.test(id);
                this.drainPending(event.path, test);
                test.started = true;
                if (event.args !== undefined) {
                    test.parameterized = true;
                }
                // Success, and Expected Failure (a known issue): VS Code has no state of its own for the latter.
                const result: Result = event.status === 'Failure' ? 'failed' : event.status === 'Skipped' ? 'skipped' : 'passed';
                this.report(id, event.args ?? '', event.iteration, result, event.durationMs);
                decisions.push(...this.show(id));
                return decisions;
            }
            case 'issue': {
                const message: RunMessage = { text: event.message, file: event.file, line: event.line };
                const exactId = (id: string): boolean => {
                    const afterTarget = pathAfterTarget(id);
                    return afterTarget !== undefined && sameTestPath(afterTarget, event.name);
                };
                const matchStores = (
                    matchId: (id: string) => boolean,
                    matchPending: (pending: string) => boolean
                ): RunDecision[] | undefined => {
                    for (let index = this.failedOrder.length - 1; index >= 0; index--) {
                        const id = this.failedOrder[index];
                        if (matchId(id)) {
                            this.test(id).issueMessages.push(message);
                            return this.show(id);
                        }
                    }
                    let candidate: TestState | undefined;
                    for (const [id, test] of this.tests) {
                        if (!matchId(id) || !test.started) {
                            continue;
                        }
                        if (this.verdict(test, false) === undefined) {
                            test.issueMessages.push(message);
                            return [];
                        }
                        if (test.parameterized || this.repeating) {
                            candidate = test;
                        }
                    }
                    if (candidate) {
                        candidate.issueMessages.push(message);
                        return [];
                    }
                    const pendingList = [...this.pendingStarted];
                    for (let index = pendingList.length - 1; index >= 0; index--) {
                        const pending = pendingList[index];
                        if (matchPending(pending)) {
                            const queued = this.pendingIssues.get(pending) ?? [];
                            queued.push(message);
                            this.pendingIssues.set(pending, queued);
                            return [];
                        }
                    }
                    return undefined;
                };
                // Exact path-after-target precedes `/`-suffix so a free function never loses issues to a suite method.
                const matched =
                    matchStores(exactId, (pending) => sameTestPath(pending, event.name))
                    ?? matchStores((id) => endsWithPath(id, event.name), (pending) => endsWithPath(pending, event.name));
                return matched ?? [{ kind: 'output', text: `${event.name}: ${event.message}` }];
            }
        }
    }

    /** The final verdicts: an iteration that never ended fails (skipped when cancelled), unreported `leaves` are skipped. */
    end(leaves: readonly string[] = [], cancelled = false): RunDecision[] {
        this.ended = true;
        const decisions: RunDecision[] = [];
        for (const [id, test] of this.tests) {
            const verdict = this.verdict(test, cancelled) ?? (test.started ? (cancelled ? 'skipped' : 'failed') : undefined);
            if (verdict === undefined) {
                continue;
            }
            decisions.push(...this.give(id, test, verdict, true));
            if (verdict !== 'failed') {
                const unsaid = this.messagesOf(test).slice(test.given);
                if (unsaid.length > 0) {
                    const why = this.failedOrder.includes(id) ? `${id} failed on an earlier iteration and passed when run again:` : `${id}:`;
                    decisions.push({ kind: 'output', text: [why, ...unsaid.map((entry) => `    ${entry.text}`)].join('\n') });
                }
            }
        }
        for (const pending of this.pendingStarted) {
            const covered = [...this.tests.keys()].some((id) => {
                const afterTarget = pathAfterTarget(id);
                return afterTarget !== undefined && sameTestPath(afterTarget, pending);
            });
            if (covered || cancelled) {
                continue;
            }
            const id = this.defaultTarget ? `${this.defaultTarget}/${pending}` : pending;
            const test = this.test(id);
            test.started = true;
            const queued = this.pendingIssues.get(pending);
            if (queued) {
                test.issueMessages.push(...queued);
            }
            decisions.push(...this.give(id, test, 'failed', true));
        }
        this.pendingStarted.clear();
        this.pendingIssues.clear();
        for (const id of leaves) {
            const test = this.test(id);
            if (test.shown === undefined || test.shown === 'started') {
                if (!test.started) {
                    test.shown = 'skipped';
                    decisions.push({ kind: 'skipped', id });
                }
            }
        }
        return decisions;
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
