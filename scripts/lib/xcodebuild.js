/**
 * What the check scripts share when they read xcodebuild: the Swift driver lines of a build log and the
 * semantics-affecting flags in them, the simulator a build can use, and the folder types Xcode treats as one item.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

// ── What counts as a semantics-affecting flag ────────────────────────────────────────
// Compared strictly on both sides. A new upcoming feature or isolation value lands in one
// of these families, which is the way the flag table actually rots.
const SEMANTIC_FAMILIES = [
    /^-D/, /^-swift-version$/, /^-enable-upcoming-feature$/, /^-enable-experimental-feature$/,
    /^-default-isolation/, /^-strict-/, /^-warnings-as-errors$/, /^-Werror$/, /^-Wwarning$/,
    /^-enable-bare-slash-regex$/, /^-cxx-interoperability-mode/
];

// Flags that take a following value, so the value isn't mistaken for a flag of its own.
const TAKES_VALUE = new Set([
    '-swift-version', '-enable-upcoming-feature', '-enable-experimental-feature',
    '-default-isolation', '-Werror', '-Wwarning', '-D'
]);

// Flags whose *value* is environmental (paths, names, versions). Dropped with their value.
const VALUED_NOISE = new Set([
    '-sdk', '-target', '-target-variant', '-I', '-F', '-L', '-o', '-module-name',
    '-module-cache-path', '-package-name', '-index-store-path', '-resource-dir',
    '-emit-module-doc-path', '-emit-module-source-info-path', '-emit-objc-header-path',
    '-serialize-diagnostics-path', '-emit-dependencies-path', '-emit-const-values-path',
    '-emit-abi-descriptor-path', '-emit-reference-dependencies-path', '-const-gather-protocols-file',
    '-new-driver-path', '-plugin-path', '-external-plugin-path', '-in-process-plugin-server-path',
    '-file-compilation-dir', '-target-sdk-version', '-target-sdk-name', '-working-directory',
    '-num-threads', '-primary-file', '-supplementary-output-file-map', '-stats-output-dir',
    '-Xcc', '-Xllvm', '-Xfrontend', '-frontend-parseable-output',
    // Xcode 27 output plumbing, each followed by a path.
    '-const-gather-protocols-list', '-dependency-scan-serialize-diagnostics-path'
]);

/**
 * The canonical flags of a token list: defines attached (`-DFOO`), paired flags as `flag=value`, compared as sets,
 * since xcodebuild and SwiftPM spell both differently.
 */
function canonicalFlagsOf(raw) {
    const semantic = new Set();
    const other = new Set();

    for (let index = 0; index < raw.length; index += 1) {
        const token = raw[index];
        if (VALUED_NOISE.has(token)) { index += 1; continue; }
        if (!token.startsWith('-')) { continue; }

        if (token === '-D') { semantic.add(`-D${raw[index += 1]}`); continue; }
        if (TAKES_VALUE.has(token)) { semantic.add(`${token}=${raw[index += 1]}`); continue; }
        if (SEMANTIC_FAMILIES.some((pattern) => pattern.test(token))) { semantic.add(token); continue; }
        other.add(token.replace(/^(-j)\d+$/, '$1'));
    }
    return { semantic, other };
}

/** The canonical flags of a command line split on white space; xcodebuild shell-escapes `=`. */
function canonicalFlags(commandLine) {
    return canonicalFlagsOf(commandLine.trim().split(/\s+/).map((token) => token.replace(/\\=/g, '=')));
}

/** A command line as a shell would split it: xcodebuild's log escapes spaces and `=` with a backslash. */
function shellWords(line) {
    const words = [];
    let word = '';
    let open = false;
    let quote = '';
    for (let index = 0; index < line.length; index += 1) {
        const character = line[index];
        if (quote === "'") {
            if (character === "'") { quote = ''; } else { word += character; }
        } else if (character === '\\' && index + 1 < line.length) {
            word += line[index += 1];
            open = true;
        } else if (quote === '"') {
            if (character === '"') { quote = ''; } else { word += character; }
        } else if (character === '"' || character === "'") {
            quote = character;
            open = true;
        } else if (/\s/.test(character)) {
            if (open) { words.push(word); }
            word = '';
            open = false;
        } else {
            word += character;
            open = true;
        }
    }
    if (open) { words.push(word); }
    return words;
}

