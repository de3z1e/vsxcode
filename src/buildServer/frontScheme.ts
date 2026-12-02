// No vscode import: scripts/prepare-check.js runs this in plain Node.
import type { EditorBuildAction } from '../generators/buildTasks';
import { listedTargets } from '../parsers/schemes';

/**
 * Which scheme the editor builds for the file in front. The selected scheme, unless the file is a source of a target
 * the selected scheme does not build: then a scheme that builds it. What a scheme builds is xcodebuild's own answer
 * (its `-showBuildSettings -json` list of a scheme's targets for an action), asked one listing at a time, never beside
 * a build, and kept until something that can change it changes. The selected scheme's answer also says which targets
 * come first among the holders of a file several targets hold.
 */

/** How long a file of a target outside the selected scheme stays in front before its scheme is built. */
export const DWELL_MS = 2000;

/** What one listing came to. */
export interface ListingRun {
    exitCode: number | null;
    /** Standard output alone. */
    output: string;
    stopped: boolean;
}

export interface FrontSchemeOptions {
    /** Runs one listing; stopped by the signal, resolved once its process is gone. Never rejects. */
    list(scheme: string, action: EditorBuildAction, signal: AbortSignal): Promise<ListingRun>;
    /** Whether a listing may start now: the selected scheme's stamp is there, no build runs, nothing of the user's is under way. */
    mayList(): boolean;
    /** The scheme files: each scheme's name with the targets its file names, directly or through a test plan. */
    schemeFiles(): ReadonlyMap<string, ReadonlySet<string>>;
    /** What each target of the build graph depends on, directly. */
    dependencies(): ReadonlyMap<string, readonly string[]>;
    /** A listing answered: the scheme it was for. */
    learnt(scheme: string): void;
    /** A listing whose answer a change made stale has ended, its process gone: the front is to be looked at again. */
    abandoned?(): void;
    log(message: string): void;
}

/** What the decision for a target in front came to: the selected scheme, another, or not yet (a listing it needs is under way or to come). */
export type FrontDecision = { kind: 'selected' } | { kind: 'other'; scheme: string } | { kind: 'pending' };

export interface FrontScheme {
    /**
     * The targets the selected scheme builds: those it lists, and what they depend on. Undefined while not known,
     * and where its answer lists no target for either action: its own targets must never count as built by no scheme.
     * Reads what is known; asks nothing.
     */
    selectedTargets(selected: string): ReadonlySet<string> | undefined;
    /**
     * The decision for a target in front. Starts the listing it needs, where one may start; until that answer has
     * come it is pending, and the command stays what it was.
     */
    decide(target: string, selected: string): FrontDecision;
    /** The scheme `decide` gives, or undefined for the selected scheme and while it is pending. */
    schemeFor(target: string, selected: string): string | undefined;
    /** Starts the selected scheme's listing where it is needed and may start. */
    want(selected: string): void;
    /**
     * Something changed that can change what the schemes list: everything is asked anew, the old answers deciding
     * meanwhile. A listing under way runs to its end, its answer dropped, and `abandoned` follows: such changes come
     * in bursts (a checkout, a sync's writes), and a stop for each would start and kill one listing each.
     */
    askAnew(): void;
    /**
     * Another scheme is selected: everything known is forgotten, and a listing under way is stopped; `abandoned`
     * follows once its process is gone.
     */
    forget(): void;
    /** A build of the editor's ended well: listings that failed may be asked again (packages that could not be fetched may be now). */
    buildSucceeded(): void;
    /** A scheme built for a target ended well and left no lines for it: it does not build that target. */
    dropped(scheme: string, target: string): void;
    /** Whether a listing runs. */
    readonly listing: boolean;
    /** Resolves once no listing runs. */
    idle(): Promise<void>;
    /** Stops a listing under way; resolves once its process is gone. It is asked again at the next look. */
    yield(): Promise<void>;
    /** Stops for good; resolves once a listing's process is gone. */
    stop(): Promise<void>;
}

/** What is known of one scheme. */
interface Known {
    /** Its targets, or `none` where it lists no target for either action; from the round `round`. */
    answer?: { targets: readonly string[] | 'none'; round: number };
    /** This round's listing for testing listed nothing: the Build action's is to be asked. */
    testingEmpty: boolean;
    /** Listings that failed since everything was last asked anew or a build ended well. */
    failures: number;
}

