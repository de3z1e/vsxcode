#!/usr/bin/env node
/**
 * Language support check: does the in-memory mode keep the build server current?
 *
 * It runs the compiled extension's activate() in plain Node against a stubbed `vscode` (scripts/lib/
 * extension-harness.js), with VSXCODE_IN_MEMORY=1 and a stand-in for the client library that talks to VSXcode's
 * build server the way SourceKit-LSP does and records what it is told (scripts/lib/language-client-stand-in.js). On
 * temp copies of the SyncApp fixture in the JSON format it delivers what a real window would deliver: picks, watcher
 * events for the project file, for files and folders, for Core Data models, the Clean DerivedData command. After
 * each it looks at the targets, sources and arguments the stand-in got, at the change notices, and at the files in
 * the workspace: nothing may be written there but the project file's own edits.
 *
 * One case runs without the variable: a model with generated classes must still reach Package.swift as before.
 *
 * The background builds, and what VSXcode keeps of the compiler arguments Xcode prints, are checked on a temp copy of
 * the check's own project (scripts/fixtures/background-build/), whose build waits in a script phase while a marker
 * file exists (at the start of its second target for one marker, at the end of its main target for another): with a
 * debug session active nothing is built; the session's end starts the build that is owed; that build's lines give
 * the targets it compiled Xcode's own arguments and add the package's target, and no build follows; a build whose
 * lines say what is kept makes the client name the active document again until a prepare request comes; a
 * project-file change puts a target's translation back until a build has compiled it again; a failed build's error
 * is named in the log; a second activation serves what the first kept; and Clean DerivedData and the extension's
 * deactivate stop a running build before they go on, and keep nothing it printed.
 *
 * momc, xcodebuild -list and those builds run for real, so a full Xcode with Swift 6.4 or later is required. The
 * index and codegen folders the temp workspaces get under ~/Library/Developer/VSCode are removed. Clean DerivedData
 * offers what is under the real ~/Library/Developer/VSCode/DerivedData: the check makes an empty folder there for the
 * fixture's scheme, picks that scheme by its label, confirms only a dialog that names it, and leaves those cases out
 * when such a folder already exists. The background builds write into a folder there named for their scheme,
 * VSXcodeCheckMain: those cases are left out when a folder named VSXcodeCheck… exists already, and theirs is removed.
 *
 * Usage: npm run test:language-support
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { runSteps } = require('./lib/extension-harness.js');

const REPO = path.resolve(__dirname, '..');
const OUT = path.join(REPO, 'out');
const { indexPathForWorkspace, derivedDataPathForScheme, derivedDataBasePath } = require(path.join(OUT, 'utils', 'destination.js'));
const { derivedSourcesPathForWorkspace, workspaceKey } = require(path.join(OUT, 'utils', 'coreDataCodegen.js'));
const { readRecord, recordFile } = require(path.join(OUT, 'buildServer', 'xcodeArguments.js'));

const PROJECT = 'SyncApp.xcodeproj/project.xcproj';
const SYNC_APP = fs.readFileSync(path.join(__dirname, 'fixtures', 'xcproj', 'synchronized.xcproj.txt'), 'utf8');
const IN_MEMORY = { VSXCODE_IN_MEMORY: '1' };
const PROJECT_CHANGED = { glob: '**/*.xcproj', event: 'change', relative: PROJECT };
const MODEL = 'SyncApp/Model.xcdatamodeld';
const CLASSES = ['generated:Item+CoreDataClass.swift', 'generated:Item+CoreDataProperties.swift', 'generated:Model+CoreDataModel.swift'];
const model = (entities) => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<model type="com.apple.IDECoreDataModeler.DataModel" documentVersion="1.0" lastSavedToolsVersion="22522" systemVersion="23C71" minimumToolsVersion="Automatic" sourceLanguage="Swift" userDefinedModelVersionIdentifier="">
${entities.map((name) => `    <entity name="${name}" representedClassName="${name}" syncable="YES" codeGenerationType="class">
        <attribute name="title" optional="YES" attributeType="String"/>
    </entity>`).join('\n')}
</model>
`;

let failures = 0;
function report(ok, label, detail) {
    console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}${detail !== undefined && detail !== '' ? `  (${detail})` : ''}`);
    if (!ok) { failures += 1; }
}

/** `text` with `from` replaced by `to`, which must occur exactly once. */
function replaceOnce(text, from, to) {
    const count = text.split(from).length - 1;
    if (count !== 1) { throw new Error(`the fixture holds ${count} of ${JSON.stringify(from)}, not one`); }
    return text.replace(from, () => to);
}

const workspaces = [];
/** A temp workspace with the SyncApp project, one file in its synchronized folder and one in its group. */
function makeWorkspace(project = SYNC_APP) {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vsxcode-language-support-')));
    const workspace = { root, statePath: path.join(root, '..', `${path.basename(root)}-state.json`) };
    const write = (relative, contents) => {
        fs.mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
        fs.writeFileSync(path.join(root, relative), contents);
    };
    write(PROJECT, project);
    write('SyncApp/ContentView.swift', 'struct ContentView {}\n');
    write('Extras/Helper.swift', 'enum Helper {}\n');
    workspace.write = write;
    workspaces.push(workspace);
    return workspace;
}