/** The Swift driver invocations of an xcodebuild log, each as its words. */
function driverInvocations(log) {
    return log.split('\n').filter((line) => line.includes('builtin-SwiftDriver')).map(shellWords);
}

function compareVersions(left, right) {
    const a = String(left).split('.').map(Number);
    const b = String(right).split('.').map(Number);
    for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
        const diff = (a[index] || 0) - (b[index] || 0);
        if (diff !== 0) { return diff; }
    }
    return 0;
}

/** An available iPhone simulator on the newest iOS runtime that is at least `minimum`; the runtime's own version decides, not its identifier. */
function pickSimulator(minimum) {
    const listing = JSON.parse(execFileSync('xcrun', ['simctl', 'list', '-j'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }));
    const runtimes = (listing.runtimes || [])
        .filter((runtime) => runtime.isAvailable !== false && /^iOS\b/.test(runtime.name || '') && compareVersions(runtime.version, minimum) >= 0)
        .sort((left, right) => compareVersions(right.version, left.version));
    for (const runtime of runtimes) {
        const device = (listing.devices?.[runtime.identifier] || [])
            .find((entry) => entry.isAvailable !== false && /iPhone/.test(entry.name || ''));
        if (device) {
            return { udid: device.udid, name: device.name, version: runtime.version };
        }
    }
    return undefined;
}

/** Every `.xcspec` file under a folder. */
function specFiles(folder, found = []) {
    let entries = [];
    try { entries = fs.readdirSync(folder, { withFileTypes: true }); } catch { return found; }
    for (const entry of entries) {
        const full = path.join(folder, entry.name);
        if (entry.isDirectory()) { specFiles(full, found); } else if (entry.name.endsWith('.xcspec')) { found.push(full); }
    }
    return found;
}

/** A spec file as JSON. plutil refuses the ones holding `data` values, so those go through the XML form with the values blanked. */
function readSpec(file) {
    const options = { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['pipe', 'pipe', 'ignore'] };
    try {
        return JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', file], options));
    } catch {
        const xml = execFileSync('/usr/bin/plutil', ['-convert', 'xml1', '-o', '-', file], options)
            .replace(/<data>[\s\S]*?<\/data>/g, '<string></string>')
            .replace(/<date>[\s\S]*?<\/date>/g, '<string></string>');
        return JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '-'], { ...options, input: xml }));
    }
}

/**
 * The extensions of the folder-like file types in the build system's specs of the Xcode at `developerDir`: a type that
 * is, or is based on, `wrapper` or `folder`, or says so itself. Xcode shows a folder with one of them as one item.
 */
function folderLikeExtensions(developerDir) {
    const plugIns = path.join(developerDir, '..', 'SharedFrameworks', 'SwiftBuild.framework', 'Versions', 'A',
        'PlugIns', 'SWBBuildService.bundle', 'Contents', 'PlugIns');
    const types = new Map();
    for (const file of specFiles(plugIns)) {
        const document = readSpec(file);
        for (const entry of Array.isArray(document) ? document : [document]) {
            if (!entry || entry.Type !== 'FileType' || typeof entry.Identifier !== 'string') { continue; }
            const merged = { ...(types.get(entry.Identifier) || {}), ...entry };
            if (!entry.Extensions && types.get(entry.Identifier)?.Extensions) { merged.Extensions = types.get(entry.Identifier).Extensions; }
            types.set(entry.Identifier, merged);
        }
    }
    const yes = (value) => value === 'YES' || value === true;
    const folderLike = (identifier, seen = new Set()) => {
        const type = types.get(identifier);
        if (!type || seen.has(identifier)) { return false; }
        if (identifier === 'wrapper' || identifier === 'folder' || yes(type.IsWrapperFolder) || yes(type.IsFolder)) { return true; }
        seen.add(identifier);
        return typeof type.BasedOn === 'string' && folderLike(type.BasedOn, seen);
    };
    const extensions = new Set();
    for (const [identifier, type] of types) {
        if (folderLike(identifier)) {
            for (const extension of type.Extensions || []) { extensions.add(extension); }
        }
    }
    return [...extensions].sort();
}

module.exports = {
    canonicalFlags, canonicalFlagsOf, shellWords, driverInvocations, compareVersions, pickSimulator, folderLikeExtensions
};
