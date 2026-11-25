// Free of vscode: the language-support check loads it in plain Node.
import { execFile } from 'child_process';
import * as path from 'path';

import type { RootManifest } from './languageMode';

/** The Swift extension's setting that stops every language client of its own in the window, applied by it at once. */
export const SERVER_SECTION = 'swift.sourcekit-lsp';
export const DISABLE_KEY = 'disable';
export const DISABLE_SETTING = `${SERVER_SECTION}.${DISABLE_KEY}`;
/** Workspace state: VSXcode's part in that setting. */
export const SERVER_STATE_KEY = 'swiftExtensionServerOff';

/** `wanted`: the server was turned off here with VSXcode's command; `written`: the setting's `true` in the workspace's settings is VSXcode's write. */
export interface ServerOffState {
    wanted: boolean;
    written: boolean;
}

/** What to do with the setting, and the state to keep; `forgotten` when it was changed outside VSXcode, which then leaves it. */
export interface ServerOffPlan {
    write: boolean;
    remove: boolean;
    next: ServerOffState | undefined;
    forgotten: boolean;
}

export function stateOf(value: unknown): ServerOffState | undefined {
    if (!value || typeof value !== 'object') { return undefined; }
    const { wanted, written } = value as { wanted?: unknown; written?: unknown };
    return typeof wanted === 'boolean' && typeof written === 'boolean' ? { wanted, written } : undefined;
}

const plan = (next: ServerOffState | undefined, change: Partial<Pick<ServerOffPlan, 'write' | 'remove' | 'forgotten'>> = {}): ServerOffPlan =>
    ({ write: false, remove: false, forgotten: false, ...change, next });

/** VSXcode's own client stops here, so the Swift extension's server is the only one left: VSXcode's write goes, the wish stays. */
export function planOnStop(state: ServerOffState | undefined, workspaceValue: unknown): ServerOffPlan {
    if (!state || !state.written) { return plan(state); }
    if (workspaceValue !== true) { return plan(undefined, { forgotten: true }); }
    return plan({ wanted: state.wanted, written: false }, { remove: true });
}

/** VSXcode's own client runs beside the Swift extension: the wish is written again while the root holds a manifest. */
export function planOnStart(state: ServerOffState | undefined, workspaceValue: unknown, rootHoldsManifest: boolean): ServerOffPlan {
    if (!state || !state.wanted) { return plan(state); }
    if (state.written) {
        if (workspaceValue !== true) { return plan(undefined, { forgotten: true }); }
        // Nothing is answered twice without a root manifest, and the setting only takes answers away then.
        return rootHoldsManifest ? plan(state) : plan(undefined, { remove: true });
    }
    if (!rootHoldsManifest) { return plan(undefined); }
    if (workspaceValue === false) { return plan(undefined, { forgotten: true }); }
    // Someone else's `true` stays theirs: VSXcode would otherwise remove it when its own client stops.
    if (workspaceValue === true) { return plan(state); }
    return plan({ wanted: true, written: true }, { write: true });
}

export interface TurnOffFacts {
    folders: number;
    swiftExtensionThere: boolean;
    /** VSXcode's own client serves the window: in-memory mode, a start that succeeded, a managed workspace. */
    servedByVSXcode: boolean;
    rootManifest: RootManifest;
    /** The setting is on already, from whatever level. */
    alreadyOff: boolean;
}

/** Why the server is not turned off, as a sentence; undefined when it may be. */
export function turnOffRefusal(facts: TurnOffFacts): string | undefined {
    if (facts.folders > 1) {
        return "This window has several folders, and the setting would turn the Swift extension's language server off for all of them, so VSXcode leaves it on.";
    }
    if (!facts.swiftExtensionThere) {
        return 'The Swift extension is not installed or not enabled here: it runs no language server to turn off.';
    }
    if (!facts.servedByVSXcode) {
        return "VSXcode's own language server is not serving this window, so the Swift extension's is the only one here: turning it off would leave none.";
    }
    if (facts.rootManifest === 'none') {
        return 'The workspace root holds no Package.swift, so the Swift extension runs no language server for this workspace and nothing is answered twice.';
    }
    if (facts.alreadyOff) {
        return "The Swift extension's language server is already off in this workspace.";
    }
    return undefined;
}

/** The question before the setting is written, naming the settings file as the user sees it. */
export function turnOffDialog(settingsFile: string, tracked: boolean | undefined | null): { message: string; detail: string } {
    // null: the settings live in no file of the folder's (an untitled workspace), which no commit can carry.
    const shared = tracked === null ? undefined : tracked
        ? `${settingsFile} is tracked by git: this change shows up in your next commit, and committing it turns the Swift extension's language server off for everyone who opens this repository, teammates without VSXcode included.`
        : `If ${settingsFile} is ever committed, the Swift extension's language server goes off for everyone who opens this repository, teammates without VSXcode included.`;
    return {
        message: "Turn off the Swift extension's language server in this workspace?",
        detail: [
            "The Package.swift at the workspace root makes the Swift extension run its own language server beside VSXcode's, so some answers appear twice: hover, completion, the outline.",
            '',
            `VSXcode writes "${DISABLE_SETTING}": true to ${settingsFile}. What only that server answers then gets no answers: the root Package.swift, and code of the root package that your Xcode project does not build. The Swift extension also stops finding the package's swift-testing tests.`,
            ...(shared === undefined ? [] : ['', shared]),
            '',
            "VSXcode turns it back on whenever its own server stops serving this window. To undo it yourself, run VSXcode: Turn On the Swift Extension's Language Server Here."
        ].join('\n')
    };
}

/** Whether git tracks the file, asked from `root` (the file's folder when outside it); undefined where that can't be told. */
export function isTrackedByGit(file: string, root: string): Promise<boolean | undefined> {
    const inRoot = !path.relative(root, file).startsWith('..');
    const cwd = inRoot ? root : path.dirname(file);
    const relative = inRoot ? path.relative(root, file) : path.basename(file);
    return new Promise((resolve) => {
        execFile('/usr/bin/git', ['ls-files', '--error-unmatch', '--', relative], { cwd, timeout: 3000 }, (error) => {
            if (!error) { resolve(true); return; }
            // 1 is a repository that does not track the file; 128 is no repository, and a failed start has no code.
            resolve((error as { code?: unknown }).code === 1 ? false : undefined);
        });
    });
}