const events = (result, what) => (result.events || []).filter((event) => event.type === 'language' && (what === undefined || event.what === what));
const views = (result) => events(result, 'view').map((event) => event.targets[0]);
const lastView = (result) => views(result).pop();
const refreshed = (result) => (result.log || []).filter((line) => /\[language\] .*build graph refreshed/.test(line));
const crashes = (result) => (result.events || []).filter((event) => event.type === 'threw' || event.type === 'rejection');
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
/** The graph lists sources by full path, which puts generated files (under the home folder) wherever that falls: only the set is compared. */
const sameSources = (sources, expected) => same([...(sources || [])].sort(), [...expected].sort());
const run = (workspace, steps, standIn = {}) => runSteps(workspace, steps, { environment: IN_MEMORY, languageClient: standIn });
/** The generated classes of the workspace's one target, with their modification times. */
function generatedTimes(workspace) {
    const folder = path.join(derivedSourcesPathForWorkspace(workspace.root), 'SyncApp');
    try {
        return Object.fromEntries(fs.readdirSync(folder).filter((name) => name.endsWith('.swift')).sort().map((name) => [name, fs.statSync(path.join(folder, name)).mtimeMs]));
    } catch {
        return {};
    }
}
/** What the steps left in the workspace that the check did not put there itself. */
function written(results, allowed) {
    return [...new Set(results.flatMap((result) => result.changed || []))].filter((file) => !allowed.some((entry) => file === entry || file.startsWith(`${entry}/`)));
}
function noCrash(results, label) {
    const found = results.flatMap(crashes);
    report(found.length === 0, `${label}: nothing throws`, found.map((event) => String(event.error || event.reason).split('\n')[0]).join(' | ').slice(0, 300));
}

const BASE_SOURCES = ['Extras/Helper.swift', 'SyncApp/ContentView.swift'];

function activation() {
    console.log('activation');
    const workspace = makeWorkspace();
    const [open] = run(workspace, [{ kind: 'activate' }]);
    noCrash([open], 'activation');
    const view = lastView(open);
    report(events(open, 'started').length === 1 && views(open).length === 1, 'the stand-in is started once and asks once');
    report(view !== undefined && view.name === 'SyncApp' && same(view.sources, BASE_SOURCES) && /-simulator$/.test(view.triple || ''),
        "it gets the fixture's target for a simulator", view ? `${view.sources.join(', ')}; ${view.triple}` : 'no view');
    report(written([open], []).length === 0, 'and the workspace holds no new file', written([open], []).join(', '));
}

function whileStarting() {
    console.log('a project-file event while the start is under way');
    const workspace = makeWorkspace();
    run(workspace, [{ kind: 'activate' }]);
    // The second activation has a stored selection, so the start begins at once; the stand-in holds it for 1.5 s, and the
    // project file gets a compilation condition 0.7 s in, after the start has read it.
    const edited = replaceOnce(SYNC_APP, '    "SDKROOT": "iphoneos",\n', '    "SDKROOT": "iphoneos",\n    "SWIFT_ACTIVE_COMPILATION_CONDITIONS": "LATE",\n');
    const [reopen] = run(workspace, [
        { kind: 'activate', during: { afterMs: 700, write: { relative: PROJECT, contents: edited }, ...PROJECT_CHANGED } }
    ], { startDelayMs: 1500 });
    noCrash([reopen], 'while starting');
    const seen = views(reopen);
    report(seen.length === 2 && !seen[0].conditions.includes('LATE') && seen[1].conditions.includes('LATE'),
        'the start serves what it read, and the refresh asked for meanwhile brings the change', seen.map((view) => view.conditions.join('+') || 'none').join(' then '));
    report(events(reopen, 'notice').length === 1 && refreshed(reopen).length === 1, 'with one refresh and one notice', `${refreshed(reopen).length} refresh(es), ${events(reopen, 'notice').length} notice(s)`);
}

function selection() {
    console.log('a device pick');
    // A project that builds for macOS too, so the picker has a My Mac entry and the graph computes the target for macOS.
    const workspace = makeWorkspace(replaceOnce(SYNC_APP, '    "SDKROOT": "iphoneos",\n', '    "SDKROOT": "iphoneos",\n    "SUPPORTED_PLATFORMS": "iphoneos iphonesimulator macosx",\n'));
    // The stand-in asks to prepare after the notice the pick brings, as SourceKit-LSP does after a changed model.
    const [open, pick] = run(workspace, [
        { kind: 'activate' },
        { kind: 'command', id: 'vsxcode.sidebar.selectSimulator', inputs: ['My Mac'] }
    ], { prepareOnNotice: true });
    noCrash([open, pick], 'device pick');
    const view = lastView(pick);
    report(/-simulator$/.test((lastView(open) || {}).triple || '') && view !== undefined && /-apple-macos/.test(view.triple || ''),
        'My Mac brings a macOS triple', `${(lastView(open) || {}).triple} then ${view && view.triple}`);
    report(events(pick, 'notice').length === 1 && refreshed(pick).length === 1, 'with one refresh and one notice',
        `${refreshed(pick).length} refresh(es), ${events(pick, 'notice').length} notice(s)`);
    report(events(pick, 'prepare answered').length === 1 && ![...(open.log || []), ...(pick.log || [])].some((line) => /background build/.test(line)),
        'a prepare request for My Mac is answered and no build runs in the background',
        `${events(pick, 'prepare answered').length} answer(s)`);
    report(written([open, pick], []).length === 0, 'and nothing is written in the workspace', written([open, pick], []).join(', '));
}

