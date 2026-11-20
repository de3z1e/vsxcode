// No vscode import: scripts/language-support-check.js runs this in plain Node.
import * as path from 'path';

// The Swift extension matches `micromatch.contains(path, pattern, { contains: true })`: `**/Kit` would also match
// `Kitchen`, while `**/Kit/**` matches the folder by whole segments (measured, micromatch 4.0.8, Swift extension 2.18).

/** The Swift extension: package mode's language server is its SourceKit-LSP, and in in-memory mode a second one beside VSXcode's. */
export const SWIFT_EXTENSION_ID = 'swiftlang.swift-vscode';
export const EXCLUSIONS_SECTION = 'swift';
export const EXCLUSIONS_KEY = 'excludePathsFromActivation';
/** Workspace state: the entries VSXcode wrote here, so that it removes only those, and only while they are as it wrote them. */
export const EXCLUSIONS_STATE_KEY = 'swiftExtensionExclusions';

/** The entry for a package folder given relative to the workspace folder. */
export function entryFor(relativeFolder: string): string {
    return `**/${relativeFolder.split(path.sep).join('/')}/**`;
}

/** A character the Swift extension's matcher reads as a glob, for which no entry is written. */
export function hasGlobCharacter(relativeFolder: string): boolean {
    return /[*?[\]{}()!+@\\]/.test(relativeFolder.split(path.sep).join('/'));
}

/** Whether the folder's segments stand in a row in the workspace folder's own path, so its entry would exclude the whole workspace. */
export function matchesOwnPath(workspaceFolder: string, relativeFolder: string): boolean {
    const own = path.resolve(workspaceFolder).split(path.sep).filter((part) => part !== '');
    const segments = relativeFolder.split(/[\\/]/).filter((part) => part !== '');
    if (segments.length === 0) { return true; }
    for (let start = 0; start + segments.length <= own.length; start += 1) {
        if (segments.every((segment, index) => own[start + index] === segment)) { return true; }
    }
    return false;
}

/** The package folders an entry may be written for, and those left out with why. */
export function wantedEntries(workspaceFolder: string, relativeFolders: readonly string[]): { entries: string[]; leftOut: Array<{ folder: string; why: string }> } {
    const entries = new Set<string>();
    const leftOut: Array<{ folder: string; why: string }> = [];
    for (const folder of relativeFolders) {
        if (folder === '' || folder === '.') { continue; }
        if (hasGlobCharacter(folder)) {
            leftOut.push({ folder, why: 'its path holds a character the Swift extension reads as a glob' });
        } else if (matchesOwnPath(workspaceFolder, folder)) {
            leftOut.push({ folder, why: "its entry would match the workspace folder's own path, and the Swift extension would then serve nothing here" });
        } else {
            entries.add(entryFor(folder));
        }
    }
    return { entries: [...entries].sort(), leftOut };
}

/** What a write is to make of the setting, and what VSXcode then remembers to have written. */
export interface ExclusionsPlan {
    /** The workspace's value to write, or undefined to remove it; only meaningful where `changed`. */
    next: Record<string, unknown> | undefined;
    changed: boolean;
    /** The entries VSXcode wrote, once `next` is written. */
    remembered: string[];
    added: string[];
    removed: string[];
}

/** The workspace's value as an object of entries, or undefined where it is none (absent, or not an object). */
function entriesOf(value: unknown): Record<string, unknown> | undefined {
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/**
 * Leaves the user's entries, and VSXcode's whose value is no longer `true` (no longer counted as VSXcode's), in place;
 * VSXcode's follow sorted so every clone with the same packages writes the same text. A non-object value is left alone.
 */
export function planExclusions(current: unknown, remembered: readonly string[], wanted: readonly string[]): ExclusionsPlan {
    if (current !== undefined && entriesOf(current) === undefined) {
        return { next: undefined, changed: false, remembered: [], added: [], removed: [] };
    }
    const value = { ...(entriesOf(current) ?? {}) };
    const mine = new Set(remembered.filter((entry) => value[entry] === true));
    const removed: string[] = [];
    for (const entry of [...mine]) {
        if (!wanted.includes(entry)) {
            delete value[entry];
            mine.delete(entry);
            removed.push(entry);
        }
    }
    const added: string[] = [];
    for (const entry of [...wanted].sort()) {
        if (!(entry in value)) {
            value[entry] = true;
            mine.add(entry);
            added.push(entry);
        }
    }
    const ordered: Record<string, unknown> = {};
    for (const [entry, setting] of Object.entries(value)) {
        if (!mine.has(entry)) { ordered[entry] = setting; }
    }
    for (const entry of [...mine].sort()) { ordered[entry] = true; }
    const next = Object.keys(ordered).length > 0 ? ordered : undefined;
    return { next, changed: added.length > 0 || removed.length > 0, remembered: [...mine].sort(), added, removed };
}

/** The plan that takes every entry VSXcode wrote out again. */
export function planRemoval(current: unknown, remembered: readonly string[]): ExclusionsPlan {
    return planExclusions(current, remembered, []);
}