/** How often a listing that fails is asked again before the scheme is passed by. */
const TRIES = 2;

/**
 * The decision, taken as the language support needs it. One listing at a time; the language support makes a build
 * wait for one under way, and stops one when a build or test run of the user's starts.
 */
export function createFrontScheme(options: FrontSchemeOptions): FrontScheme {
    const known = new Map<string, Known>();
    /** The round of asking: a change that makes everything be asked anew starts another. */
    let round = 0;
    /** Bumped by every round and every forgetting: an answer that comes from an earlier one is not taken. */
    let epoch = 0;
    /** Scheme and target pairs that a build of the scheme showed not to build the target. */
    const droppedPairs = new Set<string>();
    /** Targets that no scheme builds, named once in the window. */
    const named = new Set<string>();
    let running: { controller: AbortController; done: Promise<void> } | undefined;
    const waiters: Array<() => void> = [];
    let stopped = false;

    const entry = (scheme: string): Known => {
        let found = known.get(scheme);
        if (!found) {
            found = { testingEmpty: false, failures: 0 };
            known.set(scheme, found);
        }
        return found;
    };
    /** What a scheme lists as known (also from an earlier round), or undefined while nothing is known. */
    const targetsOf = (scheme: string): readonly string[] | 'none' | undefined => known.get(scheme)?.answer?.targets;
    /** The listing a scheme needs now, if any: none once it failed too often, or while this round's answer is there. */
    const needs = (scheme: string): EditorBuildAction | undefined => {
        const state = known.get(scheme);
        if (state && state.failures >= TRIES) {
            return undefined;
        }
        if (state?.answer && state.answer.round === round) {
            return undefined;
        }
        return state?.testingEmpty ? 'build' : 'build-for-testing';
    };
    const closure = (names: readonly string[]): Set<string> => {
        const graph = options.dependencies();
        const found = new Set<string>();
        const pending = [...names];
        for (let name = pending.pop(); name !== undefined; name = pending.pop()) {
            if (found.has(name)) {
                continue;
            }
            found.add(name);
            pending.push(...(graph.get(name) ?? []));
        }
        return found;
    };
    const release = (): void => {
        for (const resolve of waiters.splice(0)) {
            resolve();
        }
    };

    /** Takes one listing's answer into what is known. */
    const take = (scheme: string, action: EditorBuildAction, run: ListingRun): boolean => {
        if (run.stopped) {
            return false;
        }
        const state = entry(scheme);
        const listed = run.exitCode === 0 ? listedTargets(run.output)
            // A scheme that lists nothing for the action (64), does not exist (65) or is not set up for it (66) says
            // nothing on standard output.
            : (run.exitCode === 64 || run.exitCode === 65 || run.exitCode === 66) && run.output.trim() === '' ? [] : undefined;
        if (listed === undefined) {
            state.failures += 1;
            options.log(`[schemes] the listing of ${scheme} for ${action} failed (${run.exitCode === null ? 'no exit code' : `exit ${run.exitCode}`})${state.failures >= TRIES ? ': not asked again until something changes' : ''}`);
            return true;
        }
        if (action === 'build-for-testing' && listed.length === 0) {
            state.testingEmpty = true;
            return true;
        }
        state.testingEmpty = false;
        state.answer = { targets: listed.length > 0 ? listed : 'none', round };
        return true;
    };

    const start = (scheme: string, action: EditorBuildAction): void => {
        if (stopped || running || !options.mayList()) {
            return;
        }
        const controller = new AbortController();
        const at = epoch;
        const began = Date.now();
        /** A change made the answer stale: once the listing's process is gone, the next look asks anew. */
        const abandoned = (): void => {
            if (stopped || at === epoch) {
                return;
            }
            try {
                options.abandoned?.();
            } catch {
                // The owner's to handle: the listing's end is taken in all the same.
            }
        };
        const done = options.list(scheme, action, controller.signal).then((run) => {
            running = undefined;
            release();
            if (stopped || at !== epoch) {
                abandoned();
                return;
            }
            if (take(scheme, action, run)) {
                const answer = targetsOf(scheme);
                if (!run.stopped && known.get(scheme)?.answer?.round === round) {
                    options.log(`[schemes] listing of ${scheme} took ${((Date.now() - began) / 1000).toFixed(1)} s: ${answer === 'none' || answer === undefined ? 'no target' : answer.join(', ')}`);
                }
                options.learnt(scheme);
            }
        }, () => {
            running = undefined;
            release();
            abandoned();
        });
        running = { controller, done };
    };

    /** Asks what a decision needs, where it may be asked now. */
    const ask = (scheme: string | undefined): void => {
        if (scheme === undefined) {
            return;
        }
        const action = needs(scheme);
        if (action) {
            start(scheme, action);
        }
    };

    const selectedTargets = (selected: string): Set<string> | undefined => {
        const listed = targetsOf(selected);
        return listed === undefined || listed === 'none' ? undefined : closure(listed);
    };

    const api: FrontScheme = {
        selectedTargets,
        want(selected: string): void {
            ask(selected);
        },
        decide(target: string, selected: string): FrontDecision {
            const inSelected = selectedTargets(selected);
            if (needs(selected)) {
                // Not known yet, or to be asked anew: the old answer decides meanwhile.
                ask(selected);
            }
            if (!inSelected || inSelected.has(target)) {
                return { kind: 'selected' };
            }
            const files = options.schemeFiles();
            const candidates = [target, ...[...files.keys()].filter((name) => files.get(name)?.has(target)).sort()]
                .filter((name, index, all) => name !== selected && all.indexOf(name) === index);
            for (const candidate of candidates) {
                if (droppedPairs.has(`${candidate}\t${target}`)) {
                    continue;
                }
                const listed = targetsOf(candidate);
                if (listed === undefined) {
                    if (needs(candidate)) {
                        ask(candidate);
                        // Until its answer has come: a decision under way keeps the command as it is.
                        return { kind: 'pending' };
                    }
                    // It failed too often: passed by.
                    continue;
                }
                if (needs(candidate)) {
                    ask(candidate);
                }
                if (listed !== 'none' && closure(listed).has(target)) {
                    return { kind: 'other', scheme: candidate };
                }
            }
            if (!named.has(target)) {
                named.add(target);
                options.log(`[schemes] no scheme builds ${target}: its files are served with what the selected scheme's builds give`);
            }
            return { kind: 'selected' };
        },
        schemeFor(target: string, selected: string): string | undefined {
            const decision = api.decide(target, selected);
            return decision.kind === 'other' ? decision.scheme : undefined;
        },
        askAnew(): void {
            round += 1;
            epoch += 1;
            for (const state of known.values()) {
                state.failures = 0;
                state.testingEmpty = false;
            }
        },
        forget(): void {
            epoch += 1;
            known.clear();
            droppedPairs.clear();
            // What it lists is another scheme's: no answer is waited for.
            running?.controller.abort();
        },
        buildSucceeded(): void {
            for (const state of known.values()) {
                state.failures = 0;
            }
        },
        dropped(scheme: string, target: string): void {
            if (!droppedPairs.has(`${scheme}\t${target}`)) {
                droppedPairs.add(`${scheme}\t${target}`);
                options.log(`[schemes] ${scheme} built and left no lines for ${target}: it is not taken for that target again in this window`);
            }
        },
        get listing(): boolean {
            return running !== undefined;
        },
        idle(): Promise<void> {
            return running ? new Promise<void>((resolve) => { waiters.push(resolve); }) : Promise.resolve();
        },
        yield(): Promise<void> {
            const current = running;
            if (!current) {
                return Promise.resolve();
            }
            current.controller.abort();
            return current.done;
        },
        stop(): Promise<void> {
            stopped = true;
            const current = running;
            if (!current) {
                return Promise.resolve();
            }
            current.controller.abort();
            return current.done;
        }
    };
    return api;
}

/**
 * Whether a file has been in front for the dwell: only then is a scheme other than the selected one asked about or
 * built for it, so a file passed by (a look at a definition, a step of the debugger) costs nothing.
 */
export function hasDwelt(frontSince: number, now: number, dwellMs: number = DWELL_MS): boolean {
    return now - frontSince >= dwellMs;
}