function filesOnDisk() {
    console.log('files on disk');
    const workspace = makeWorkspace();
    const created = (relative) => ({ kind: 'fire', write: { relative, contents: 'struct Some {}\n' }, glob: '**/*', event: 'create', relative });
    const added = ['SyncApp/Added.swift', 'SyncApp/.hidden/In.swift', 'SyncApp/node_modules/In.swift'];
    const results = run(workspace, [
        { kind: 'activate' },
        ...added.map(created),
        created('Elsewhere/Out.swift'),
        // A file of the target saved: the build output is older now, the target's files are the same.
        { kind: 'fire', write: { relative: 'SyncApp/ContentView.swift', contents: 'struct ContentView { let saved = true }\n' }, glob: '**/*', event: 'change', relative: 'SyncApp/ContentView.swift' },
        { kind: 'fires', events: added.map((relative) => ({ remove: relative, glob: '**/*', event: 'delete', relative })) }
    ]);
    noCrash(results, 'files');
    const [, first, hidden, modules, outside, saved, removed] = results;
    for (const [index, result] of [first, hidden, modules].entries()) {
        const view = lastView(result);
        const expected = [...BASE_SOURCES, ...added.slice(0, index + 1)].sort();
        report(events(result, 'notice').length === 1 && view !== undefined && same(view.sources, expected),
            `${added[index]} joins the target with one notice`, view ? view.sources.join(', ') : `${events(result, 'notice').length} notice(s)`);
    }
    report(events(outside, 'notice').length === 0 && refreshed(outside).length === 0, 'a file outside every synchronized folder starts no refresh',
        `${refreshed(outside).length} refresh(es)`);
    report(events(saved, 'notice').length === 0 && refreshed(saved).length === 0, 'a Swift file changed in a synchronized folder starts none either',
        `${refreshed(saved).length} refresh(es), ${events(saved, 'notice').length} notice(s)`);
    const view = lastView(removed);
    report(events(removed, 'notice').length === 1 && refreshed(removed).length === 1 && view !== undefined && same(view.sources, BASE_SOURCES),
        'deleting the three brings the old list back with one refresh', view ? view.sources.join(', ') : `${refreshed(removed).length} refresh(es)`);
    const ownWrites = [...added, 'Elsewhere/Out.swift', 'SyncApp/ContentView.swift'];
    report(written(results, ownWrites).length === 0, 'and nothing else is written in the workspace', written(results, ownWrites).join(', '));
}

function projectFile() {
    console.log('the project file');
    const workspace = makeWorkspace();
    const results = run(workspace, [
        { kind: 'activate' },
        // The command writes the project file; a real window's watcher then reports the change.
        { kind: 'command', id: 'vsxcode.sidebar.changeSwiftVersion', inputs: ['Swift 5'] },
        { kind: 'fire', ...PROJECT_CHANGED },
        { kind: 'fire', ...PROJECT_CHANGED }
    ]);
    noCrash(results, 'project file');
    const [open, command, changed, unchanged] = results;
    const before = (lastView(open) || {}).swiftVersion;
    const view = lastView(changed);
    report((command.changed || []).includes(PROJECT) && events(changed, 'notice').length === 1 && view !== undefined && view.swiftVersion === '5' && before !== '5',
        'a Swift version change reaches the arguments with one notice', `${before} then ${view && view.swiftVersion}`);
    report(events(unchanged, 'notice').length === 0 && refreshed(unchanged).length === 1 && /unchanged/.test(refreshed(unchanged)[0]),
        'a project-file event with nothing changed refreshes and sends no notice', refreshed(unchanged).map((line) => line.replace(/^.*\[language\] /, '')).join(' | '));
    report(written(results, [PROJECT]).length === 0, 'and only the project file is written', written(results, [PROJECT]).join(', '));
}

