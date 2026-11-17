import * as vscode from 'vscode';

/** The Swift extension: package mode's language server is its SourceKit-LSP, and in in-memory mode a second one beside VSXcode's. */
export const SWIFT_EXTENSION_ID = 'swiftlang.swift-vscode';

/** The Swift extension's own switch for its language server; its other features stay. */
const SERVER_SECTION = 'swift.sourcekit-lsp';
const SERVER_OFF = 'disable';
/** Workspace state: VSXcode wrote that switch here, so package mode, whose language server it turns off, takes it out again. */
const TURNED_OFF_KEY = 'swiftExtensionServerTurnedOff';
/** Workspace state: the user wants both language servers here. */
const KEEP_BOTH_KEY = 'swiftExtensionKeepBoth';

const TURN_OFF = 'Turn Its Server Off Here';
const SHOW_EXTENSION = 'Show Extension';
const KEEP_BOTH = 'Keep Both';
const NOTICE = "The Swift extension's language server is running in this workspace too, so Swift files get every answer twice. "
    + `Turning it off adds ${SERVER_SECTION}.${SERVER_OFF} to the workspace settings.`;
/** Added when the folder that extension holds is the workspace's root: a package of the user's own, whose files only that server knows as a package. */
const NOTICE_FOR_ROOT_PACKAGE = ' That extension serves the package at the workspace root: with its server off, VSXcode answers for the '
    + "package's files, in full only once a build of the project has compiled it.";

/** What VSXcode uses of the Swift extension's public API (1.0.0): the folders it holds are announced through one event. */
interface SwiftFolderEvent {
    operation?: unknown;
    folder?: { isRootFolder?: unknown } | null;
}
interface SwiftWorkspaceContext {
    onDidChangeFolders(listener: (event: SwiftFolderEvent) => unknown): vscode.Disposable;
}

const reasonOf = (error: unknown): string => (error as { message?: string } | undefined)?.message || String(error);

/** Read as the Swift extension reads it: whatever scope sets it. */
function serverIsOff(): boolean {
    return vscode.workspace.getConfiguration(SERVER_SECTION).get<boolean>(SERVER_OFF) === true;
}

/** The workspace context of the API an activation gave, or nothing when the API has no folder event. */
async function workspaceContextOf(api: unknown): Promise<SwiftWorkspaceContext | undefined> {
    const exported = api as { waitForWorkspaceContext?: () => Promise<unknown>; workspaceContext?: unknown } | null | undefined;
    const context = typeof exported?.waitForWorkspaceContext === 'function' ? await exported.waitForWorkspaceContext() : exported?.workspaceContext;
    return typeof (context as Partial<SwiftWorkspaceContext> | null | undefined)?.onDidChangeFolders === 'function'
        ? context as SwiftWorkspaceContext
        : undefined;
}

/** One notice per window, whichever watch shows it: a watch begins again when the extension appears while the window is open. */
let spokenInThisWindow = false;

/** False where the user chose to keep both servers: there is nothing to watch for, and the Swift extension is left to start by itself. */
export function swiftExtensionWatchWanted(state: vscode.Memento): boolean {
    return state.get<boolean>(KEEP_BOTH_KEY) !== true;
}

/**
 * Once the Swift extension holds a folder its client answers every Swift file too: says so once per window and offers
 * the choices. Returns at once and nothing awaits what it starts, since that extension's activation may never settle.
 * `inMemory` says whether the mode is still the in-memory one, which the notice's first choice is for.
 */
export function watchSwiftExtension(state: vscode.Memento, log: (message: string) => void, inMemory: () => boolean): vscode.Disposable {
    let disposed = false;
    let subscription: vscode.Disposable | undefined;

    // The Swift extension awaits each folder listener before its next folder event, and calls this one unguarded
    // when it replays the folders it holds: it only decides, returns nothing and throws nothing.
    const heard = (event: SwiftFolderEvent): void => {
        try {
            if (disposed || spokenInThisWindow || String(event?.operation) !== 'add' || !event.folder || serverIsOff()) { return; }
            spokenInThisWindow = true;
            log('[swift-extension] the Swift extension holds a folder here and its language server is on: Swift files get every answer twice');
            void offerChoices(state, log, inMemory, event.folder.isRootFolder === true);
        } catch (error) {
            log(`[swift-extension] a folder event could not be read: ${reasonOf(error)}`);
        }
    };

    void (async () => {
        const extension = vscode.extensions.getExtension(SWIFT_EXTENSION_ID);
        if (!extension) { return; }
        try {
            const context = await workspaceContextOf(await extension.activate());
            if (disposed) { return; }
            if (!context) {
                log('[swift-extension] its API has no folder events: not watching for a second language server');
                return;
            }
            subscription = context.onDidChangeFolders(heard);
        } catch (error) {
            log(`[swift-extension] could not be asked for the folders it holds: ${reasonOf(error)}`);
        }
    })();

    return {
        dispose: (): void => {
            disposed = true;
            subscription?.dispose();
            subscription = undefined;
        }
    };
}

