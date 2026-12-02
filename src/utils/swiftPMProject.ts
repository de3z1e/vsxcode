import * as fs from 'fs';
import { promises as fsp } from 'fs';
import * as path from 'path';

import { usesSwiftPMObjectIds } from '../parsers/project';
import { OWN_SERVER_SUPPORT, type LanguageMode } from './languageMode';
import { PROJECT_FILE_NAMES, projectBundleNames } from './projectFile';

// No vscode import: the dialog and the capabilities are passed in.

/** How the user wants a SwiftPM-generated project handled: managed fully, or left as a SwiftPM package. */
export type SwiftPMProjectChoice = 'full' | 'keep';

/** What a decision came to; `not-swiftpm` projects are managed as before, without asking. */
export type SwiftPMProjectOutcome = SwiftPMProjectChoice | 'dismissed' | 'not-swiftpm';

/** Workspace-state key holding the choice per project file (`Name.xcodeproj`). */
export const SWIFTPM_PROJECT_CHOICES_KEY = 'swiftPMProjectChoices';

/**
 * Workspace-state key holding the project files chosen to use fully from memory, with only that mode's files backed up.
 * Kept apart from the choices above so a package-mode window, or an older version, asks before replacing the manifest.
 */
export const SWIFTPM_PROJECTS_FROM_MEMORY_KEY = 'swiftPMProjectsFromMemory';

/** A file VSXcode would change, with the backup it would get. */
export interface BackupEntry {
    file: string;
    backup: string;
}

export interface SwiftPMProjectPrompt {
    projectFile: string;
    /** The mode whose files the question is about. */
    mode: LanguageMode;
    /** The files that exist, each with its next free backup name. */
    entries: BackupEntry[];
}

/** The part of a vscode.Memento the decisions need. */
export interface ChoiceStore {
    get<T>(key: string, defaultValue: T): T;
    update(key: string, value: unknown): PromiseLike<void>;
}

export interface SwiftPMProjectsOptions {
    projectRoot: string;
    store: ChoiceStore;
    /** The file VS Code writes workspace settings to: `.vscode/settings.json`, or the open `.code-workspace` file. */
    workspaceSettingsFile(): string;
    /** Whether the Swift extension is there: in in-memory mode VSXcode then writes its entries into the workspace's settings. */
    swiftExtensionThere?(): boolean;
    /** Shows the choice; resolves to the chosen option, or undefined when the dialog is dismissed. */
    ask(prompt: SwiftPMProjectPrompt): PromiseLike<SwiftPMProjectChoice | undefined>;
    log(message: string): void;
}

export interface SwiftPMProjectDecision {
    outcome: SwiftPMProjectOutcome;
    /** Backups written for `full`, in the order of `filesVSXcodeChanges`. */
    backups: string[];
}

/**
 * The files VSXcode may change in a workspace by itself, limited to those that exist; the project's is whichever
 * definition file it holds. Only package mode generates `Package.swift` and writes SourceKit-LSP settings; in in-memory
 * mode the workspace's settings get the entries that keep the Swift extension off the packages, where it is there.
 */
export function filesVSXcodeChanges(projectRoot: string, projectFile: string, workspaceSettingsFile: string, mode: LanguageMode, swiftExtensionThere = false): string[] {
    return [
        ...(mode === 'package' ? [path.join(projectRoot, 'Package.swift'), workspaceSettingsFile] : swiftExtensionThere ? [workspaceSettingsFile] : []),
        path.join(projectRoot, '.vscode', '.swift-format'),
        ...Object.values(PROJECT_FILE_NAMES).map((name) => path.join(projectRoot, projectFile, name))
    ].filter((file) => fs.existsSync(file));
}

const backupName = (file: string, attempt: number): string => (attempt === 1 ? `${file}_backup` : `${file}_backup-${attempt}`);

/** The first backup name beside `file` that isn't taken: `<file>_backup`, then `<file>_backup-2`, `-3` and so on. */
export function nextBackupPath(file: string): string {
    for (let attempt = 1; ; attempt++) {
        const candidate = backupName(file, attempt);
        if (!fs.existsSync(candidate)) { return candidate; }
    }
}

/** Copies `file` to its first free backup name and returns that path; an existing file is never replaced. */
export async function backUpFile(file: string): Promise<string> {
    for (let attempt = 1; ; attempt++) {
        const candidate = backupName(file, attempt);
        try {
            await fsp.copyFile(file, candidate, fs.constants.COPYFILE_EXCL);
            return candidate;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') { throw error; }
        }
    }
}