function coreData() {
    console.log('Core Data classes');
    const workspace = makeWorkspace();
    const bundle = [
        { write: { relative: `${MODEL}/Model.xcdatamodel/contents`, contents: model(['Item']) }, glob: '**/*.xcdatamodeld', event: 'create', relative: MODEL },
        { glob: '**/*', event: 'create', relative: MODEL }
    ];
    const results = run(workspace, [
        { kind: 'activate' },
        { kind: 'fires', events: bundle }
    ]);
    noCrash(results, 'Core Data');
    const view = lastView(results[1]);
    report(view !== undefined && sameSources(view.sources, [...BASE_SOURCES, ...CLASSES]), 'a model bundle brings its three generated files into the target',
        view ? view.sources.join(', ') : 'no view');
    const first = generatedTimes(workspace);

    // A refresh for another reason, then an entity added while three more events arrive during the generation.
    const more = run(workspace, [
        { kind: 'activate' },
        { kind: 'fire', write: { relative: 'SyncApp/Later.swift', contents: 'struct Later {}\n' }, glob: '**/*', event: 'create', relative: 'SyncApp/Later.swift' }
    ]);
    noCrash(more, 'Core Data, again');
    report(sameSources(views(more[0])[0] && views(more[0])[0].sources, [...BASE_SOURCES, ...CLASSES]) && events(more[0], 'notice').length === 0,
        'a second activation serves the classes from its first answer, with no notice', `${events(more[0], 'notice').length} notice(s)`);
    report(same(generatedTimes(workspace), first) && Object.keys(first).length === 3, 'and neither it nor a refresh for another reason runs momc again');

    const edited = run(workspace, [
        { kind: 'activate' },
        { kind: 'fires', events: [
            { write: { relative: `${MODEL}/Model.xcdatamodel/contents`, contents: model(['Item', 'Other']) }, glob: '**/*.xcdatamodeld/**', event: 'change', relative: `${MODEL}/Model.xcdatamodel/contents` },
            // The model watcher waits 500 ms, then momc runs for a third of a second: these arrive during it.
            ...[600, 650, 700].map((afterMs) => ({ afterMs, ...PROJECT_CHANGED }))
        ] }
    ]);
    noCrash(edited, 'Core Data, edited');
    const after = lastView(edited[1]);
    report(after !== undefined && after.sources.includes('generated:Other+CoreDataClass.swift') && generatedTimes(workspace)['Item+CoreDataClass.swift'] !== first['Item+CoreDataClass.swift'],
        'an entity added to the model brings its class, generated anew', after ? after.sources.filter((source) => source.startsWith('generated:')).join(', ') : 'no view');
    report(refreshed(edited[1]).length === 2, 'three events during that refresh are folded into one more', `${refreshed(edited[1]).length} refresh(es)`);

    // With the window closed: the next start can't serve classes of a model that changed, and doesn't wait for momc.
    workspace.write(`${MODEL}/Model.xcdatamodel/contents`, model(['Item']));
    const [stale] = run(workspace, [{ kind: 'activate' }]);
    const seen = views(stale);
    report(seen.length === 2 && !seen[0].sources.some((source) => source.startsWith('generated:')) && sameSources(seen[1].sources, [...BASE_SOURCES, 'SyncApp/Later.swift', ...CLASSES])
        && events(stale, 'notice').length === 1, 'a model changed while the window was closed: the start goes ahead without its classes and one notice brings them',
        seen.map((entry) => entry.sources.filter((source) => source.startsWith('generated:')).length).join(' then '));

    const removed = run(workspace, [
        { kind: 'activate' },
        { kind: 'fires', events: [
            { removeTree: MODEL, glob: '**/*.xcdatamodeld', event: 'delete', relative: MODEL },
            { glob: '**/*', event: 'delete', relative: MODEL }
        ] }
    ]);
    noCrash(removed, 'Core Data, removed');
    const gone = lastView(removed[1]);
    report(gone !== undefined && !gone.sources.some((source) => source.startsWith('generated:')) && !fs.existsSync(path.join(derivedSourcesPathForWorkspace(workspace.root), 'SyncApp')),
        'removing the bundle takes the classes out and prunes their folder', gone ? gone.sources.join(', ') : 'no view');
    const all = [...results, ...more, ...edited, stale, ...removed];
    report(written(all, [PROJECT, MODEL, 'SyncApp/Later.swift']).length === 0, 'and nothing but the project file is written in the workspace', written(all, [PROJECT, MODEL, 'SyncApp/Later.swift']).join(', '));
}

function cleanDerivedData() {
    console.log('Clean DerivedData');
    // The command lists the scheme folders under the real DerivedData base: with the fixture's own there, the answers
    // below can only name that one.
    const schemeFolder = derivedDataPathForScheme('SyncApp');
    if (fs.existsSync(schemeFolder)) {
        console.log(`  NOTE  ${schemeFolder} exists already, so these cases are left out: the check deletes nothing it did not make`);
        return;
    }
    // The confirmation is given only to the dialog that names the fixture's scheme: with any other pick, "all schemes"
    // above all, the dialog is dismissed and nothing is deleted.
    const clean = { kind: 'command', id: 'vsxcode.sidebar.cleanDerivedData', inputs: ['Clean "SyncApp"'], answers: [{ answer: 'Delete', when: 'scheme "SyncApp"' }] };
    const prepare = () => {
        const workspace = makeWorkspace();
        run(workspace, [{ kind: 'activate' }]);
        const stored = JSON.parse(fs.readFileSync(workspace.statePath, 'utf8')).buildTaskConfig;
        if (!stored || stored.schemeName !== 'SyncApp') {
            throw new Error(`the stored scheme is ${stored && stored.schemeName}, not the fixture's: Clean DerivedData is not run`);
        }
        const sentinel = path.join(indexPathForWorkspace(workspace.root), 'index-store', 'sentinel');
        fs.mkdirSync(path.dirname(sentinel), { recursive: true });
        fs.writeFileSync(sentinel, 'x');
        fs.mkdirSync(schemeFolder, { recursive: true });
        return { workspace, sentinel };
    };
    try {
        let { workspace, sentinel } = prepare();
        let results = run(workspace, [{ kind: 'activate' }, clean]);
        noCrash(results, 'clean');
        report(!fs.existsSync(sentinel) && !fs.existsSync(schemeFolder), "the scheme's folder and the workspace's index go");
        report(same(events(results[1]).filter((event) => ['stop', 'starting', 'started'].includes(event.what)).map((event) => event.what), ['stop', 'starting', 'started']),
            'between one stop of the language support and one new start', events(results[1]).map((event) => event.what).join(', '));

        ({ workspace, sentinel } = prepare());
        results = run(workspace, [{ kind: 'activate' }, clean], { processOutlivesStop: true, watch: sentinel });
        noCrash(results, 'clean, with a server that outlives its stop');
        const order = events(results[1]).map((event) => event.what);
        const kill = events(results[1], 'kill')[0];
        report(kill !== undefined && kill.signal === 'SIGKILL' && kill.watched === true && !fs.existsSync(sentinel) && order.indexOf('kill') < order.indexOf('starting'),
            'a server that outlives its stop is killed before the index goes and before the new start', order.join(', '));

        ({ workspace, sentinel } = prepare());
        results = run(workspace, [{ kind: 'activate' }, clean], { failStart: 2 });
        noCrash(results, 'clean, with a start that fails');
        report((results[1].log || []).some((line) => /in-memory mode could not start again: .*; using the generated package/.test(line))
            && fs.existsSync(path.join(workspace.root, 'Package.swift')), 'a new start that fails is logged and the package is generated');
    } finally {
        fs.rmSync(schemeFolder, { recursive: true, force: true });
    }
}

