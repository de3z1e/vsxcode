import * as crypto from 'crypto';

import {
    buildFilesFor,
    displayName,
    locateDictionary,
    locateDictionaryKey,
    locateKey,
    locateList,
    locateListEntry,
    locateObject,
    locateObjects,
    locateObjectsClose,
    ownersOf,
    phasesOf,
    readProject,
    stringList,
    stringValue
} from '../parsers/projectIndex';
import type { ListEntryLocation, ProjectIndex } from '../parsers/projectIndex';
import { VERSION_GROUP_SECTION_BEGIN, VERSION_GROUP_SECTION_END } from '../parsers/versionGroups';
import { isXcprojText } from '../parsers/xcprojIndex';

// ── ID Generation ────────────────────────────────────────

export function collectExistingIds(pbxContents: string): Set<string> {
    const ids = new Set<string>();
    const idRegex = /\b([A-F0-9]{24})\b/g;
    let match: RegExpExecArray | null;
    while ((match = idRegex.exec(pbxContents)) !== null) {
        ids.add(match[1]);
    }
    return ids;
}

export function generateUniqueId(existingIds: Set<string>): string {
    let id: string;
    do {
        id = crypto.randomBytes(12).toString('hex').toUpperCase();
    } while (existingIds.has(id));
    return id;
}

// ── Helpers ──────────────────────────────────────────────

function needsQuoting(value: string): boolean {
    return value.length === 0 || /[^A-Za-z0-9._]/.test(value);
}

