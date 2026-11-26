#!/usr/bin/env node
/**
 * Xcode arguments check: does VSXcode read the Swift driver's command lines out of a build's output, keep them, and
 * serve them in place of the arguments it translates from the project file?
 *
 * Without Xcode it runs the compiled module (src/buildServer/xcodeArguments.ts) over two excerpts recorded from real
 * builds of the multi-target fixture (scripts/fixtures/xcode-arguments/, the recording's temp folder replaced by a
 * placeholder): the reader finds each block whole, cut at every position and cut between the bytes of a character,
 * and passes by the other tasks' headers; a line is split at unescaped spaces and a file list read the same way, as
 * Xcode wrote a path with spaces, quotes and glob characters; the lean form drops what is about the
 * build's outputs and caches and keeps what VSXcode doesn't know; the record is written and read back; a target of
 * the graph gets Xcode's arguments only under its own products folder and architecture and only while the project
 * file says what it said when they were recorded; a package target appears once, with its files spelled as the editor
 * spells them; lines for a DerivedData that isn't VSXcode's are ignored; once the store has stopped nothing is filed
 * or written. And two things the model's last step rests on: which targets the record holds lines for at all, also
 * lines that no longer fit the translation (a build has compiled those), and the rule by which a file that several
 * targets hold is listed under one of them (src/buildServer/sharedSources.ts).
 *
 * With Xcode 27.2 or later and a simulator on iOS 27 or later (reported as skipped otherwise) it builds the
 * multi-target fixture for testing, reads the output, applies the record to the build graph (computed as the language
 * support computes it, with the Core Data classes of VSXcode's own momc run) and type-checks every target, the
 * package's included, with the result; a second build with nothing changed must print no line.
 *
 * With VSXCODE_MACRO_CHECK=1 (needs the network: the fixture's package depends on swift-syntax) it builds a project
 * that uses a macro from a local package and serves the file using it to the real SourceKit-LSP: with the applied
 * arguments it must show no diagnostics, with the translated ones the missing plugin.
 *
 * Usage: npm run test:xcode-arguments
 */
// What this check covers, in full (moved from CLAUDE.md):
// `npm run test:xcode-arguments` — Check that VSXcode reads the Swift driver's command lines out of a build's output,
// keeps them, and serves them in place of the arguments it translates (`src/buildServer/xcodeArguments.ts`). Without
// Xcode, over two excerpts recorded from real builds (`scripts/fixtures/xcode-arguments/`, the recording's temp folder
// replaced by a placeholder): the reader gives each block whole, cut in two at every position and between the bytes of
// a character, passes by the other tasks' headers and yields nothing for a block cut off; a block gives its target's
// name as the model names it, its module name and its products folder, for a package's target and the project's own,
// which is what a build's end knows of a target before its lines are filed; a command line and a file list are read as
// Xcode wrote a path with spaces, quotes and glob characters; the lean form drops each flag about the build's outputs
// and caches with its value and keeps what VSXcode doesn't know, a macro's plugin among them; the record is written and
// read back, a file of another version reads as empty, and lines that say what is kept are not written again; a target
// gets Xcode's arguments only under its own products folder and architecture and only while its fingerprint is that of
// the translation, and the lines of a build for a device are filed under the device's products folder and serve a
// target translated for it; a package target appears once, from the destination's folder or else the Mac's, and says
// which of the two, for the Mac's own architecture of two, with its existing files spelled as the editor spells them,
// tagged when they lie outside the workspace and dropped when none exists; a target with Xcode's arguments also gets,
// after its own sources, the recorded files that exist in the intermediates of its build folder (the sources Xcode
// generates), by their real path though the list spells them as xcodebuild does, but no Core Data class, no file that
// is gone, none of another build folder's intermediates and none it holds already, and a target whose translation
// changed gets none; lines for a DerivedData that isn't VSXcode's are ignored and those of two are filed apart; a store
// stopped before its write began writes nothing, one stopped during the write resolves once the file is whole, and
// nothing is filed afterwards; a target the record holds lines for counts as compiled also where they no longer fit its
// translation, and not one translated for another products folder or one the record holds none for; and the rule for a
// file several targets hold (`src/buildServer/sharedSources.ts`): a list without such a file comes back as it is, the
// file stays with a holder a build has compiled, among those with the selected target, else with the first by name
// (compared by code units), with three holders each file is decided by its own, a target left without sources stays in
// the list, and nothing is changed in place; a holder the selected scheme builds keeps the file before every other
// where those targets are known, and where the scheme builds no holder the rule is as before. With Xcode 27.2 or later
// and a simulator on iOS 27 or later (reported as skipped otherwise): the multi-target fixture is built for testing,
// its output read, the record applied to the build graph (computed as the language support computes it, with the Core
// Data classes of VSXcode's own momc run), and `swiftc -typecheck` must pass for every target, the package's included;
// the Core Data classes Xcode generated, which its file lists name in the intermediates, must not be served beside
// VSXcode's own; a second build with nothing changed prints no line. With `VSXCODE_MACRO_CHECK=1` (needs the network:
// the fixture's package depends on swift-syntax) a project using a macro from a local package is built and the file
// using it served to the real SourceKit-LSP: no diagnostics with the applied arguments, the missing plugin with the
// translated ones. **Re-run after every Xcode upgrade**: the block's form and the flags are Xcode's.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');
const { pathToFileURL } = require('url');

const REPO = path.resolve(__dirname, '..');
const OUT = path.join(REPO, 'out');
const FIXTURES = path.join(__dirname, 'fixtures', 'xcode-arguments');
const GRAPH_FIXTURE = path.join(__dirname, 'fixtures', 'build-graph');
const MINIMUM_XCODE = '27.2';
const MINIMUM_IOS = '27.0';

const xcodeArguments = require(path.join(OUT, 'buildServer/xcodeArguments.js'));
const { triedTargets } = require(path.join(OUT, 'buildServer/standInModules.js'));
const { oneHolderPerSource } = require(path.join(OUT, 'buildServer/sharedSources.js'));
const {
    applyRecord, createArgumentsStore, createDriverReader, emptyRecord, fileBlock, leanArguments, packageTargets,
    readFileList, readRecord, recordFile, splitCommandLine, translationFingerprint, writeRecord
} = xcodeArguments;
const { buildGraph } = require(path.join(OUT, 'buildServer/buildGraph.js'));
const { derivedSourcesPathForWorkspace, generateCoreDataClasses } = require(path.join(OUT, 'utils/coreDataCodegen.js'));
const { compareVersions, pickSimulator } = require('./lib/xcodebuild.js');