function backgroundBuilds() {
    console.log('background builds');
    const base = derivedDataBasePath();
    const taken = fs.existsSync(base) ? fs.readdirSync(base).filter((name) => name.startsWith('VSXcodeCheck')) : [];
    if (taken.length > 0) {
        console.log(`  NOTE  ${base} holds ${taken.join(', ')} already, so these cases are left out: the check builds into and deletes only a folder it made`);
        return;
    }
    const SCHEME = 'VSXcodeCheckMain';
    const schemeFolder = derivedDataPathForScheme(SCHEME);

    // The check's own project. Its build waits in a script phase while a marker exists: at its start, before anything
    // is compiled, for the first marker, and at its end, after every target has been compiled, for the second.
    // xcodebuild prints no other task's lines while a script phase runs, so only a build that waits at its end has
    // printed what it compiled.
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vsxcode-language-support-')));
    const workspace = { root, statePath: path.join(root, '..', `${path.basename(root)}-state.json`) };
    const marker = path.join(root, '..', `${path.basename(root)}-wait`);
    const afterMarker = `${marker}-after`;
    const write = (relative, contents) => {
        fs.mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
        fs.writeFileSync(path.join(root, relative), contents);
    };
    const fixture = path.join(__dirname, 'fixtures', 'background-build');
    const PROJECT_FILE = 'VSXcodeCheck.xcodeproj/project.xcproj';
    const project = replaceOnce(replaceOnce(fs.readFileSync(path.join(fixture, 'VSXcodeCheck.xcproj.txt'), 'utf8'), '__WAIT_MARKER__', marker), '__WAIT_AFTER_MARKER__', afterMarker);
    write(PROJECT_FILE, project);
    const sources = {
        ...JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'build-server', 'sources.json'), 'utf8')).files,
        ...JSON.parse(fs.readFileSync(path.join(fixture, 'sources.json'), 'utf8')).files
    };
    for (const [relative, contents] of Object.entries(sources)) { write(relative, contents); }
    workspaces.push(workspace);

    // The xcodebuild processes for the scheme's build folder. Not everything that names the folder: the fixture's
    // waiting script lives in it and outlives a stopped build until its marker goes. In parts, joined in the harness,
    // whose own command line must not match.
    const named = ['xcodebuild.*DerivedData', SCHEME];
    const sentinel = [base, SCHEME, 'put-there-by-the-check'];
    const MAIN = 'VSXcodeCheckMain';
    const KIT = 'VSXcodeCheckKit';
    const PROBE = 'VSXcodeCheckProbe';
    const PACKAGE = 'VSXcodeCheckPackage/VSXcodeCheckPackage';
    const USES = 'Main/UsesKit.swift';
    const GREETER = 'VSXcodeCheckPackage/Sources/VSXcodeCheckPackage/Greeter.swift';
    const WORDS = 'VSXcodeCheckPackage/Sources/VSXcodeCheckPackage/Words.swift';
    const change = (relative, contents) => ({ kind: 'fire', write: { relative, contents }, glob: '**/*', event: 'change', relative });
    const saved = (count) => change('Kit/Kit.swift', `${sources['Kit/Kit.swift']}// saved ${count}\n`);
    const sessionEnds = (untilLog) => [{ kind: 'debug', active: true }, { kind: 'debug', active: false, untilLog }];
    const STARTED = 'background build started';
    const ENDED = 'background build ended';
    const RECORDED = '\\[xcode-arguments\\]: build graph refreshed';
    // What VSXcode keeps of Xcode's arguments for this workspace, in the scheme's build folder.
    const recordPath = recordFile(schemeFolder, workspaceKey(root));
    const recordParts = [base, SCHEME, path.relative(schemeFolder, recordPath)];
    // The main target gets one more compilation condition: what VSXcode translates for it changes.
    const withCondition = replaceOnce(project, '"PRODUCT_BUNDLE_IDENTIFIER": "com.example.check.main",',
        '"PRODUCT_BUNDLE_IDENTIFIER": "com.example.check.main",\n        "SWIFT_ACTIVE_COMPILATION_CONDITIONS": "EXTRA $(inherited)",');
    const clean = { kind: 'command', id: 'vsxcode.sidebar.cleanDerivedData', inputs: [`Clean "${SCHEME}"`], answers: [{ answer: 'Delete', when: `scheme "${SCHEME}"` }] };
    try {
        // A first activation stores the selection; with a debug session active it builds nothing.
        const [stored] = runSteps(workspace, [{ kind: 'activate' }], { environment: IN_MEMORY, languageClient: { debugSession: true } });
        noCrash([stored], 'background builds, the first activation');
        const config = JSON.parse(fs.readFileSync(workspace.statePath, 'utf8')).buildTaskConfig;
        if (!config || config.schemeName !== SCHEME || config.destinationType !== 'simulator') {
            throw new Error(`the stored selection is ${config && `${config.schemeName} for ${config.destinationType}`}, not the fixture's scheme for a simulator: no build is run`);
        }
        report(!fs.existsSync(schemeFolder) && !(stored.log || []).some((line) => /background build/.test(line)), 'an activation during a debug session builds nothing');

        fs.writeFileSync(marker, '');
        const results = runSteps(workspace, [
            /*  0 */ { kind: 'activate' },
            /*  1 */ { kind: 'debug', active: false, untilLog: STARTED },
            /*  2 */ { kind: 'processes', named },
            /*  3 */ { kind: 'file', remove: marker, untilLog: RECORDED },
            /*  4 */ saved(1),
            /*  5, 6 */ ...sessionEnds(ENDED),
            /*  7 */ saved(2),
            /*  8, 9 */ ...sessionEnds(ENDED),
            /* 10 */ { kind: 'fire', write: { relative: PROJECT_FILE, contents: withCondition }, glob: '**/*.xcproj', event: 'change', relative: PROJECT_FILE },
            /* 11, 12 */ ...sessionEnds(RECORDED),
            /* 13 */ change(USES, `${sources[USES]}let broken: Int = "text"\n`),
            /* 14, 15 */ ...sessionEnds(ENDED),
            /* 16 */ change(USES, sources[USES]),
            /* 17 */ { kind: 'deactivate' }
        ], {
            environment: IN_MEMORY, timeoutMs: 600000,
            // It asks to prepare at its first start, after the second notice (the one a changed model brings, after
            // which SourceKit-LSP prepares by itself), and from the fourth notice on whenever the active document is named.
            languageClient: { debugSession: true, activeDocument: USES, prepareAtStart: 1, prepareOnNoticeNumber: 2, prepareOnNameFromNotice: 4 }
        });
        noCrash(results, 'background builds');
        let logOf = (index) => (results[index] && results[index].log) || [];
        let has = (index, pattern) => logOf(index).some((line) => pattern.test(line));
        let count = (index) => (((results[index] || {}).events || []).find((event) => event.type === 'processes') || {}).count;
        const names = (index) => events(results[index] || {}, 'sent').filter((event) => event.method === 'window/didChangeActiveDocument');
        // Every target of a view, where the other cases look at the one target of their project.
        const targetsOf = (result) => events(result || {}, 'view').map((event) => event.targets);
        const lastTargets = (result) => targetsOf(result).pop();
        const target = (view, name) => (view || []).find((entry) => entry.name === name) || {};
        const shape = (view) => (view || []).map((entry) => `${entry.name}${entry.fromXcode ? ' (Xcode)' : ''}`).join(', ');

        report(events(results[0], 'prepare answered').length === 1 && !has(0, /background build/),
            'with a debug session active a prepare request is answered and nothing is built');
        const atStart = lastTargets(results[0]);
        report(atStart !== undefined && atStart.length === 3 && atStart.every((entry) => entry.fromXcode === false),
            'the three targets have the arguments VSXcode translates', shape(atStart));
        report(has(1, /background build started: your build or run ended and the workspace changed meanwhile/) && count(2) > 0,
            'the session changing to none starts the build that is owed', `${count(2)} xcodebuild process(es) for the build folder`);

        // The first build: its lines are new to the record.
        const recorded = lastTargets(results[3]);
        report(has(3, /background build ended: exit 0/) && events(results[3], 'notice').length === 2,
            'when it ends two change notices go out: the one that makes open files look again, and the changed arguments\'',
            logOf(3).filter((line) => /background build|build graph/.test(line)).join(' | ').slice(0, 220));
        report(has(3, /\[xcode-arguments\]: build graph refreshed, 4 target\(s\), 3 with Xcode's arguments, changed/)
            && target(recorded, MAIN).fromXcode === true && target(recorded, KIT).fromXcode === true && target(recorded, PROBE).fromXcode === false,
            "the targets the build compiled now have Xcode's own arguments, the one it didn't keeps the translation", shape(recorded));
        const ofPackage = target(recorded, PACKAGE);
        report(same(ofPackage.sources, [GREETER, WORDS]) && ofPackage.fromXcode === true && same(ofPackage.tags, []) && (target(recorded, MAIN).dependencies || []).includes(PACKAGE)
            && !(target(recorded, KIT).dependencies || []).includes(PACKAGE),
            "the package's target has joined, with its two files named as the workspace names them, and the target that uses the package depends on it",
            `${(ofPackage.sources || []).join(', ')}; ${MAIN} depends on ${(target(recorded, MAIN).dependencies || []).join(', ')}`);
        const caches = new Set((recorded || []).map((entry) => entry.moduleCache));
        report(caches.size === 1 && String([...caches][0]).startsWith(indexPathForWorkspace(root)), "every target, Xcode's arguments or not, uses the workspace's own module cache");
        report(events(results[3], 'prepare answered').length === 1 && !has(3, /background build started/) && !has(4, /background build started/),
            'the prepare request that follows the changed arguments is answered, and no build follows: nothing changed that a build would take up',
            `${events(results[3], 'prepare answered').length} request(s) answered`);
        const kept = readRecord(recordPath);
        const keptFor = Object.keys(kept.folders['Debug-iphonesimulator'] || {}).map((key) => key.split('\t').slice(0, 2).join('/')).sort();
        report(same(keptFor, [`VSXcodeCheck/${KIT}`, `VSXcodeCheck/${MAIN}`, PACKAGE].sort()), "the lines are kept in the scheme's build folder, in a file named for this workspace",
            `${path.relative(schemeFolder, recordPath)}: ${keptFor.join(', ')}`);

        // The second: its lines say what the record holds.
        // The name and the notice travel on different connections: which of the two the stand-in gets first is open.
        const first = names(6);
        const notice = events(results[6], 'notice')[0];
        const after = notice && first.length > 0 && Math.abs(notice.at - first[0].at) < 200 ? first.map((event) => event.at - first[0].at) : [];
        report(has(6, /background build ended: exit 0/) && events(results[6], 'notice').length === 1 && !has(6, /build graph refreshed/),
            'a build whose lines say what is kept brings one change notice and no refresh',
            logOf(6).filter((line) => /background build|build graph/.test(line)).join(' | ').slice(0, 200));
        report(first.length === 3 && first.every((event) => event.document === USES) && after[1] >= 200 && after[1] < 700 && after[2] >= 900 && after[2] < 2000
            && events(results[6], 'prepare asked').length === 0,
            'and with no prepare request following, the active document is named three times: at once, 250 ms and 1 s later',
            `${first.length} time(s), ${after.map((ms) => `+${ms} ms`).join(', ')}`);

        // The stand-in gets the name before the notice it belongs to (the notice comes over the socket), so the first
        // name prepares nothing; the one 250 ms later finds the notice taken and brings the prepare request.
        const second = names(9);
        const gap = second.length > 1 ? second[1].at - second[0].at : -1;
        report(has(9, /background build ended: exit 0/) && events(results[9], 'notice').length === 1 && second.length === 2 && gap >= 200 && gap < 700
            && events(results[9], 'prepare answered').length === 1,
            'a name that arrives before its notice prepares nothing, the next one brings the prepare request, and it is not named a third time',
            `${second.length} time(s), +${gap} ms, ${events(results[9], 'prepare answered').length} request(s) answered`);
        report(!has(4, /build graph refreshed/) && events(results[4], 'notice').length === 0, 'the saved file itself brought no refresh and no notice');

        // The project file changes what VSXcode translates for the main target.
        const translatedAgain = lastTargets(results[10]);
        report(target(translatedAgain, MAIN).fromXcode === false && (target(translatedAgain, MAIN).conditions || []).includes('EXTRA')
            && target(translatedAgain, KIT).fromXcode === true && target(translatedAgain, PACKAGE).fromXcode === true
            && has(10, /build graph refreshed, 4 target\(s\), 2 with Xcode's arguments, changed/),
            'a project-file change that alters a target\'s flags puts its translation back, and leaves the other targets Xcode\'s arguments',
            `${shape(translatedAgain)}; ${(target(translatedAgain, MAIN).conditions || []).join(' ')}`);
        const compiledAgain = lastTargets(results[12]);
        report(has(12, /background build started: your build or run ended and the workspace changed meanwhile/) && target(compiledAgain, MAIN).fromXcode === true
            && (target(compiledAgain, MAIN).conditions || []).includes('EXTRA'),
            "until the next build has compiled the target: then Xcode's arguments are back, with the change",
            `${shape(compiledAgain)}; ${(target(compiledAgain, MAIN).conditions || []).join(' ')}`);

        const failed = logOf(15).find((line) => /background build ended/.test(line)) || '';
        report(/background build ended: exit 65 after [\d.]+ s: .*UsesKit\.swift:\d+:\d+: error: cannot convert value of type 'String' to specified type 'Int'/.test(failed),
            "a build that fails names the first error of its output in VSXcode's log", failed.replace(root, '<workspace>').slice(0, 220));

        // ── A second activation: the lines kept by the first serve from the first answer on ──
        // The package's objects, wherever this Xcode puts them: one is rewritten when the package's file is compiled.
        const objects = [];
        const walk = (folder) => {
            for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
                const full = path.join(folder, entry.name);
                if (entry.isDirectory()) { walk(full); } else if (entry.name.endsWith('.o') && full.includes('VSXcodeCheckPackage.build')) { objects.push(full); }
            }
        };
        walk(path.join(schemeFolder, 'Build', 'Intermediates.noindex'));
        const inParts = (file) => [base, SCHEME, path.relative(schemeFolder, file)];
        // From here a build waits at its end: it has compiled what changed and printed the lines.
        fs.writeFileSync(afterMarker, '');
        const again = runSteps(workspace, [
            /*  0 */ { kind: 'activate' },
            // A save that changes code: the compiler leaves an object file alone whose contents a save doesn't change.
            /*  1 */ change(GREETER, `${sources[GREETER]}public let vsxcodeCheckSaved = 1\n`),
            /*  2, 3 */ ...sessionEnds(STARTED),
            /*  4 */ { kind: 'file', untilNewer: { files: objects.map(inParts), than: path.join(root, GREETER) } },
            /*  5 */ { kind: 'file', write: sentinel },
            /*  6 */ { kind: 'processes', named },
            /*  7 */ clean,
            /*  8 */ { kind: 'processes', named },
            /*  9 */ { kind: 'file', exists: [recordParts, [base, SCHEME]] },
            /* 10 */ saved(3),
            /* 11, 12 */ ...sessionEnds(STARTED),
            /* 13 */ { kind: 'file', untilNewer: { files: objects.map(inParts), than: path.join(root, 'Kit/Kit.swift') } },
            /* 14 */ { kind: 'processes', named },
            /* 15 */ { kind: 'deactivate' },
            /* 16 */ { kind: 'processes', named }
        ], {
            environment: IN_MEMORY, timeoutMs: 420000,
            languageClient: { debugSession: true, activeDocument: USES, prepareAtStart: 1, watchGone: sentinel }
        });
        noCrash(again, 'background builds, the second activation');
        logOf = (index) => (again[index] && again[index].log) || [];
        has = (index, pattern) => logOf(index).some((line) => pattern.test(line));
        count = (index) => (((again[index] || {}).events || []).find((event) => event.type === 'processes') || {}).count;

        const served = targetsOf(again[0])[0];
        report(target(served, MAIN).fromXcode === true && (target(served, MAIN).conditions || []).includes('EXTRA') && target(served, KIT).fromXcode === true
            && same(target(served, PACKAGE).sources, [GREETER, WORDS]) && target(served, PROBE).fromXcode === false
            && has(0, /serves .* from VSXcode's build server: 4 target\(s\), 3 with Xcode's arguments for simulator/),
            "a second activation serves Xcode's arguments and the package's target from its first answer", shape(served));

        const sequence = (again[7] || {}).sequence || [];
        const stopped = sequence.findIndex((entry) => /log: .*background build stopped after [\d.]+ s: the language support stops/.test(entry));
        const gone = sequence.indexOf('gone');
        const linesRead = (line) => Number((/the language support stops; (\d+) driver line\(s\) read/.exec(line || '') || [])[1]);
        const read = linesRead(sequence[stopped]);
        const compiled = ((again[4] || {}).events || []).find((event) => event.type === 'newer') || {};
        report(count(6) > 0 && stopped !== -1 && gone !== -1 && stopped < gone,
            'Clean DerivedData stops the running build before it deletes the build folder', `${count(6)} process(es) before; stopped at ${stopped}, deleted at ${gone} of ${sequence.length}`);
        report(compiled.found === true && read >= 1, "that build had compiled the package's changed file and printed its driver line, which the stopped build's log line counts",
            `${read} driver line(s) read`);
        const left = ((again[9] || {}).events || []).find((event) => event.type === 'exists') || { found: [] };
        report(count(8) === 0 && !fs.existsSync(path.join(...sentinel)) && same(left.found, [false, false]),
            'when the command returns no xcodebuild runs for the build folder, and neither the folder nor the kept arguments are there: a stopped build files nothing',
            `${count(8)} process(es); the file ${left.found[0] ? 'exists' : 'is gone'}, the folder ${left.found[1] ? 'exists' : 'is gone'}`);
        const afterClean = lastTargets(again[7]);
        report(same(events(again[7]).filter((event) => ['stop', 'starting', 'started'].includes(event.what)).map((event) => event.what), ['stop', 'starting', 'started'])
            && afterClean !== undefined && afterClean.length === 3 && afterClean.every((entry) => entry.fromXcode === false),
            'one new start follows, back on the translated arguments', `${events(again[7]).map((event) => event.what).join(', ')}; ${shape(afterClean)}`);

        report(has(12, /background build started/) && count(14) > 0 && has(15, /background build stopped after [\d.]+ s: the language support stops/) && count(16) === 0,
            "the extension's deactivate stops a running build, and no xcodebuild runs for the build folder afterwards", `${count(14)} then ${count(16)} process(es)`);
        const lastRead = linesRead(logOf(15).find((line) => /background build stopped/.test(line)));
        report(lastRead >= 1 && !fs.existsSync(recordPath), 'and the lines that build had printed are not kept: nothing is filed once the stop has begun', `${lastRead} driver line(s) read`);
        const ownWrites = ['Kit/Kit.swift', USES, GREETER, PROJECT_FILE, 'VSXcodeCheck.xcodeproj/project.xcworkspace'];
        report(written([stored, ...results, ...again], ownWrites).length === 0, "and nothing but the check's own saves and xcodebuild's own folder is written in the workspace",
            written([stored, ...results, ...again], ownWrites).join(', '));
    } finally {
        fs.rmSync(marker, { force: true });
        fs.rmSync(afterMarker, { force: true });
        // Made by this run: there was no folder of the name before.
        fs.rmSync(schemeFolder, { recursive: true, force: true });
    }
}