function escapeOpenStepString(value: string): string {
    return value
        .replace(/\\/g, '\\\\')
        .replace(/"/g, '\\"')
        .replace(/\n/g, '\\n')
        .replace(/\r/g, '\\r')
        .replace(/\t/g, '\\t');
}

function formatPbxValue(value: string): string {
    return needsQuoting(value) ? `"${escapeOpenStepString(value)}"` : value;
}

function formatPath(fileName: string): string {
    return needsQuoting(fileName) ? `"${fileName}"` : fileName;
}

/** An object id as written in the file: quoted when it needs it, as a path is. */
const formatId = formatPath;

/** A run of edits on one read of the project: the text as it changes, and what was read from the input. */
export interface ProjectEdit {
    format: 'pbxproj';
    contents: string;
    /** Read once, on the input; offsets always come from `contents`. */
    index: ProjectIndex;
    /** Whether the file uses section markers, in which case comments are written. */
    commented: boolean;
    /** Display names of objects inserted during the run, which the index doesn't know. */
    insertedNames: Map<string, string>;
    /** Groups created during the run, by `<parent id>/<folder name>`. */
    createdGroups: Map<string, string>;
}

const SECTION_MARKER = /^\/\* Begin [A-Za-z]+ section \*\//m;

/** Starts a run of edits; null when the text can't be read or is a JSON project file, which writers then leave unchanged. */
export function beginProjectEdit(pbxContents: string): ProjectEdit | null {
    const index = readProject(pbxContents);
    if (typeof index === 'string' || index.format === 'xcproj') { return null; }
    return {
        format: 'pbxproj',
        contents: pbxContents,
        index,
        commented: SECTION_MARKER.test(pbxContents),
        insertedNames: new Map(),
        createdGroups: new Map()
    };
}

function comment(edit: ProjectEdit, text: string): string {
    return edit.commented ? ` /* ${text} */` : '';
}

function splice(edit: ProjectEdit, start: number, end: number, insert: string): void {
    edit.contents = edit.contents.slice(0, start) + insert + edit.contents.slice(end);
}

/** `offset` moved back over the spaces and tabs before it, when only those precede it on its line. */
function lineStartIfBlank(contents: string, offset: number): number {
    let start = offset;
    while (start > 0 && (contents[start - 1] === ' ' || contents[start - 1] === '\t')) { start--; }
    return start === 0 || contents[start - 1] === '\n' ? start : offset;
}

/** The spaces and tabs at `start`, the indentation of the line it begins. */
function indentAt(contents: string, start: number): string {
    let end = start;
    while (contents[end] === ' ' || contents[end] === '\t') { end++; }
    return contents.slice(start, end);
}

interface Section {
    /** Offset of the `/* Begin … *\/` marker. */
    beginIndex: number;
    /** Offset of the `/* End … *\/` marker, where the section's entries stop. */
    bodyEnd: number;
}

function findSection(contents: string, isa: string): Section | null {
    const beginIndex = contents.indexOf(`/* Begin ${isa} section */`);
    if (beginIndex === -1) { return null; }
    const bodyEnd = contents.indexOf(`/* End ${isa} section */`, beginIndex);
    return bodyEnd === -1 ? null : { beginIndex, bodyEnd };
}

/** Indentation of the entries in `isa`'s section; of any entry when the file has no such section; else two tabs. */
function objectIndent(contents: string, isa: string): string {
    const entries = locateObjects(contents);
    const section = findSection(contents, isa);
    const sample = section
        ? entries.find(({ location }) => location.startIndex > section.beginIndex && location.startIndex < section.bodyEnd)
        : entries[0];
    return sample ? indentAt(contents, sample.location.startIndex) : '\t\t';
}

/** Offset just past the last `/* End <isa> section *\/` line, where a section that sorts last belongs. */
function findLastSectionEnd(pbxContents: string): number {
    const markerRegex = /^\/\* End [A-Za-z]+ section \*\/[ \t]*\r?\n/gm;
    let insertAt = -1;
    let match: RegExpExecArray | null;
    while ((match = markerRegex.exec(pbxContents)) !== null) {
        insertAt = match.index + match[0].length;
    }
    return insertAt;
}

/** In its isa's section by id order; else a new section in isa order, in Xcode's blank-line layout; else before `objects` closes. */
function insertObject(edit: ProjectEdit, isa: string, id: string, entry: string): void {
    const contents = edit.contents;
    const section = findSection(contents, isa);
    if (section) {
        // The section's entries as the text holds them now, so earlier edits in this run are accounted for.
        const next = locateObjects(contents).find(({ id: other, location }) =>
            location.startIndex > section.beginIndex && location.startIndex < section.bodyEnd && other > id);
        const at = next ? next.location.startIndex : section.bodyEnd;
        splice(edit, at, at, entry);
        return;
    }
    if (edit.commented) {
        const following = [...contents.matchAll(/^\/\* Begin ([A-Za-z]+) section \*\/[ \t]*\r?\n/gm)]
            .find((match) => match[1] > isa);
        if (following?.index !== undefined) {
            splice(edit, following.index, following.index, `/* Begin ${isa} section */\n${entry}/* End ${isa} section */\n\n`);
            return;
        }
        const lastEnd = findLastSectionEnd(contents);
        if (lastEnd !== -1) {
            splice(edit, lastEnd, lastEnd, `\n/* Begin ${isa} section */\n${entry}/* End ${isa} section */\n`);
            return;
        }
    }
    const close = locateObjectsClose(contents);
    if (close === undefined) { return; }
    const at = lineStartIfBlank(contents, close);
    splice(edit, at, at, entry);
}

/** Removes an object definition, whole. */
function removeObject(edit: ProjectEdit, id: string): void {
    const location = locateObject(edit.contents, id);
    if (location) { splice(edit, location.startIndex, location.endIndex, ''); }
}

/** Sets an object's top-level `key` to `value`, as written; an absent key goes before the object's closing brace. */
function setKey(edit: ProjectEdit, ownerId: string, key: string, value: string): void {
    const existing = locateKey(edit.contents, ownerId, key);
    if (existing) {
        splice(edit, existing.valueStart, existing.valueEnd, value);
        return;
    }
    const location = locateObject(edit.contents, ownerId);
    if (!location) { return; }
    const close = edit.contents.lastIndexOf('}', location.endIndex);
    const closeLine = lineStartIfBlank(edit.contents, close);
    if (closeLine !== close) {
        splice(edit, closeLine, closeLine, `${indentAt(edit.contents, location.startIndex)}\t${key} = ${value};\n`);
    } else {
        splice(edit, close, close, `${key} = ${value}; `);
    }
}

/** Removes an object's top-level `key`, when present. */
function removeKey(edit: ProjectEdit, ownerId: string, key: string): void {
    const location = locateKey(edit.contents, ownerId, key);
    if (location) { splice(edit, location.startIndex, location.endIndex, ''); }
}

/** Comparable-entry filter matching the .swift children `addToGroup` sorts among by default. */
function isSwiftEntry(name: string): boolean {
    return name.endsWith('.swift') || name.includes('.swift ');
}

/** Comparable-entry filter that sorts among every named child, the way Xcode orders a group. */
export function anyEntry(): boolean {
    return true;
}

/** With `comparable`, sorts case-insensitively by display name among accepted, named entries; otherwise, or when none are, appends. */
function insertListEntry(
    edit: ProjectEdit,
    ownerId: string,
    key: string,
    entryId: string,
    entryComment: string,
    name: string,
    comparable: ((name: string) => boolean) | null
): void {
    const list = locateList(edit.contents, ownerId, key);
    if (!list) { return; }

    let at: number | undefined;
    if (comparable) {
        let lastBefore: ListEntryLocation | undefined;
        for (const entry of list.entries) {
            const entryName = edit.insertedNames.get(entry.id) ?? displayName(edit.index.object(entry.id));
            if (entryName === '' || !comparable(entryName)) { continue; }
            if (entryName.localeCompare(name, undefined, { sensitivity: 'base' }) > 0) {
                at = entry.startIndex;
                break;
            }
            lastBefore = entry;
        }
        if (at === undefined && lastBefore) { at = lastBefore.endIndex; }
    }

    const text = `${formatId(entryId)}${comment(edit, entryComment)}`;
    if (list.multiLine) {
        const indent = list.entries.length > 0 ? indentAt(edit.contents, list.entries[0].startIndex) : '\t\t\t\t';
        const position = at ?? lineStartIfBlank(edit.contents, list.closeIndex);
        splice(edit, position, position, `${indent}${text},\n`);
    } else {
        const position = at ?? list.closeIndex;
        splice(edit, position, position, `${text}, `);
    }
}

type ListKey = 'children' | 'files';

/** Removes `id` from every `children` list, or every build phase's `files` list, that holds it per the input's index. */
function removeFromLists(edit: ProjectEdit, id: string, key: ListKey): void {
    const owners = key === 'files'
        ? phasesOf(edit.index, id)
        : edit.index.ids.filter((ownerId) => stringList(edit.index.objects[ownerId].children).includes(id));
    for (const ownerId of owners) {
        // Once per listing, in case a list names the id more than once.
        const listings = stringList(edit.index.objects[ownerId][key]).filter((entryId) => entryId === id).length;
        for (let removed = 0; removed < listings; removed++) {
            const entry = locateListEntry(edit.contents, ownerId, key, id);
            if (!entry) { break; }
            splice(edit, entry.startIndex, entry.endIndex, '');
        }
    }
}

// ── Adding a File ────────────────────────────────────────

function addFileReferenceTo(edit: ProjectEdit, fileRefId: string, fileName: string, lastKnownFileType: string): void {
    const indent = objectIndent(edit.contents, 'PBXFileReference');
    const entry = `${indent}${formatId(fileRefId)}${comment(edit, fileName)} = {isa = PBXFileReference; lastKnownFileType = ${lastKnownFileType}; path = ${formatPath(fileName)}; sourceTree = "<group>"; };\n`;
    insertObject(edit, 'PBXFileReference', fileRefId, entry);
    edit.insertedNames.set(fileRefId, fileName);
}

function addBuildFileTo(edit: ProjectEdit, buildFileId: string, fileRefId: string, fileName: string): void {
    const indent = objectIndent(edit.contents, 'PBXBuildFile');
    const entry = `${indent}${formatId(buildFileId)}${comment(edit, `${fileName} in Sources`)} = {isa = PBXBuildFile; fileRef = ${formatId(fileRefId)}${comment(edit, fileName)}; };\n`;
    insertObject(edit, 'PBXBuildFile', buildFileId, entry);
}

export function addFileReference(
    pbxContents: string,
    fileRefId: string,
    fileName: string,
    lastKnownFileType: string = 'sourcecode.swift'
): string {
    const edit = beginProjectEdit(pbxContents);
    if (!edit) { return pbxContents; }
    addFileReferenceTo(edit, fileRefId, fileName, lastKnownFileType);
    return edit.contents;
}

export function addBuildFile(
    pbxContents: string,
    buildFileId: string,
    fileRefId: string,
    fileName: string
): string {
    const edit = beginProjectEdit(pbxContents);
    if (!edit) { return pbxContents; }
    addBuildFileTo(edit, buildFileId, fileRefId, fileName);
    return edit.contents;
}

export function addToGroup(
    pbxContents: string,
    groupId: string,
    fileRefId: string,
    fileName: string,
    comparable: (name: string) => boolean = isSwiftEntry
): string {
    const edit = beginProjectEdit(pbxContents);
    if (!edit) { return pbxContents; }
    insertListEntry(edit, groupId, 'children', fileRefId, fileName, fileName, comparable);
    return edit.contents;
}

export function addToSourcesBuildPhase(
    pbxContents: string,
    sourcesBuildPhaseId: string,
    buildFileId: string,
    fileName: string
): string {
    const edit = beginProjectEdit(pbxContents);
    if (!edit) { return pbxContents; }
    insertListEntry(edit, sourcesBuildPhaseId, 'files', buildFileId, `${fileName} in Sources`, fileName, null);
    return edit.contents;
}

export function addSwiftFileToPbxproj(
    pbxContents: string,
    fileName: string,
    groupId: string,
    sourcesBuildPhaseId: string
): string {
    const edit = beginProjectEdit(pbxContents);
    if (!edit) { return pbxContents; }
    addSwiftFile(edit, fileName, groupId, sourcesBuildPhaseId);
    return edit.contents;
}

/** Registers a Swift file in a group and a Sources phase; returns the new file reference's id. */
export function addSwiftFile(edit: ProjectEdit, fileName: string, groupId: string, sourcesBuildPhaseId: string): string {
    const existingIds = collectExistingIds(edit.contents);
    const buildFileId = generateUniqueId(existingIds);
    existingIds.add(buildFileId);
    const fileRefId = generateUniqueId(existingIds);

    addBuildFileTo(edit, buildFileId, fileRefId, fileName);
    addFileReferenceTo(edit, fileRefId, fileName, 'sourcecode.swift');
    insertListEntry(edit, groupId, 'children', fileRefId, fileName, fileName, isSwiftEntry);
    insertListEntry(edit, sourcesBuildPhaseId, 'files', buildFileId, `${fileName} in Sources`, fileName, null);
    return fileRefId;
}

// ── Moving a File ────────────────────────────────────────

interface CommentText {
    /** Where the comment's trimmed text starts. */
    start: number;
    /** Just past that text. */
    end: number;
    text: string;
}

/** Just past the token at `offset`, after any spaces or tabs: a quoted string, or a bare value ending where the index's tokenizer ends one. */
function tokenEnd(contents: string, offset: number): number {
    let position = offset;
    while (contents[position] === ' ' || contents[position] === '\t') { position++; }
    if (contents[position] === '"') {
        for (position++; position < contents.length && contents[position] !== '"'; position++) {
            if (contents[position] === '\\') { position++; }
        }
        return position + 1;
    }
    while (position < contents.length && !/[\s{}()=;,"]/.test(contents[position])) { position++; }
    return position;
}

/** The trimmed text of the `/* … *\/` comment right after `offset`, with only spaces or tabs between; undefined when none follows. */
function commentAfter(contents: string, offset: number): CommentText | undefined {
    let position = offset;
    while (contents[position] === ' ' || contents[position] === '\t') { position++; }
    if (!contents.startsWith('/*', position)) { return undefined; }
    const close = contents.indexOf('*/', position + 2);
    if (close === -1) { return undefined; }
    const inner = contents.slice(position + 2, close);
    const text = inner.trim();
    const start = position + 2 + inner.indexOf(text);
    return { start, end: start + text.length, text };
}

/** The comments on the current text that show an element's display name `from`, each with `to` in its place: after its id in its definition and in each `children` entry, and for its build files after their ids (`from in …`) and `fileRef` values. Only a comment whose whole text matches changes. */
function commentChanges(edit: ProjectEdit, id: string, from: string, to: string): CommentText[] {
    if (!edit.commented || from === '' || from === to) { return []; }
    const contents = edit.contents;
    const changes: CommentText[] = [];
    const afterId = (offset: number | undefined): CommentText | undefined =>
        offset === undefined ? undefined : commentAfter(contents, tokenEnd(contents, offset));
    const name = (comment: CommentText | undefined): void => {
        if (comment?.text === from) { changes.push({ ...comment, text: to }); }
    };
    const inPhase = (comment: CommentText | undefined): void => {
        if (comment?.text.startsWith(`${from} in `)) { changes.push({ ...comment, text: `${to}${comment.text.slice(from.length)}` }); }
    };

    name(afterId(locateObject(contents, id)?.startIndex));
    for (const ownerId of ownersOf(edit.index, id)) {
        name(afterId(locateListEntry(contents, ownerId, 'children', id)?.startIndex));
    }
    for (const buildFileId of buildFilesFor(edit.index, id)) {
        inPhase(afterId(locateObject(contents, buildFileId)?.startIndex));
        const fileRef = locateKey(contents, buildFileId, 'fileRef');
        name(fileRef ? commentAfter(contents, fileRef.valueEnd) : undefined);
        for (const phaseId of phasesOf(edit.index, buildFileId)) {
            inPhase(afterId(locateListEntry(contents, phaseId, 'files', buildFileId)?.startIndex));
        }
    }
    return changes;
}

/** Applies text changes located on one text, from the end so earlier offsets stay valid, each start once. */
function applyTextChanges(edit: ProjectEdit, changes: CommentText[]): void {
    const ordered = changes.sort((a, b) => b.start - a.start).filter((change, position, all) => position === 0 || all[position - 1].start !== change.start);
    for (const change of ordered) {
        splice(edit, change.start, change.end, change.text);
    }
}

/** Rewrites the comments showing an element's display name, in commented files; only a comment whose whole text is `from`, or `from in …`, changes. */
function renameComments(edit: ProjectEdit, id: string, from: string, to: string): void {
    applyTextChanges(edit, commentChanges(edit, id, from, to));
}

/** A new `path`, and `name` when it changes, for one element. */
export interface ElementPathChange {
    id: string;
    path: string;
    name?: string;
}

/** Sets many elements' `path` (and given `name`) values in one pass over the text, with comments following changed display names; absent keys are left alone. */
export function setElementPaths(edit: ProjectEdit, changes: readonly ElementPathChange[]): void {
    const contents = edit.contents;
    const spans: CommentText[] = [];
    for (const change of changes) {
        const object = edit.index.object(change.id);
        if (!object) { continue; }
        const pathKey = locateKey(contents, change.id, 'path');
        if (pathKey) { spans.push({ start: pathKey.valueStart, end: pathKey.valueEnd, text: formatPath(change.path) }); }
        if (change.name !== undefined) {
            const nameKey = locateKey(contents, change.id, 'name');
            if (nameKey) { spans.push({ start: nameKey.valueStart, end: nameKey.valueEnd, text: formatPath(change.name) }); }
        }
        const shown = change.name ?? stringValue(object.name) ?? change.path.split('/').pop() ?? '';
        spans.push(...commentChanges(edit, change.id, displayName(object), shown));
    }
    applyTextChanges(edit, spans);
}

/** Moves an element into a group: its child entry leaves every `children` list and joins `groupId` as `shownName`, sorted with `comparable`; `path` is set and the tree becomes `<group>`. */
export function moveElement(
    edit: ProjectEdit,
    id: string,
    groupId: string,
    elementPath: string,
    shownName: string,
    comparable: ((name: string) => boolean) | null
): void {
    removeFromLists(edit, id, 'children');
    insertListEntry(edit, groupId, 'children', id, shownName, shownName, comparable);
    setKey(edit, id, 'path', formatPath(elementPath));
    setKey(edit, id, 'sourceTree', formatPath('<group>'));
}

/** Moves a file reference into a group under a file name: `path` becomes it, a `name` repeating the old or new file name goes, comments follow; ids, build files and settings stay. */
export function rehomeSwiftFile(edit: ProjectEdit, fileReferenceId: string, groupId: string, fileName: string): void {
    const object = edit.index.object(fileReferenceId);
    const recordedName = stringValue(object?.name);
    const oldFileName = stringValue(object?.path)?.split('/').pop();
    const keepsName = recordedName !== undefined && recordedName !== fileName && recordedName !== oldFileName;
    const shownName = keepsName && recordedName !== undefined ? recordedName : fileName;
    renameComments(edit, fileReferenceId, displayName(object), shownName);
    if (recordedName !== undefined && !keepsName) { removeKey(edit, fileReferenceId, 'name'); }
    moveElement(edit, fileReferenceId, groupId, fileName, shownName, isSwiftEntry);
}

/** Renames a file reference in place: its `path`'s last component, a `name` repeating the old file name, and its comments; ids, build files, settings and group position stay. */
export function renameSwiftFile(edit: ProjectEdit, fileReferenceId: string, fileName: string): void {
    const object = edit.index.object(fileReferenceId);
    const ownPath = stringValue(object?.path);
    if (ownPath === undefined) { return; }
    const components = ownPath.split('/');
    const oldFileName = components[components.length - 1];
    components[components.length - 1] = fileName;
    const recordedName = stringValue(object?.name);
    const renamesName = recordedName === oldFileName;
    renameComments(edit, fileReferenceId, displayName(object), recordedName === undefined || renamesName ? fileName : recordedName);
    setKey(edit, fileReferenceId, 'path', formatPath(components.join('/')));
    if (renamesName) { setKey(edit, fileReferenceId, 'name', formatPath(fileName)); }
}

/** Replaces a file reference's `path`. */
export function setFileReferencePath(edit: ProjectEdit, fileReferenceId: string, newPath: string): void {
    setKey(edit, fileReferenceId, 'path', formatPath(newPath));
}

/** Creates nested groups for folders under a group, reusing any created earlier in the run; returns the deepest group's id. */
export function addGroupPath(edit: ProjectEdit, parentGroupId: string, folderNames: string[]): string {
    let parentId = parentGroupId;
    for (const name of folderNames) {
        const key = `${parentId}/${name}`;
        let groupId = edit.createdGroups.get(key);
        if (!groupId) {
            groupId = generateUniqueId(collectExistingIds(edit.contents));
            const indent = objectIndent(edit.contents, 'PBXGroup');
            const inner = `${indent}\t`;
            const entry = [
                `${indent}${formatId(groupId)}${comment(edit, name)} = {`,
                `${inner}isa = PBXGroup;`,
                `${inner}children = (`,
                `${inner});`,
                `${inner}path = ${formatPath(name)};`,
                `${inner}sourceTree = ${formatPath('<group>')};`,
                `${indent}};`
            ].join('\n') + '\n';
            insertObject(edit, 'PBXGroup', groupId, entry);
            edit.insertedNames.set(groupId, name);
            insertListEntry(edit, parentId, 'children', groupId, name, name, anyEntry);
            edit.createdGroups.set(key, groupId);
        }
        parentId = groupId;
    }
    return parentId;
}

// ── Finding entries for removal ──────────────────────────

/** The `path` of a PBXFileReference, for checking a recorded entry against disk. */
export function findFileReferencePath(
    pbxContents: string,
    fileRefId: string
): string | null {
    const index = readProject(pbxContents);
    return typeof index === 'string' ? null : stringValue(index.object(fileRefId)?.path) ?? null;
}

export function findBuildFileId(
    pbxContents: string,
    fileRefId: string
): string | null {
    const index = readProject(pbxContents);
    return typeof index === 'string' ? null : buildFilesFor(index, fileRefId)[0] ?? null;
}

// ── Removing a File ──────────────────────────────────────

export function removeFileReference(
    pbxContents: string,
    fileRefId: string
): string {
    const edit = beginProjectEdit(pbxContents);
    if (!edit) { return pbxContents; }
    removeObject(edit, fileRefId);
    return edit.contents;
}

export function removeBuildFile(
    pbxContents: string,
    buildFileId: string
): string {
    const edit = beginProjectEdit(pbxContents);
    if (!edit) { return pbxContents; }
    removeObject(edit, buildFileId);
    return edit.contents;
}

export function removeFromGroup(
    pbxContents: string,
    fileRefId: string
): string {
    const edit = beginProjectEdit(pbxContents);
    if (!edit) { return pbxContents; }
    removeFromLists(edit, fileRefId, 'children');
    return edit.contents;
}

export function removeFromSourcesBuildPhase(
    pbxContents: string,
    buildFileId: string
): string {
    const edit = beginProjectEdit(pbxContents);
    if (!edit) { return pbxContents; }
    removeFromLists(edit, buildFileId, 'files');
    return edit.contents;
}

export function updateBuildSetting(
    pbxContents: string,
    configId: string,
    key: string,
    value: string
): string {
    // pbxproj text only; isXcprojText runs no plutil, which readProject would on each successive call's new text.
    if (isXcprojText(pbxContents)) { return pbxContents; }
    const formattedValue = formatPbxValue(value);
    const existing = locateDictionaryKey(pbxContents, configId, 'buildSettings', key);
    if (existing) {
        return pbxContents.slice(0, existing.valueStart) + formattedValue + pbxContents.slice(existing.valueEnd);
    }

    const block = locateDictionary(pbxContents, configId, 'buildSettings');
    if (!block) { return pbxContents; }

    const settingsBlock = pbxContents.slice(block.openIndex, block.closeIndex);
    // Slice by index instead of String.replace so $$/$&/$1 in value are never expanded.
    const indentLine = settingsBlock.split('\n').find((line) => /^\s+[\w"]/.test(line)) || '';
    const indentMatch = /^([ \t]+)/.exec(indentLine);
    const indent = indentMatch ? indentMatch[1] : '\t\t\t\t';
    const newLine = `\n${indent}${formatPbxValue(key)} = ${formattedValue};`;
    const trailingMatch = /(\n)([ \t]*)$/.exec(settingsBlock);
    const newSettings = trailingMatch
        ? settingsBlock.slice(0, trailingMatch.index) + newLine + '\n' + trailingMatch[2]
        : settingsBlock + newLine + '\n';

    return pbxContents.slice(0, block.openIndex) + newSettings + pbxContents.slice(block.closeIndex);
}

/** Unregisters a file reference: every build file with its phase entries, every group child entry, and the reference. */
export function removeSwiftFile(edit: ProjectEdit, fileReferenceId: string): void {
    // A file compiled by several targets has one build file per target, so drain them all.
    for (const buildFileId of buildFilesFor(edit.index, fileReferenceId)) {
        removeFromLists(edit, buildFileId, 'files');
        removeObject(edit, buildFileId);
    }
    removeFromLists(edit, fileReferenceId, 'children');
    removeObject(edit, fileReferenceId);
}

// ── Core Data Models (XCVersionGroup) ────────────────────
// A `.xcdatamodeld` bundle goes in the Sources phase, not Resources, because momc compiles it.

const DATA_MODEL_VERSION_FILE_TYPE = 'wrapper.xcdatamodel';

export interface DataModelVersion {
    id: string;
    /** Version bundle name, e.g. "MyApp.xcdatamodel". */
    name: string;
}

function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// An empty section is invalid for Xcode to round-trip, so a removal takes the markers with the last entry.
const EMPTY_VERSION_GROUP_SECTION = new RegExp(
    `(?:(?<=\\n)\\r?\\n)?${escapeRegExp(VERSION_GROUP_SECTION_BEGIN)}[ \\t]*\\r?\\n` +
    `${escapeRegExp(VERSION_GROUP_SECTION_END)}[ \\t]*\\r?\\n`
);

function formatVersionGroupEntry(
    edit: ProjectEdit,
    versionGroupId: string,
    bundleName: string,
    versions: DataModelVersion[],
    currentVersionId: string | undefined,
    indent: string,
    name?: string,
    sourceTree: string = '<group>'
): string {
    const inner = indent + '\t';
    const child = inner + '\t';
    const lines = [
        `${indent}${formatId(versionGroupId)}${comment(edit, bundleName)} = {`,
        `${inner}isa = XCVersionGroup;`,
        `${inner}children = (`,
        ...versions.map((version) => `${child}${formatId(version.id)}${comment(edit, version.name)},`),
        `${inner});`
    ];

    const current = versions.find((version) => version.id === currentVersionId);
    if (current) {
        lines.push(`${inner}currentVersion = ${formatId(current.id)}${comment(edit, current.name)};`);
    }
    if (name !== undefined) {
        lines.push(`${inner}name = ${formatPath(name)};`);
    }
    lines.push(
        `${inner}path = ${formatPath(bundleName)};`,
        `${inner}sourceTree = ${formatPath(sourceTree)};`,
        `${inner}versionGroupType = ${DATA_MODEL_VERSION_FILE_TYPE};`,
        `${indent}};`
    );
    return lines.join('\n') + '\n';
}

function addVersionGroupTo(
    edit: ProjectEdit,
    versionGroupId: string,
    bundleName: string,
    versions: DataModelVersion[],
    currentVersionId: string | undefined
): void {
    // Indented like the file references, the section a new XCVersionGroup section's entries would match.
    const indent = objectIndent(edit.contents, 'PBXFileReference');
    insertObject(edit, 'XCVersionGroup', versionGroupId,
        formatVersionGroupEntry(edit, versionGroupId, bundleName, versions, currentVersionId, indent));
    edit.insertedNames.set(versionGroupId, bundleName);
}

/** Removes an XCVersionGroup entry, and its section markers once the last entry is gone. False when it isn't one. */
function removeVersionGroupFrom(edit: ProjectEdit, versionGroupId: string): boolean {
    if (edit.index.object(versionGroupId)?.isa !== 'XCVersionGroup') { return false; }
    const location = locateObject(edit.contents, versionGroupId);
    if (!location) { return false; }
    splice(edit, location.startIndex, location.endIndex, '');
    edit.contents = edit.contents.replace(EMPTY_VERSION_GROUP_SECTION, '');
    return true;
}

/** Insert an XCVersionGroup in ascending ID order, creating the section when the project has none. */
export function addVersionGroup(
    pbxContents: string,
    versionGroupId: string,
    bundleName: string,
    versions: DataModelVersion[],
    currentVersionId: string | undefined
): string {
    const edit = beginProjectEdit(pbxContents);
    if (!edit) { return pbxContents; }
    addVersionGroupTo(edit, versionGroupId, bundleName, versions, currentVersionId);
    return edit.contents;
}

/** Remove an XCVersionGroup entry, dropping the section markers once the last entry is gone. */
export function removeVersionGroup(pbxContents: string, versionGroupId: string): string {
    const edit = beginProjectEdit(pbxContents);
    if (!edit) { return pbxContents; }
    removeVersionGroupFrom(edit, versionGroupId);
    return edit.contents;
}

/** Rewrite an XCVersionGroup's versions in place, so its id, section position, and every target's PBXBuildFile, group child, and Sources entry survive. */
export function updateVersionGroupVersions(
    pbxContents: string,
    versionGroupId: string,
    versionNames: string[],
    currentVersionName: string | undefined
): string | null {
    if (versionNames.length === 0) { return null; }
    const edit = beginProjectEdit(pbxContents);
    const group = edit?.index.object(versionGroupId);
    if (!edit || group?.isa !== 'XCVersionGroup' || !locateObject(pbxContents, versionGroupId)) { return null; }

    for (const childId of stringList(group.children)) {
        removeObject(edit, childId);
    }

    const existingIds = collectExistingIds(edit.contents);
    const versions: DataModelVersion[] = versionNames.map((name) => {
        const id = generateUniqueId(existingIds);
        existingIds.add(id);
        return { id, name };
    });
    for (const version of versions) {
        addFileReferenceTo(edit, version.id, version.name, DATA_MODEL_VERSION_FILE_TYPE);
    }
    const current = versions.find((version) => version.name === currentVersionName) ?? versions[0];

    // Offsets moved with the edits above; identity fields survive verbatim from the index, only children and currentVersion change.
    const location = locateObject(edit.contents, versionGroupId);
    const groupPath = stringValue(group.path);
    const groupName = stringValue(group.name);
    const bundleName = groupPath ?? groupName;
    if (!location || !bundleName) { return null; }
    const entry = formatVersionGroupEntry(
        edit, versionGroupId, bundleName, versions, current.id, objectIndent(edit.contents, 'PBXFileReference'),
        groupPath !== undefined ? groupName : undefined, stringValue(group.sourceTree) ?? '<group>'
    );
    splice(edit, location.startIndex, location.endIndex, entry);
    return edit.contents;
}

/** Move an XCVersionGroup's child entry to another PBXGroup, leaving every other structure alone. */
export function moveVersionGroupToGroup(
    pbxContents: string,
    versionGroupId: string,
    newGroupId: string,
    bundleName: string
): string {
    const edit = beginProjectEdit(pbxContents);
    if (!edit) { return pbxContents; }
    removeFromLists(edit, versionGroupId, 'children');
    insertListEntry(edit, newGroupId, 'children', versionGroupId, bundleName, bundleName, anyEntry);

    // The new parent group maps to the bundle's own directory, so a path that
    // carried directory components must collapse to the plain bundle name or
    // the entry would resolve to a directory that no longer exists.
    const groupPath = stringValue(edit.index.object(versionGroupId)?.path);
    const location = locateObject(edit.contents, versionGroupId);
    if (location && groupPath !== undefined && groupPath !== bundleName) {
        const entryText = edit.contents.slice(location.startIndex, location.endIndex)
            .replace(/(\bpath\s*=\s*)[^;]+;/, `$1${formatPath(bundleName)};`);
        splice(edit, location.startIndex, location.endIndex, entryText);
    }
    return edit.contents;
}

/** Register a `.xcdatamodeld` bundle: all five structures, in one pass. */
export function addDataModelToPbxproj(
    pbxContents: string,
    bundleName: string,
    versionNames: string[],
    currentVersionName: string | undefined,
    groupId: string,
    sourcesBuildPhaseId: string
): string {
    const edit = beginProjectEdit(pbxContents);
    if (!edit) { return pbxContents; }
    const existingIds = collectExistingIds(pbxContents);
    const takeId = (): string => {
        const id = generateUniqueId(existingIds);
        existingIds.add(id);
        return id;
    };

    const buildFileId = takeId();
    const versionGroupId = takeId();
    const versions: DataModelVersion[] = versionNames.map((name) => ({ id: takeId(), name }));
    const currentVersion =
        versions.find((version) => version.name === currentVersionName) ?? versions[0];

    // The build file's fileRef is the XCVersionGroup — the bundle has no PBXFileReference of its own.
    addBuildFileTo(edit, buildFileId, versionGroupId, bundleName);
    for (const version of versions) {
        addFileReferenceTo(edit, version.id, version.name, DATA_MODEL_VERSION_FILE_TYPE);
    }
    insertListEntry(edit, groupId, 'children', versionGroupId, bundleName, bundleName, anyEntry);
    insertListEntry(edit, sourcesBuildPhaseId, 'files', buildFileId, `${bundleName} in Sources`, bundleName, null);
    addVersionGroupTo(edit, versionGroupId, bundleName, versions, currentVersion?.id);
    return edit.contents;
}

/** Unregister a `.xcdatamodeld` bundle; null when the XCVersionGroup is absent, so callers can tell "nothing to do" from "removed". */
export function removeDataModelFromPbxproj(
    pbxContents: string,
    versionGroupId: string
): string | null {
    const edit = beginProjectEdit(pbxContents);
    const group = edit?.index.object(versionGroupId);
    if (!edit || group?.isa !== 'XCVersionGroup' || !locateObject(pbxContents, versionGroupId)) { return null; }

    // A model shared by several targets has one PBXBuildFile per target, so drain them all.
    for (const buildFileId of buildFilesFor(edit.index, versionGroupId)) {
        removeFromLists(edit, buildFileId, 'files');
        removeObject(edit, buildFileId);
    }
    // Drops the group child entry; the XCVersionGroup body is removed whole below.
    removeFromLists(edit, versionGroupId, 'children');
    removeVersionGroupFrom(edit, versionGroupId);
    for (const childId of stringList(group.children)) {
        removeObject(edit, childId);
    }
    return edit.contents;
}