let failures = 0;
function report(ok, label, detail) {
    console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}${detail !== undefined && detail !== '' ? `  (${detail})` : ''}`);
    if (!ok) { failures += 1; }
}
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const temp = (name) => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `vsxcode-arguments-${name}-`)));
const cleanups = [];

/** The blocks a text gives when it arrives in the given pieces. */
function read(pieces) {
    const reader = createDriverReader();
    for (const piece of pieces) { reader.write(piece); }
    return reader;
}
const named = (blocks) => blocks.map((block) => `${block.target} of ${block.project} [${block.architecture}]`);

function checkReader(first, second) {
    console.log('reading a build\'s output');
    const whole = read([first]);
    report(same(named(whole.blocks), ['LocalKit of LocalKit [arm64]', 'MacOnly of Graph [arm64]', 'App of Graph [arm64]', 'AppTests of Graph [arm64]']),
        'the first excerpt gives its four driver blocks, the package\'s among them', named(whole.blocks).join(', '));
    report(same(named(read([second]).blocks), ['Kit of Graph [arm64]', 'App of Graph [arm64]', 'AppTests of Graph [arm64]']),
        'the second gives the three targets that build compiled again', named(read([second]).blocks).join(', '));
    // What a build's end knows of a target from its block alone, before the lines are filed: the package's target is
    // in no model yet when the first build of a workspace ends.
    const tried = triedTargets(whole.blocks, 'Graph', [], 'Debug-iphonesimulator').map((entry) => `${entry.name} = ${entry.moduleName} in ${entry.productsFolder}`);
    report(same(tried, ['LocalKit/LocalKit = LocalKit in Debug-iphonesimulator', 'App = App in Debug-iphonesimulator', 'AppTests = AppTests in Debug-iphonesimulator']),
        "a block gives its target's name as the model names it, its module name and its products folder, for the package's target and the project's own; the one built to the Mac's folder is passed by under a simulator", tried.join('; '));
    report(whole.blocks.every((block) => /\/swiftc$/.test(block.commandLine[0]) && block.commandLine.includes('-module-name')),
        'each with its command line, the compiler\'s path first');
    report((first.match(/^SwiftDriver\\ Compilation /gm) || []).length === 4 && whole.blocks.length === 4,
        'the four other headers that begin with the driver\'s name are passed by');

    // Cut anywhere: the same blocks whatever the two pieces are.
    let cuts = 0;
    let different = 0;
    for (const excerpt of [first, second]) {
        const expected = JSON.stringify(read([excerpt]).blocks);
        for (let cut = 0; cut <= excerpt.length; cut += 1) {
            cuts += 1;
            if (JSON.stringify(read([excerpt.slice(0, cut), excerpt.slice(cut)]).blocks) !== expected) { different += 1; }
        }
    }
    report(different === 0, 'cut in two at every position, each excerpt gives the same blocks', `${cuts} cuts, ${different} that differ`);

    // A character of more than one byte, cut between its bytes.
    const accented = Buffer.from(first.replace(/__ROOT__/g, '/tmp/café').replace(/'App'/, "'Café'"), 'utf8');
    const wholeAccented = JSON.stringify(read([accented]).blocks);
    let broken = 0;
    for (let cut = 0; cut <= accented.length; cut += 97) {
        if (JSON.stringify(read([accented.subarray(0, cut), accented.subarray(cut)]).blocks) !== wholeAccented) { broken += 1; }
    }
    const at = accented.indexOf(Buffer.from('é', 'utf8'));
    const between = read([accented.subarray(0, at + 1), accented.subarray(at + 1)]);
    report(broken === 0 && JSON.stringify(between.blocks) === wholeAccented && /café/.test(wholeAccented) && read([accented]).blocks.some((block) => block.target === 'Café'),
        'bytes cut between the two bytes of a character give the character whole');

    // A block the output stops in the middle of.
    const lines = first.split('\n');
    const header = lines.findIndex((line) => /^SwiftDriver App /.test(line));
    const cutOff = lines.slice(0, header + 2).join('\n') + '\n';
    const unfinished = lines.slice(0, header + 3).join('\n');
    report(read([cutOff]).blocks.length === 2 && read([unfinished]).blocks.length === 2,
        'a block cut off after its cd line, or in its command line, gives nothing', `${read([cutOff]).blocks.length} and ${read([unfinished]).blocks.length} block(s)`);

    const failing = 'CompileSwift normal arm64\n/w/A.swift:3:9: error: cannot find \'missing\' in scope\n    let x = missing\n/w/B.swift:1:1: error: second\nerror: third\nerror: fourth\n';
    report(same(read([failing]).errors, ['/w/A.swift:3:9: error: cannot find \'missing\' in scope', '/w/B.swift:1:1: error: second', 'error: third']),
        'the first three lines that name an error are kept', read([failing]).errors.join(' | '));
}

function checkLines(first) {
    console.log('a command line');
    report(same(splitCommandLine('a\\ b c\\=d  e\\#f -I /x/With\\ Space/y'), ['a b', 'c=d', 'e#f', '-I', '/x/With Space/y']),
        'is split at unescaped spaces, a backslash escaping the character after it');
    // As Xcode wrote a folder named with spaces, quotes and glob characters, in a driver line and in a file list.
    report(same(splitCommandLine('-I /x/space\\ probe\\ \\[a\\]\\{b\\}\\*c/work\\ it\\\'s\\ \\"q\\"/dd'), ['-I', '/x/space probe [a]{b}*c/work it\'s "q"/dd']),
        'a path with spaces, quotes and glob characters comes out as it is on the disk');
    const lists = temp('lists');
    cleanups.push(lists);
    fs.writeFileSync(path.join(lists, 'A.SwiftFileList'), '/x/space\\ probe\\ [a]{b}*c/work\\ it\\\'s\\ \\"q\\"/Sources/Greeter.swift\n/x/plain/Words.swift\n');
    report(same(readFileList(path.join(lists, 'A.SwiftFileList')), ['/x/space probe [a]{b}*c/work it\'s "q"/Sources/Greeter.swift', '/x/plain/Words.swift'])
        && same(readFileList(path.join(lists, 'none.SwiftFileList')), []),
        'a file list gives its paths the same way, one per line, and none when it is not there');
    const blocks = read([first]).blocks;
    const app = blocks.find((block) => block.target === 'App');
    const lean = leanArguments(app.commandLine);
    const gone = ['-c', '-incremental', '-enable-batch-mode', '-save-temps', '-no-color-diagnostics', '-disable-cmo', '-profile-generate', '-profile-coverage-mapping',
        '-emit-dependencies', '-emit-module', '-emit-module-path', '-emit-objc-header', '-emit-objc-header-path', '-emit-const-values', '-const-gather-protocols-list',
        '-experimental-emit-module-separately', '-serialize-diagnostics', '-dependency-scan-serialize-diagnostics-path', '-output-file-map', '-index-store-path',
        '-explicit-module-build', '-validate-clang-modules-once', '-clang-build-session-file', '-clang-scanner-module-cache-path', '-sdk-module-cache-path', '-module-cache-path'];
    const present = gone.filter((flag) => app.commandLine.includes(flag));
    const left = gone.filter((flag) => lean.arguments.includes(flag));
    report(present.length === gone.length && left.length === 0 && !lean.arguments.some((argument) => /^-j\d+$/.test(argument) || /\.SwiftFileList$/.test(argument) || /\/swiftc$/.test(argument)),
        'the lean form drops the compiler, the file list, the build\'s outputs, Xcode\'s index store and the explicit-module build', `${present.length} flags in the line, ${left.length} left`);
    report(!lean.arguments.some((argument) => /OutputFileMap\.json$|\.swiftmodule$|-Swift\.h$|ModuleCache\.noindex$|DataStore$/.test(argument)),
        'each with its value');
    report(['-module-name', '-sdk', '-target', '-swift-version', '-working-directory', '-enable-testing', '-parse-as-library', '-Xcc'].every((flag) => lean.arguments.includes(flag))
        && lean.arguments.some((argument) => /\.hmap$/.test(argument)) && lean.arguments.includes('-ivfsoverlay'),
        'and keeps the rest: the SDK, the triple, the working directory, the header maps and the overlay');
    report(lean.fileList === '__ROOT__/dd/Build/Intermediates.noindex/Graph.build/Debug-iphonesimulator/App.build/Objects-normal/arm64/App.SwiftFileList'
        && same(lean.products, { derivedData: '__ROOT__/dd', folder: 'Debug-iphonesimulator' }),
        'it names the line\'s file list, DerivedData and products folder', `${lean.products && lean.products.folder}`);
    const macOnly = leanArguments(blocks.find((block) => block.target === 'MacOnly').commandLine);
    report(macOnly.products && macOnly.products.folder === 'Debug', 'the Mac-only target\'s line names the Mac\'s products folder, though the build was for a simulator', macOnly.products && macOnly.products.folder);
    const plugin = leanArguments(['/x/swiftc', '-module-name', 'M', '-Xfrontend', '-load-plugin-executable', '-Xfrontend', '/dd/Build/Products/Debug/Macros#Macros', '-some-flag-of-next-year', 'value']);
    report(same(plugin.arguments, ['-module-name', 'M', '-Xfrontend', '-load-plugin-executable', '-Xfrontend', '/dd/Build/Products/Debug/Macros#Macros', '-some-flag-of-next-year', 'value']),
        'an argument VSXcode doesn\'t know stays, a macro\'s plugin among them');
}

/** A path as xcodebuild prints it: `/var/…` for what lies under `/private/var/…`. */
const printed = (file) => (file.startsWith('/private/var/') ? file.slice('/private'.length) : file);

/**
 * The excerpt's paths under a real temp folder, with the file lists and the files they name laid out. The lines and
 * the lists spell the folder as xcodebuild does, not by its real path.
 */
function layout(first, second) {
    const root = temp('record');
    cleanups.push(root);
    const lists = {
        'dd/Build/Intermediates.noindex/Graph.build/Debug-iphonesimulator/App.build/Objects-normal/arm64/App.SwiftFileList': ['Graph/App/Uses.swift', 'Graph/App/Other.swift'],
        'dd/Build/Intermediates.noindex/LocalKit.build/Debug-iphonesimulator/LocalKit-t.build/Objects-normal/arm64/LocalKit.SwiftFileList': ['Graph/LocalKit/Sources/LocalKit/LocalKit.swift', 'Graph/LocalKit/Sources/LocalKit/Gone.swift'],
        'dd/Build/Intermediates.noindex/Graph.build/Debug/MacOnly.build/Objects-normal/arm64/MacOnly.SwiftFileList': ['Graph/MacOnly/Mac.swift']
    };
    for (const [list, files] of Object.entries(lists)) {
        fs.mkdirSync(path.dirname(path.join(root, list)), { recursive: true });
        fs.writeFileSync(path.join(root, list), `${files.map((file) => printed(path.join(root, file)).replace(/ /g, '\\ ')).join('\n')}\n`);
        for (const file of files.filter((entry) => !/Gone\.swift$/.test(entry))) {
            fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
            fs.writeFileSync(path.join(root, file), '// a source\n');
        }
    }
    const at = (text) => text.replace(/__ROOT__/g, printed(root));
    return { root, first: read([at(first)]).blocks, second: read([at(second)]).blocks };
}

/** A target as the build graph gives it, for a products folder and a triple. */
function translatedTarget(root, name, folder, triple, sources, packageProducts = []) {
    return {
        name, moduleName: name, productType: 'framework', isTest: false, sources, dependencies: [], packageProducts,
        compilerArguments: ['-module-name', name, ...sources, '-DDEBUG', '-swift-version', '5', '-sdk', '/sdk', '-target', triple, '-I', path.join(root, 'dd', 'Build', 'Products', folder), '-module-cache-path', '/cache'],
        dataModels: [], platform: 'iOS', deploymentTarget: '17.0', synchronizedFolders: []
    };
}

/** A file that several targets hold is served under one of them (src/buildServer/sharedSources.ts). */
function checkSharedSources() {
    console.log('a file several targets hold');
    const target = (name, sources) => ({ name, sources, compilerArguments: ['-module-name', name, ...sources] });
    const listed = (targets) => targets.map((entry) => `${entry.name}: ${entry.sources.join(' ') || 'none'}`).join(' | ');
    const apart = [target('Alpha', ['/w/a.swift']), target('Beta', ['/w/b.swift'])];
    report(oneHolderPerSource(apart, { compiled: new Set(), selected: 'Beta' }) === apart, 'a list in which no file is held twice comes back as it is, the same list');

    const shared = () => [target('Alpha', ['/w/a.swift', '/w/shared.swift', '/w/z.swift']), target('Beta', ['/w/shared.swift', '/w/b.swift'])];
    const rule = (targets, compiled, selected) => oneHolderPerSource(targets, { compiled: new Set(compiled), selected });
    report(listed(rule(shared(), ['Beta'], 'Alpha')) === 'Alpha: /w/a.swift /w/z.swift | Beta: /w/shared.swift /w/b.swift',
        'a file two targets hold stays with the one a build has compiled, though the other is selected and its name sorts first', listed(rule(shared(), ['Beta'], 'Alpha')));
    report(listed(rule(shared(), ['Alpha', 'Beta'], 'Beta')) === 'Alpha: /w/a.swift /w/z.swift | Beta: /w/shared.swift /w/b.swift',
        'with both compiled it stays with the selected one', listed(rule(shared(), ['Alpha', 'Beta'], 'Beta')));
    report(listed(rule(shared(), [], 'Beta')) === 'Alpha: /w/a.swift /w/z.swift | Beta: /w/shared.swift /w/b.swift',
        'and with neither compiled', listed(rule(shared(), [], 'Beta')));
    report(listed(rule(shared(), [], 'Gamma')) === 'Alpha: /w/a.swift /w/shared.swift /w/z.swift | Beta: /w/b.swift' && listed(rule(shared(), [], undefined)) === listed(rule(shared(), [], 'Gamma')),
        'where the selection holds it not, or nothing is selected, with the first by name', listed(rule(shared(), [], 'Gamma')));
    report(listed(rule([target('Zeta', ['/w/shared.swift']), target('Alpha', ['/w/shared.swift'])], [], undefined)) === 'Zeta: none | Alpha: /w/shared.swift',
        "by name, not by place in the list: a target left without sources stays in the list");
    report(listed(rule([target('alpha', ['/w/shared.swift']), target('Beta', ['/w/shared.swift'])], [], undefined)) === 'alpha: none | Beta: /w/shared.swift',
        'names are compared by code units: a capital letter comes before a small one');
    const three = [target('Alpha', ['/w/shared.swift', '/w/a.swift']), target('Beta', ['/w/shared.swift', '/w/two.swift']), target('Gamma', ['/w/two.swift', '/w/shared.swift'])];
    report(listed(rule(three, ['Beta', 'Gamma'], 'Gamma')) === 'Alpha: /w/a.swift | Beta: none | Gamma: /w/two.swift /w/shared.swift',
        'three holders: each file is decided by its own holders', listed(rule(three, ['Beta', 'Gamma'], 'Gamma')));
    report(listed(rule(three, ['Beta'], 'Gamma')) === 'Alpha: /w/a.swift | Beta: /w/shared.swift /w/two.swift | Gamma: none',
        'and a compiled holder comes before the selected one that is not', listed(rule(three, ['Beta'], 'Gamma')));
    const before = shared();
    const after = rule(before, ['Beta'], 'Alpha');
    report(same(before, shared()) && after.every((entry, index) => same(entry.compilerArguments, before[index].compilerArguments)) && after[1] === before[1],
        "nothing is changed in place, every target keeps its arguments, and a target that loses nothing is the same object");
    // The selected scheme's targets first: a file shared with a target outside stays with the scheme's target.
    const outside = (compiled, selected, inScheme) => oneHolderPerSource(shared(), { compiled: new Set(compiled), selected, inScheme: inScheme && new Set(inScheme) });
    report(listed(outside(['Alpha'], 'Gamma', ['Beta', 'Gamma'])) === 'Alpha: /w/a.swift /w/z.swift | Beta: /w/shared.swift /w/b.swift',
        "a holder the selected scheme builds keeps the file before one a build has compiled, and before the first by name", listed(outside(['Alpha'], 'Gamma', ['Beta', 'Gamma'])));
    report(listed(outside(['Alpha'], 'Alpha', ['Beta'])) === 'Alpha: /w/a.swift /w/z.swift | Beta: /w/shared.swift /w/b.swift',
        'also before the selected target, where that is outside the scheme', listed(outside(['Alpha'], 'Alpha', ['Beta'])));
    report(listed(outside(['Beta'], 'Alpha', ['Alpha', 'Beta'])) === 'Alpha: /w/a.swift /w/z.swift | Beta: /w/shared.swift /w/b.swift',
        'among holders the scheme builds, the rule goes on as before: the compiled one first', listed(outside(['Beta'], 'Alpha', ['Alpha', 'Beta'])));
    report(listed(outside(['Beta'], 'Alpha', ['Gamma'])) === listed(rule(shared(), ['Beta'], 'Alpha')) && listed(outside(['Beta'], 'Alpha', undefined)) === listed(rule(shared(), ['Beta'], 'Alpha')),
        "where the scheme builds no holder, or its targets are not known, as before");
}

async function checkRecord(firstText, secondText) {
    console.log('the record');
    const { root, first, second } = layout(firstText, secondText);
    const derivedData = path.join(root, 'dd');
    const workspace = path.join(root, 'Graph');
    const app = translatedTarget(root, 'App', 'Debug-iphonesimulator', 'arm64-apple-ios17.0-simulator', [path.join(workspace, 'App/Uses.swift'), path.join(workspace, 'App/Other.swift'), path.join(workspace, 'App/New.swift')], ['LocalKit']);
    const macOnly = translatedTarget(root, 'MacOnly', 'Debug', 'arm64-apple-macos14.0', [path.join(workspace, 'MacOnly/Mac.swift')]);
    const tests = translatedTarget(root, 'AppTests', 'Debug-iphonesimulator', 'arm64-apple-ios17.0-simulator', [path.join(workspace, 'AppTests/AppTests.swift')]);
    const graph = [app, macOnly, tests];
    const fingerprints = new Map(graph.map((target) => [target.name, translationFingerprint(target)]));
    report(translationFingerprint(app) === translationFingerprint({ ...app, sources: app.sources.slice(0, 1), compilerArguments: app.compilerArguments.filter((argument) => !app.sources.slice(1).includes(argument)) })
        && translationFingerprint(app) !== translationFingerprint({ ...app, compilerArguments: [...app.compilerArguments, '-DMORE'] }),
        'a target\'s fingerprint stays when its sources change and changes with its other arguments');

    const store = createArgumentsStore(root, 'Graph-0123456789ab', () => undefined);
    const file = recordFile(derivedData, 'Graph-0123456789ab');
    const changed = await store.file(first, fingerprints, 'Graph');
    const written = readRecord(file);
    report(changed === true && same(Object.keys(written.folders).sort(), ['Debug', 'Debug-iphonesimulator']) && Object.keys(written.folders['Debug-iphonesimulator']).length === 3,
        'a build\'s lines are filed per products folder and written to the workspace\'s file in the DerivedData', path.relative(root, file));
    const writtenAt = fs.statSync(file).mtimeMs;
    await sleep(20);
    report(await store.file(first, fingerprints, 'Graph') === false && fs.statSync(file).mtimeMs === writtenAt,
        'lines that say what the record holds change nothing, and the file is not written again');
    report(printed(root) === root || first.every((block) => !block.commandLine.some((argument) => argument.includes(root))),
        'though the lines spell the DerivedData as xcodebuild does, not by its real path', printed(root) === root ? 'this temp folder has one spelling' : '/var for /private/var');
    fs.writeFileSync(path.join(root, 'other-version.json'), JSON.stringify({ version: 2, folders: { Debug: {} } }));
    report(same(readRecord(path.join(root, 'other-version.json')), emptyRecord()) && same(readRecord(path.join(root, 'none.json')), emptyRecord()),
        'a file of another version, or none, reads as an empty record');
    const entry = { arguments: ['-module-name', 'A'], files: ['/a.swift'], fingerprint: 'f' };
    fs.writeFileSync(path.join(root, 'odd.json'), JSON.stringify({ version: 1, folders: {
        Debug: { good: entry, noFiles: { arguments: [] }, notStrings: { arguments: [1], files: [] }, text: 'x', numberedPrint: { arguments: [], files: [], fingerprint: 3 } },
        list: [], number: 5
    } }));
    fs.writeFileSync(path.join(root, 'cut.json'), '{"version":1,"folders":{"Debug":{"good":{"argu');
    report(same(readRecord(path.join(root, 'odd.json')), { version: 1, folders: { Debug: { good: entry } } }) && same(readRecord(path.join(root, 'cut.json')), emptyRecord()),
        'of a file with entries that are none, only the well-formed ones are taken, and a file cut short reads as empty');
    const elsewhere = first.map((block) => ({ ...block, commandLine: block.commandLine.map((argument) => argument.replace(printed(derivedData), '/somewhere/else/dd')) }));
    report(await store.file(elsewhere, fingerprints, 'Graph') === false && store.record('/somewhere/else/dd') === undefined,
        'lines for a DerivedData that isn\'t VSXcode\'s are ignored');

    console.log('using it');
    const options = {
        projectName: 'Graph', productsRoot: path.join(derivedData, 'Build', 'Products'), destinationFolder: 'Debug-iphonesimulator', hostFolder: 'Debug',
        hostArchitecture: 'arm64', moduleCachePath: '/own/cache', workspaceFolder: workspace
    };
    const record = store.record(derivedData);
    const packages = packageTargets(record, options);
    const applied = applyRecord(graph, record, packages, options).targets;
    const byName = (name) => applied.find((target) => target.name === name);
    const ofApp = byName('App').compilerArguments;
    report(ofApp.includes('-working-directory') && same(ofApp.slice(-3), app.sources) && same(ofApp.slice(-5, -3), ['-module-cache-path', '/own/cache'])
        && ofApp.filter((argument) => argument === '-module-cache-path').length === 1,
        'a target whose fingerprint matches gets Xcode\'s arguments, then the workspace\'s module cache, then its current sources');
    report(byName('MacOnly').compilerArguments.includes('-working-directory'),
        'a target built for its own platform is found under its own products folder');
    report(byName('AppTests').compilerArguments.includes('-working-directory') && applyRecord(graph, record, packages, options).fromXcode === 4,
        'so is the tests\' target: with the package\'s, four targets have Xcode\'s arguments');
    const moved = applyRecord([{ ...app, compilerArguments: [...app.compilerArguments, '-DMORE'] }], record, packages, options).targets[0];
    report(!moved.compilerArguments.includes('-working-directory') && moved.compilerArguments.includes('-DMORE'),
        'a target whose translation changed since keeps the translation');
    const otherPlace = applyRecord([translatedTarget(root, 'App', 'Debug-iphoneos', 'arm64-apple-ios17.0', app.sources)], record, packages, options).targets[0];
    report(!otherPlace.compilerArguments.includes('-working-directory'), 'and so does one translated for another products folder');
    {
        // Which targets a build has compiled: the record holds lines for them, whether or not the lines still fit.
        const whole = applyRecord(graph, record, packages, options);
        const withAnotherTranslation = applyRecord([{ ...app, compilerArguments: [...app.compilerArguments, '-DMORE'] }], record, packages, options);
        const elsewhere = applyRecord([translatedTarget(root, 'App', 'Debug-iphoneos', 'arm64-apple-ios17.0', app.sources)], record, packages, options);
        const unknown = applyRecord([translatedTarget(root, 'NeverBuilt', 'Debug-iphonesimulator', 'arm64-apple-ios17.0-simulator', app.sources)], record, packages, options);
        report(whole.built.has('App') && whole.recorded.has('App') && withAnotherTranslation.built.has('App') && !withAnotherTranslation.recorded.has('App'),
            'a target the record holds lines for counts as compiled, also where the lines no longer fit its translation', [...withAnotherTranslation.built].join(', '));
        report(!elsewhere.built.has('App') && !unknown.built.has('NeverBuilt'),
            'not one translated for another products folder than its lines were filed under, nor one the record holds none for');
    }
    // The same lines as a build for a device prints them: under the device's products folder, with its triple.
    const deviceRoot = temp('record-device');
    cleanups.push(deviceRoot);
    fs.mkdirSync(path.join(deviceRoot, 'dd'), { recursive: true });
    const deviceBlocks = read([firstText.replace(/__ROOT__/g, printed(deviceRoot)).split('Debug-iphonesimulator').join('Debug-iphoneos').split('-simulator').join('')]).blocks;
    const deviceApp = translatedTarget(deviceRoot, 'App', 'Debug-iphoneos', 'arm64-apple-ios17.0', app.sources);
    const deviceStore = createArgumentsStore(deviceRoot, 'Device-0123456789ab', () => undefined);
    await deviceStore.file(deviceBlocks, new Map([['App', translationFingerprint(deviceApp)]]), 'Graph');
    const deviceRecord = deviceStore.record(path.join(deviceRoot, 'dd'));
    const forDevice = applyRecord([deviceApp], deviceRecord || emptyRecord(), [], { ...options, productsRoot: path.join(deviceRoot, 'dd', 'Build', 'Products'), destinationFolder: 'Debug-iphoneos' });
    report(deviceRecord !== undefined && Object.keys(deviceRecord.folders).includes('Debug-iphoneos') && forDevice.fromXcode === 1 && forDevice.targets[0].compilerArguments.includes('-working-directory'),
        "the lines of a build for a device are filed under the device's products folder and serve a target translated for it", deviceRecord ? Object.keys(deviceRecord.folders).join(', ') : 'no record');
    await deviceStore.stop();
    // The same line under another architecture, with the fingerprint of the translation as it is.
    const intel = emptyRecord();
    fileBlock(() => intel, { ...first.find((block) => block.target === 'App'), architecture: 'x86_64' }, translationFingerprint(app));
    const otherArchitecture = applyRecord([app], intel, [], options);
    report(Object.keys(intel.folders['Debug-iphonesimulator'] || {}).length === 1 && otherArchitecture.fromXcode === 0 && same(otherArchitecture.targets[0].compilerArguments, app.compilerArguments),
        'and one whose line was recorded for another architecture');

    // The sources Xcode generates for a target: its file list names them, in the build folder's intermediates.
    const derivedSources = (folder) => path.join(root, folder, 'Build', 'Intermediates.noindex', 'Graph.build', 'Debug-iphonesimulator', 'App.build', 'DerivedSources');
    const symbols = path.join(derivedSources('dd'), 'GeneratedAssetSymbols.swift');
    const strings = path.join(derivedSources('dd'), 'GeneratedStringSymbols_Localizable.swift');
    const ownClass = path.join(derivedSources('dd'), 'CoreDataGenerated', 'Model', 'Item+CoreDataClass.swift');
    const goneSymbols = path.join(derivedSources('dd'), 'GeneratedStringSymbols_Gone.swift');
    const inAnotherFolder = path.join(derivedSources('another-dd'), 'GeneratedAssetSymbols.swift');
    for (const file of [symbols, strings, ownClass, inAnotherFolder]) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, '// generated\n');
    }
    const appKey = Object.keys(record.folders['Debug-iphonesimulator']).find((key) => key.split('\t')[1] === 'App');
    // As the file list spells them: xcodebuild's `/var` for `/private/var`.
    const recordWith = (files) => {
        const copy = JSON.parse(JSON.stringify(record));
        copy.folders['Debug-iphonesimulator'][appKey].files = files.map(printed);
        return copy;
    };
    const withGenerated = recordWith([app.sources[0], symbols, ownClass, goneSymbols, inAnotherFolder]);
    const served = applyRecord(graph, withGenerated, packages, options).targets.find((target) => target.name === 'App');
    report(same(served.sources, [...app.sources, symbols]) && same(served.compilerArguments.slice(-4), [...app.sources, symbols]) && served.compilerArguments.includes('-working-directory'),
        'a target with Xcode\'s arguments also gets, after its own sources, a recorded file that exists in the build folder\'s intermediates, by its real path',
        served.sources.slice(app.sources.length).map((file) => path.relative(root, file)).join(', ') || 'none added');
    report(![ownClass, goneSymbols, inAnotherFolder].some((file) => served.compilerArguments.includes(file) || served.compilerArguments.includes(printed(file))),
        'not a Core Data class Xcode generated, nor a file that is gone, nor one in another build folder\'s intermediates');
    // A generated file the graph's sources hold already is not named twice.
    const holding = { ...app, sources: [...app.sources, strings], compilerArguments: [...app.compilerArguments, strings] };
    const heldOnce = applyRecord([holding], recordWith([app.sources[0], symbols, strings]), packages, options).targets[0];
    report(translationFingerprint(holding) === translationFingerprint(app) && same(heldOnce.sources, [...app.sources, strings, symbols])
        && heldOnce.compilerArguments.filter((argument) => argument === strings).length === 1,
        'nor one that is among the target\'s sources already');
    const movedWithGenerated = applyRecord([{ ...app, compilerArguments: [...app.compilerArguments, '-DMORE'] }], withGenerated, packages, options).targets[0];
    const others = applyRecord(graph, withGenerated, packages, options).targets;
    report(same(movedWithGenerated.sources, app.sources) && !movedWithGenerated.compilerArguments.includes(symbols)
        && same(others.find((target) => target.name === 'MacOnly').sources, macOnly.sources) && same(others.find((target) => target.name === 'AppTests').sources, tests.sources),
        'a target whose translation changed since gets none, and neither does a target whose own entry names none');

    const local = packages.find((target) => target.name === 'LocalKit/LocalKit');
    report(packages.length === 1 && local !== undefined && same(local.sources, [path.join(workspace, 'LocalKit/Sources/LocalKit/LocalKit.swift')])
        && local.dependency === undefined && same(local.compilerArguments.slice(-3), ['-module-cache-path', '/own/cache', local.sources[0]]),
        'the package\'s target joins as LocalKit/LocalKit with those of its files that exist, the module cache and no dependency tag', packages.map((target) => `${target.name}: ${target.sources.length} file(s)`).join(', '));
    report(same(byName('App').dependencies, ['LocalKit/LocalKit']) && same(byName('MacOnly').dependencies, []),
        'and a target that names a package product depends on it');

    // The editor's spelling: the workspace named through a link, the files recorded by their real path.
    const link = path.join(root, 'link');
    fs.symlinkSync(workspace, link);
    const throughLink = packageTargets(record, { ...options, workspaceFolder: link });
    report(same(throughLink[0] && throughLink[0].sources, [path.join(link, 'LocalKit/Sources/LocalKit/LocalKit.swift')]) && throughLink[0].dependency === undefined,
        'a package file under the workspace is spelled as the editor names the workspace');
    const outside = packageTargets(record, { ...options, workspaceFolder: path.join(root, 'another workspace') });
    report(outside.length === 1 && outside[0].dependency === true && same(outside[0].sources, [path.join(workspace, 'LocalKit/Sources/LocalKit/LocalKit.swift')]),
        'one whose files lie outside the workspace is named by real path and tagged as a dependency\'s');

    // The Mac's folder, and two architectures.
    const host = (architecture, name) => ({
        target: name, project: 'swift-syntax', architecture,
        commandLine: ['/x/swiftc', '-module-name', name, `@${path.join(derivedData, `${name}-${architecture}.SwiftFileList`)}`, '-target', `${architecture}-apple-macos13.0`, '-I', path.join(derivedData, 'Build', 'Products', 'Debug'), '-working-directory', '/w']
    });
    const syntaxFile = path.join(derivedData, 'SourcePackages', 'checkouts', 'swift-syntax', 'Sources', 'SwiftSyntax', 'Syntax.swift');
    fs.mkdirSync(path.dirname(syntaxFile), { recursive: true });
    fs.writeFileSync(syntaxFile, '// a source\n');
    for (const architecture of ['x86_64', 'arm64']) { fs.writeFileSync(path.join(derivedData, `SwiftSyntax-${architecture}.SwiftFileList`), `${syntaxFile}\n`); }
    await store.file([host('x86_64', 'SwiftSyntax'), host('arm64', 'SwiftSyntax'), { ...host('arm64', 'LocalKit'), project: 'LocalKit' }], fingerprints, 'Graph');
    const withHost = packageTargets(store.record(derivedData), options);
    const syntax = withHost.find((target) => target.name === 'swift-syntax/SwiftSyntax');
    report(same(withHost.map((target) => target.name), ['LocalKit/LocalKit', 'swift-syntax/SwiftSyntax']) && syntax.compilerArguments.includes('arm64-apple-macos13.0')
        && syntax.dependency === true && withHost[0].compilerArguments.includes('arm64-apple-ios17.0-simulator') === false,
        'a target only the Mac\'s folder holds joins from there, for the Mac\'s own architecture of two; one both folders hold is taken once',
        withHost.map((target) => target.name).join(', '));
    const fromDestination = withHost[0].compilerArguments[withHost[0].compilerArguments.indexOf('-target') + 1];
    report(/-simulator$/.test(fromDestination), 'and that one from the destination\'s folder', fromDestination);
    report(withHost[0].productsFolder === 'Debug-iphonesimulator' && syntax.productsFolder === 'Debug',
        'each package target says which products folder its lines were taken from', `${withHost[0].productsFolder}, ${syntax.productsFolder}`);

    // Release: the lines of a Release build are filed under its own folders, and the Mac's for it is Release.
    const releaseHost = (architecture, name) => {
        const block = host(architecture, name);
        return { ...block, commandLine: block.commandLine.map((argument) => argument.replace(/\/Build\/Products\/Debug$/, '/Build/Products/Release')) };
    };
    for (const architecture of ['x86_64', 'arm64']) { fs.writeFileSync(path.join(derivedData, `SwiftSyntaxRelease-${architecture}.SwiftFileList`), `${syntaxFile}\n`); }
    await store.file([releaseHost('arm64', 'SwiftSyntaxRelease')], fingerprints, 'Graph');
    const releaseRecord = store.record(derivedData);
    report(Object.keys(releaseRecord.folders.Release || {}).some((key) => key.startsWith('swift-syntax\tSwiftSyntaxRelease\t')),
        "a Release build's line is filed under the Release folder it names", Object.keys(releaseRecord.folders).sort().join(', '));
    const underRelease = packageTargets(releaseRecord, { ...options, destinationFolder: 'Release-iphonesimulator', hostFolder: 'Release' });
    const underDebug = packageTargets(releaseRecord, options);
    report(underRelease.some((target) => target.name === 'swift-syntax/SwiftSyntaxRelease' && target.productsFolder === 'Release')
        && !underRelease.some((target) => target.name === 'swift-syntax/SwiftSyntax')
        && !underDebug.some((target) => target.name === 'swift-syntax/SwiftSyntaxRelease'),
        "under Release a package target is taken from Release's Mac folder, and none of Debug's; under Debug none of Release's",
        `Release: ${underRelease.map((target) => target.name).join(', ')}; Debug: ${underDebug.map((target) => target.name).join(', ')}`);

    // Two DerivedData folders.
    const otherDerivedData = path.join(root, 'other-scheme');
    fs.mkdirSync(otherDerivedData);
    const forOther = second.map((block) => ({ ...block, commandLine: block.commandLine.map((argument) => argument.split(printed(derivedData)).join(printed(otherDerivedData))) }));
    await store.file(forOther, fingerprints, 'Graph');
    report(Object.keys(store.record(otherDerivedData).folders['Debug-iphonesimulator'] || {}).length === 3 && fs.existsSync(recordFile(otherDerivedData, 'Graph-0123456789ab'))
        && Object.keys(readRecord(file).folders['Debug-iphonesimulator']).length === 3,
        'lines of another DerivedData are filed in its own record');

    // Files that are gone.
    fs.rmSync(path.join(workspace, 'LocalKit'), { recursive: true });
    await store.file(second, fingerprints, 'Graph');
    report(!Object.keys(readRecord(file).folders['Debug-iphonesimulator']).some((key) => key.startsWith('LocalKit\t')) && packageTargets(store.record(derivedData), options).every((target) => target.name !== 'LocalKit/LocalKit'),
        'a package target none of whose files exist any more leaves the record with the next build');

    console.log('the stop');
    const partial = (file) => fs.existsSync(path.dirname(file)) && fs.readdirSync(path.dirname(file)).some((name) => name.endsWith('.part'));
    // Stopped in the step the lines were filed in: the write has not begun, and never does.
    const early = createArgumentsStore(root, 'Early-0123456789ab', () => undefined);
    const earlyFile = recordFile(derivedData, 'Early-0123456789ab');
    const filedEarly = early.file(first, fingerprints, 'Graph');
    await early.stop();
    await filedEarly;
    await sleep(50);
    report(!fs.existsSync(earlyFile) && !partial(earlyFile), 'a store stopped before its write began writes nothing');
    // Stopped while the write is under way: the stop resolves once the file is there, whole.
    const late = createArgumentsStore(root, 'Late-0123456789ab', () => undefined);
    const lateFile = recordFile(derivedData, 'Late-0123456789ab');
    const filedLate = late.file(first, fingerprints, 'Graph');
    await new Promise((resolve) => setImmediate(resolve));
    const underWay = !fs.existsSync(lateFile);
    await late.stop();
    const whenStopped = fs.existsSync(lateFile) && !partial(lateFile) && Object.keys(readRecord(lateFile).folders).length === 2;
    await filedLate;
    report(underWay && whenStopped, 'one stopped while its write is under way resolves once the file is written whole', `under way at the stop: ${underWay}`);
    const lateAt = fs.statSync(lateFile).mtimeMs;
    const after = await late.file(second, fingerprints, 'Graph');
    await sleep(50);
    report(after === false && fs.statSync(lateFile).mtimeMs === lateAt && same(readRecord(lateFile), JSON.parse(fs.readFileSync(lateFile, 'utf8')))
        && !Object.keys(late.record(derivedData).folders['Debug-iphonesimulator']).some((key) => key.startsWith('Graph\tKit\t')),
        'and once stopped, a store files nothing and writes nothing');
    await writeRecord(path.join(root, 'round', 'trip.json'), store.record(derivedData));
    report(same(readRecord(path.join(root, 'round', 'trip.json')), store.record(derivedData)), 'a record written is the record read back');
    report(fileBlock(() => undefined, first[0], undefined) === undefined, 'a block for a folder that is not recorded is not filed');
}

function xcodeOrSkip() {
    let version;
    try {
        version = /Xcode (\d+(?:\.\d+)*)/.exec(execFileSync('xcodebuild', ['-version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }))?.[1];
    } catch {
        // Reported below.
    }
    if (!version || compareVersions(version, MINIMUM_XCODE) < 0) {
        console.log(`  SKIP  needs Xcode ${MINIMUM_XCODE} or later; selected: ${version ? `Xcode ${version}` : 'no full Xcode'}`);
        return undefined;
    }
    const simulator = pickSimulator(MINIMUM_IOS);
    if (!simulator) {
        console.log(`  SKIP  needs a simulator on iOS ${MINIMUM_IOS} or later`);
        return undefined;
    }
    return { simulator, developerDir: execFileSync('xcode-select', ['-p'], { encoding: 'utf8' }).trim() };
}

/** Lays a project out, builds it and gives the output with what was read from it. */
function buildFixture(name, files, project, scheme, action, simulator) {
    const root = temp(name);
    cleanups.push(root);
    const work = path.join(root, 'work');
    for (const [relative, text] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(work, relative)), { recursive: true });
        fs.writeFileSync(path.join(work, relative), text);
    }
    const derivedData = path.join(root, 'dd');
    const build = () => {
        const result = spawnSync('/bin/zsh', ['-c', `xcodebuild -project ${project} -scheme ${scheme} -configuration Debug -destination "id=${simulator.udid}" -derivedDataPath "${derivedData}" ${action} 2>&1`],
            { cwd: work, maxBuffer: 1 << 28 });
        const reader = createDriverReader();
        reader.write(result.stdout);
        return { status: result.status, reader };
    };
    return { root, work, derivedData, build };
}

/**
 * The build graph as the language support computes it: with the Core Data classes VSXcode's own momc run generates,
 * since a target's sources are the graph's, not the files of Xcode's list.
 */
async function graphOf(work, projectFile, derivedData, developerDir, root) {
    const graphWith = (generatedSources) => buildGraph({
        contents: fs.readFileSync(path.join(work, projectFile), 'utf8'), projectDir: work, configurationName: 'Debug', destination: 'simulator', developerDir,
        productsRoot: path.join(derivedData, 'Build', 'Products'), moduleCachePath: path.join(root, 'module-cache'), toolchainSwiftVersion: '6.4',
        hostArchitecture: os.arch() === 'x64' ? 'x86_64' : 'arm64', logger: () => undefined, generatedSources
    });
    const plain = graphWith();
    const withModels = typeof plain === 'string' ? [] : plain.filter((target) => target.dataModels.length > 0);
    if (withModels.length === 0) { return plain; }
    // The classes land under the home folder, in the tree of this temp workspace.
    cleanups.push(derivedSourcesPathForWorkspace(work));
    const generated = await generateCoreDataClasses(work, withModels.map((target) => ({
        name: target.name, moduleName: target.moduleName, modelPaths: target.dataModels, platform: target.platform,
        deploymentTarget: target.deploymentTarget, swiftVersion: (target.swiftLanguageVersion || '5').split('.')[0]
    })), () => undefined);
    return graphWith(generated);
}

async function checkLive(environment) {
    console.log(`a real build (${environment.simulator.name}, iOS ${environment.simulator.version})`);
    const files = { 'Graph.xcodeproj/project.xcproj': fs.readFileSync(path.join(GRAPH_FIXTURE, 'Graph.xcproj.txt'), 'utf8'), ...JSON.parse(fs.readFileSync(path.join(GRAPH_FIXTURE, 'sources.json'), 'utf8')).files };
    const fixture = buildFixture('live', files, 'Graph.xcodeproj', 'App', 'build-for-testing', environment.simulator);
    const first = fixture.build();
    report(first.status === 0 && first.reader.blocks.length === 7, 'the multi-target fixture built for testing prints seven driver blocks', `exit ${first.status}, ${named(first.reader.blocks).join(', ')}`);
    const graph = await graphOf(fixture.work, 'Graph.xcodeproj/project.xcproj', fixture.derivedData, environment.developerDir, fixture.root);
    if (typeof graph === 'string') { report(false, 'the build graph is computed', graph); return; }
    const store = createArgumentsStore(fixture.root, 'live-0123456789ab', () => undefined);
    const fingerprints = new Map(graph.map((target) => [target.name, translationFingerprint(target)]));
    await store.file(first.reader.blocks, fingerprints, 'Graph');
    const options = {
        projectName: 'Graph', productsRoot: path.join(fixture.derivedData, 'Build', 'Products'), destinationFolder: 'Debug-iphonesimulator', hostFolder: 'Debug',
        hostArchitecture: os.arch() === 'x64' ? 'x86_64' : 'arm64', moduleCachePath: path.join(fixture.root, 'module-cache'), workspaceFolder: fixture.work
    };
    const record = store.record(fixture.derivedData);
    const { targets: applied, fromXcode: counted } = applyRecord(graph, record, packageTargets(record, options), options);
    const fromXcode = applied.filter((target) => target.compilerArguments.includes('-working-directory')).map((target) => target.name);
    report(same(fromXcode.sort(), [...graph.map((target) => target.name), 'LocalKit/LocalKit'].sort()) && counted === applied.length,
        'every target of the graph gets Xcode\'s arguments, the Mac-only one from the Mac\'s folder, and the package\'s target joins', fromXcode.join(', '));
    const packageTarget = applied.find((target) => target.name === 'LocalKit/LocalKit');
    report(packageTarget !== undefined && packageTarget.sources.every((file) => file.startsWith(fixture.work + path.sep)) && packageTarget.dependency === undefined,
        'its files are spelled as the workspace is, though Xcode printed them otherwise', packageTarget ? packageTarget.sources.map((file) => path.relative(fixture.work, file)).join(', ') : 'no target');
    const checks = applied.map((target) => {
        const result = spawnSync('xcrun', ['swiftc', '-typecheck', ...target.compilerArguments], { cwd: fixture.work, encoding: 'utf8' });
        return { name: target.name, ok: result.status === 0, error: (result.stderr.match(/error: .*/) || [''])[0].slice(0, 100) };
    });
    report(checks.every((check) => check.ok), 'swiftc -typecheck passes for every target with the applied arguments', checks.map((check) => `${check.name}${check.ok ? '' : `: ${check.error}`}`).join(', '));
    // The fixture's models have class-codegen entities: Xcode's file lists name the classes it generated, in the build
    // folder's intermediates, and VSXcode serves its own instead. The fixture has no catalog, so nothing else is there.
    const intermediates = fs.realpathSync.native(path.join(fixture.derivedData, 'Build', 'Intermediates.noindex'));
    const underIntermediates = (file) => {
        try { return fs.realpathSync.native(file).startsWith(intermediates + path.sep); } catch { return false; }
    };
    const recordedThere = Object.values(record.folders).flatMap((folder) => Object.values(folder)).flatMap((entry) => entry.files).filter(underIntermediates);
    const servedThere = applied.flatMap((target) => [...target.sources, ...target.compilerArguments]).filter((argument) => argument.endsWith('.swift') && underIntermediates(argument));
    report(recordedThere.length > 0 && recordedThere.every((file) => file.includes('/DerivedSources/CoreDataGenerated/')) && servedThere.length === 0,
        'the Core Data classes Xcode generated, which its file lists name, are not served beside VSXcode\'s own', `${recordedThere.length} recorded, ${servedThere.length} served`);
    const before = JSON.stringify(store.record(fixture.derivedData));
    const second = fixture.build();
    const changed = await store.file(second.reader.blocks, fingerprints, 'Graph');
    report(second.status === 0 && second.reader.blocks.length === 0 && changed === false && JSON.stringify(store.record(fixture.derivedData)) === before,
        'a second build with nothing changed prints no line and leaves the record as it was', `${second.reader.blocks.length} block(s)`);
}

async function checkMacro(environment) {
    console.log('a package macro');
    const { LanguageServer } = require('./lib/language-server.js');
    const { startBuildServer } = require(path.join(OUT, 'buildServer/server.js'));
    const files = { 'MacroApp.xcodeproj/project.xcproj': fs.readFileSync(path.join(FIXTURES, 'macro', 'MacroApp.xcproj.txt'), 'utf8'), ...JSON.parse(fs.readFileSync(path.join(FIXTURES, 'macro', 'sources.json'), 'utf8')).files };
    const fixture = buildFixture('macro', files, 'MacroApp.xcodeproj', 'MacroUser', 'build', environment.simulator);
    const built = fixture.build();
    report(built.status === 0 && built.reader.blocks.some((block) => block.target === 'MacroUser'), 'the project using a macro from a local package builds', `exit ${built.status}, ${built.reader.blocks.length} driver block(s)`);
    const graph = await graphOf(fixture.work, 'MacroApp.xcodeproj/project.xcproj', fixture.derivedData, environment.developerDir, fixture.root);
    if (built.status !== 0 || typeof graph === 'string') { return; }
    const store = createArgumentsStore(fixture.root, 'macro-0123456789ab', () => undefined);
    await store.file(built.reader.blocks, new Map(graph.map((target) => [target.name, translationFingerprint(target)])), 'MacroApp');
    const options = {
        projectName: 'MacroApp', productsRoot: path.join(fixture.derivedData, 'Build', 'Products'), destinationFolder: 'Debug-iphonesimulator', hostFolder: 'Debug',
        hostArchitecture: os.arch() === 'x64' ? 'x86_64' : 'arm64', moduleCachePath: path.join(fixture.root, 'module-cache'), workspaceFolder: fixture.work
    };
    const record = store.record(fixture.derivedData);
    const packages = packageTargets(record, options);
    const applied = applyRecord(graph, record, packages, options).targets;
    report(packages.some((target) => target.name === 'MacroKit/MacroKitMacros' && /-macos/.test(target.compilerArguments.join(' '))) && packages.filter((target) => target.name.startsWith('swift-syntax/')).every((target) => target.dependency === true),
        'the macro\'s own target joins from the Mac\'s folder, and swift-syntax\'s targets as a dependency\'s', `${packages.length} package target(s)`);
    const sourcekitLSP = execFileSync('xcrun', ['--find', 'sourcekit-lsp'], { encoding: 'utf8' }).trim();
    const serve = async (targets, label) => {
        const index = temp('macro-index');
        cleanups.push(index);
        const server = await startBuildServer({ projectDir: fixture.work, targets }, { version: '0', indexStorePath: path.join(index, 'store'), indexDatabasePath: path.join(index, 'db'), logger: () => undefined });
        const languageServer = new LanguageServer(sourcekitLSP, { cwd: fixture.work, env: { ...process.env, XDG_DATA_HOME: server.dataHome } });
        const rootUri = pathToFileURL(fixture.work).href;
        await languageServer.request('initialize', {
            processId: process.pid, rootUri, rootPath: fixture.work, workspaceFolders: [{ uri: rootUri, name: 'macro' }],
            initializationOptions: { backgroundIndexing: true, backgroundPreparationMode: 'enabled' },
            capabilities: { general: { positionEncodings: ['utf-16'] }, textDocument: { diagnostic: { dynamicRegistration: true } }, workspace: { workspaceFolders: true, configuration: true, diagnostics: { refreshSupport: true } } }
        });
        languageServer.notify('initialized', {});
        const file = path.join(fixture.work, 'User', 'UsesMacro.swift');
        const uri = pathToFileURL(file).href;
        languageServer.notify('textDocument/didOpen', { textDocument: { uri, languageId: 'swift', version: 1, text: fs.readFileSync(file, 'utf8') } });
        const diagnostics = await languageServer.diagnostics(uri);
        await languageServer.stop();
        await server.dispose();
        return { label, messages: diagnostics.map((diagnostic) => diagnostic.message.split('\n')[0]) };
    };
    const withXcode = await serve(applied, 'applied');
    const withTranslation = await serve(graph, 'translated');
    report(withXcode.messages.length === 0, 'with the applied arguments the file using the macro shows no diagnostics', withXcode.messages.join(' | '));
    report(withTranslation.messages.some((message) => /plugin for module 'MacroKitMacros' not found/.test(message)), 'with the translated ones it shows the missing plugin', withTranslation.messages.join(' | ').slice(0, 160));
}

(async () => {
    const first = fs.readFileSync(path.join(FIXTURES, 'first-build.txt'), 'utf8');
    const second = fs.readFileSync(path.join(FIXTURES, 'second-build.txt'), 'utf8');
    try {
        checkReader(first, second);
        checkLines(first);
        await checkRecord(first, second);
        checkSharedSources();
        const environment = xcodeOrSkip();
        if (environment) {
            await checkLive(environment);
            if (process.env.VSXCODE_MACRO_CHECK === '1') {
                await checkMacro(environment);
            } else {
                console.log('  NOTE  the macro check is left out; VSXCODE_MACRO_CHECK=1 runs it (it needs the network for swift-syntax)');
            }
        }
    } finally {
        for (const folder of cleanups) { fs.rmSync(folder, { recursive: true, force: true }); }
    }
    if (failures > 0) {
        console.log(`\n${failures} Xcode arguments check failure(s).`);
        process.exit(1);
    }
    console.log('\nXcode arguments check OK.');
})().catch((error) => {
    console.error(error.stack || error);
    process.exit(1);
});