function packageMode() {
    console.log('package mode');
    const workspace = makeWorkspace();
    workspace.write(`${MODEL}/Model.xcdatamodel/contents`, model(['Item']));
    // Whatever the shell exports: only "1" asks for the in-memory mode.
    const [open] = runSteps(workspace, [{ kind: 'activate' }], { environment: { VSXCODE_IN_MEMORY: '' } });
    noCrash([open], 'package mode');
    let manifest = '';
    try { manifest = fs.readFileSync(path.join(workspace.root, 'Package.swift'), 'utf8'); } catch { /* reported below */ }
    const flags = /\.unsafeFlags\(\[([^\]]*)\]\)/.exec(manifest);
    report(flags !== null && CLASSES.every((entry) => flags[1].includes(`/SyncApp/${entry.slice('generated:'.length)}"`)),
        'a model with generated classes reaches Package.swift as before', flags ? `${flags[1].split(',').length} file(s)` : 'no .unsafeFlags entry');
    report(events(open).length === 0 && !(open.log || []).some((line) => line.includes('[language]')), 'and nothing of the in-memory mode runs');
}

function main() {
    try {
        activation();
        whileStarting();
        selection();
        filesOnDisk();
        projectFile();
        coreData();
        cleanDerivedData();
        backgroundBuilds();
        packageMode();
    } finally {
        for (const workspace of workspaces) {
            // What the temp workspaces got outside themselves.
            fs.rmSync(indexPathForWorkspace(workspace.root), { recursive: true, force: true });
            fs.rmSync(derivedSourcesPathForWorkspace(workspace.root), { recursive: true, force: true });
            if (failures === 0) {
                fs.rmSync(workspace.root, { recursive: true, force: true });
                fs.rmSync(workspace.statePath, { force: true });
            }
        }
    }
    if (failures > 0) {
        console.log(`        workspaces kept in ${os.tmpdir()} (vsxcode-language-support-*)`);
        console.log(`\n${failures} language support failure(s).`);
        process.exit(1);
    }
    console.log('\nLanguage support OK.');
}

main();