/** `inMemory` is asked when the answer comes: the notice can stay open after the mode has gone back to the generated package. */
async function offerChoices(state: vscode.Memento, log: (message: string) => void, inMemory: () => boolean, rootPackage: boolean): Promise<void> {
    try {
        const choice = await vscode.window.showInformationMessage(rootPackage ? NOTICE + NOTICE_FOR_ROOT_PACKAGE : NOTICE, TURN_OFF, SHOW_EXTENSION, KEEP_BOTH);
        if (choice === TURN_OFF) {
            if (!inMemory()) {
                // The mode went back to the generated package meanwhile, whose language server is the one this turns off.
                log("[swift-extension] the in-memory mode has ended since the notice was shown: the Swift extension's language server is left on");
                return;
            }
            try {
                await vscode.workspace.getConfiguration(SERVER_SECTION).update(SERVER_OFF, true, vscode.ConfigurationTarget.Workspace);
            } catch (error) {
                log(`[swift-extension] could not write ${SERVER_SECTION}.${SERVER_OFF}: ${reasonOf(error)}`);
                void vscode.window.showWarningMessage(`VSXcode could not turn the Swift extension's language server off for this workspace. ${reasonOf(error)}`);
                return;
            }
            // Only once it is written: the mark is what lets package mode remove the entry.
            await state.update(TURNED_OFF_KEY, true);
            log(`[swift-extension] wrote ${SERVER_SECTION}.${SERVER_OFF} to the workspace settings: the Swift extension's language server is off here`);
        } else if (choice === SHOW_EXTENSION) {
            // Its page offers Disable (Workspace); VS Code has no command for that.
            await vscode.commands.executeCommand('extension.open', SWIFT_EXTENSION_ID);
        } else if (choice === KEEP_BOTH) {
            await state.update(KEEP_BOTH_KEY, true);
            log('[swift-extension] both language servers are kept in this workspace, which is not asked again');
        }
    } catch (error) {
        log(`[swift-extension] the choice could not be carried out: ${reasonOf(error)}`);
    }
}

let serverOffNoted = false;
/** Once per window: package mode has no language server while the Swift extension's is off by a setting that isn't VSXcode's. */
function noteServerOff(log: (message: string) => void): void {
    if (serverOffNoted) { return; }
    serverOffNoted = true;
    log(`[sourcekit-lsp] ${SERVER_SECTION}.${SERVER_OFF} is on and VSXcode did not write it: the Swift extension's language server stays off, so the generated package has none`);
}

/**
 * Removes the entry VSXcode wrote in in-memory mode, only with its mark set and the workspace value still `true`. True
 * when that turned the server back on: it then starts with the arguments as they are, so the caller writes them first.
 */
export async function restoreSwiftExtensionServer(state: vscode.Memento, log: (message: string) => void): Promise<boolean> {
    const configuration = vscode.workspace.getConfiguration(SERVER_SECTION);
    const off = configuration.get<boolean>(SERVER_OFF) === true;
    if (state.get<boolean>(TURNED_OFF_KEY) !== true) {
        if (off) { noteServerOff(log); }
        return false;
    }
    if (configuration.inspect<unknown>(SERVER_OFF)?.workspaceValue !== true) {
        // Changed or removed since: the value is the user's now.
        await state.update(TURNED_OFF_KEY, undefined);
        if (off) { noteServerOff(log); }
        return false;
    }
    try {
        await configuration.update(SERVER_OFF, undefined, vscode.ConfigurationTarget.Workspace);
    } catch (error) {
        // The mark stays, so the next pass tries again.
        log(`[sourcekit-lsp] could not remove ${SERVER_SECTION}.${SERVER_OFF}, which VSXcode wrote here: ${reasonOf(error)}; the Swift extension's language server stays off`);
        return false;
    }
    await state.update(TURNED_OFF_KEY, undefined);
    log(`[sourcekit-lsp] removed ${SERVER_SECTION}.${SERVER_OFF}, which VSXcode wrote here in in-memory mode: the generated package needs the Swift extension's language server`);
    return off;
}