export interface SwiftPMProjects {
    /**
     * Whether VSXcode may manage `projectFile`. A remembered choice is used as is unless `askEvenIfChosen`; otherwise the
     * user is asked, and `full` backs up every file VSXcode would change in that mode before the choice is recorded.
     * `mode` is asked for only when the remembered choice doesn't settle it, so a workspace kept as a package never
     * needs it. `full` given for the in-memory mode's files is remembered for that mode alone.
     */
    decide(projectFile: string, askEvenIfChosen: boolean, mode: () => Promise<LanguageMode>): Promise<SwiftPMProjectDecision>;
}

/** Whether SwiftPM generated a bundle, by either definition file's ids (mid format switch both exist); sync so callers act with nothing awaited between. */
export function generatedBySwiftPM(bundlePath: string): boolean {
    for (const name of Object.values(PROJECT_FILE_NAMES)) {
        let text: string;
        try {
            text = fs.readFileSync(path.join(bundlePath, name), 'utf8');
        } catch {
            continue; // Absent or unreadable.
        }
        if (usesSwiftPMObjectIds(text)) {
            return true;
        }
    }
    return false;
}

/** The bundles in a folder a Swift package owns, by their ids or a stored `full`/`keep` choice; beside one, the root's package files are its. */
export function swiftPMOwnedProjects(projectRoot: string, choices: Readonly<Record<string, string>>): string[] {
    return projectBundleNames(projectRoot).filter((name) =>
        choices[name] === 'full' || choices[name] === 'keep' || generatedBySwiftPM(path.join(projectRoot, name)));
}

export function createSwiftPMProjects(options: SwiftPMProjectsOptions): SwiftPMProjects {
    const { projectRoot, store, log } = options;

    return {
        async decide(projectFile, askEvenIfChosen, mode) {
            if (!generatedBySwiftPM(path.join(projectRoot, projectFile))) {
                return { outcome: 'not-swiftpm', backups: [] };
            }

            const stored = store.get<Record<string, SwiftPMProjectChoice>>(SWIFTPM_PROJECT_CHOICES_KEY, {})[projectFile];
            if (stored && !askEvenIfChosen) {
                return { outcome: stored, backups: [] };
            }

            const asked = await mode();
            const fromMemory = (): Record<string, boolean> => store.get<Record<string, boolean>>(SWIFTPM_PROJECTS_FROM_MEMORY_KEY, {});
            if (!askEvenIfChosen && asked === 'in-memory' && fromMemory()[projectFile]) {
                return { outcome: 'full', backups: [] };
            }

            const listed = filesVSXcodeChanges(projectRoot, projectFile, options.workspaceSettingsFile(), asked, options.swiftExtensionThere?.() ?? false);
            const choice = await options.ask({
                projectFile,
                mode: asked,
                entries: listed.map((file) => ({ file, backup: nextBackupPath(file) }))
            });
            if (choice !== 'full' && choice !== 'keep') {
                log(`[swiftpm] ${projectFile}: dialog dismissed, workspace left unchanged`);
                return { outcome: 'dismissed', backups: [] };
            }

            const backups: string[] = [];
            if (choice === 'full') {
                // Listed again: the dialog can stay open while files come and go.
                for (const file of filesVSXcodeChanges(projectRoot, projectFile, options.workspaceSettingsFile(), asked, options.swiftExtensionThere?.() ?? false)) {
                    backups.push(await backUpFile(file));
                }
            }
            // Re-read before writing, since another window on this workspace may have recorded a choice meanwhile.
            const latest = store.get<Record<string, SwiftPMProjectChoice>>(SWIFTPM_PROJECT_CHOICES_KEY, {});
            const { [projectFile]: wasFromMemory, ...othersFromMemory } = fromMemory();
            if (choice === 'full' && asked === 'in-memory') {
                // Only this mode's files were backed up: remembered for it alone, and a `keep` no longer holds.
                await store.update(SWIFTPM_PROJECTS_FROM_MEMORY_KEY, { ...othersFromMemory, [projectFile]: true });
                if (latest[projectFile]) {
                    const { [projectFile]: _dropped, ...others } = latest;
                    await store.update(SWIFTPM_PROJECT_CHOICES_KEY, others);
                }
            } else {
                await store.update(SWIFTPM_PROJECT_CHOICES_KEY, { ...latest, [projectFile]: choice });
                if (wasFromMemory) {
                    await store.update(SWIFTPM_PROJECTS_FROM_MEMORY_KEY, othersFromMemory);
                }
            }
            const how = asked === 'in-memory' ? `managing fully, with ${OWN_SERVER_SUPPORT}` : 'managing fully';
            log(`[swiftpm] ${projectFile}: ${choice === 'full' ? `${how}, ${backups.length} backup(s) written` : 'kept as a SwiftPM package'}`);
            return { outcome: choice, backups };
        }
    };
}
