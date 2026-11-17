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
 * The background builds are checked on a temp copy of the check's own project (scripts/fixtures/background-build/),
 * whose build waits in a script phase while a marker file exists: with a debug session active nothing is built, the
 * session's end starts the build that is owed, its end makes the client name the active document again until a
 * prepare request comes, and Clean DerivedData and the extension's deactivate stop a running build before they go on.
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
const { derivedSourcesPathForWorkspace } = require(path.join(OUT, 'utils', 'coreDataCodegen.js'));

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

    // The check's own project: its build waits in a script phase while the marker exists.
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vsxcode-language-support-')));
    const workspace = { root, statePath: path.join(root, '..', `${path.basename(root)}-state.json`) };
    const marker = path.join(root, '..', `${path.basename(root)}-wait`);
    const write = (relative, contents) => {
        fs.mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
        fs.writeFileSync(path.join(root, relative), contents);
    };
    const fixture = path.join(__dirname, 'fixtures', 'background-build');
    write('VSXcodeCheck.xcodeproj/project.xcproj', replaceOnce(fs.readFileSync(path.join(fixture, 'VSXcodeCheck.xcproj.txt'), 'utf8'), '__WAIT_MARKER__', marker));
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
    const saved = (count) => ({
        kind: 'fire', write: { relative: 'Kit/Kit.swift', contents: `${sources['Kit/Kit.swift']}// saved ${count}\n` }, glob: '**/*', event: 'change', relative: 'Kit/Kit.swift'
    });
    const sessionEnds = (untilLog) => [{ kind: 'debug', active: true }, { kind: 'debug', active: false, untilLog }];
    const STARTED = 'background build started';
    const ENDED = 'background build ended';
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
            /*  3 */ { kind: 'file', remove: marker, untilLog: ENDED },
            /*  4 */ saved(1),
            /*  5, 6 */ ...sessionEnds(ENDED),
            /*  7 */ { kind: 'file', write: marker },
            /*  8 */ saved(2),
            /*  9, 10 */ ...sessionEnds(STARTED),
            /* 11 */ { kind: 'file', write: sentinel },
            /* 12 */ { kind: 'processes', named },
            /* 13 */ { kind: 'command', id: 'vsxcode.sidebar.cleanDerivedData', inputs: [`Clean "${SCHEME}"`], answers: [{ answer: 'Delete', when: `scheme "${SCHEME}"` }] },
            /* 14 */ { kind: 'processes', named },
            /* 15 */ saved(3),
            /* 16, 17 */ ...sessionEnds(STARTED),
            /* 18 */ { kind: 'processes', named },
            /* 19 */ { kind: 'deactivate' },
            /* 20 */ { kind: 'processes', named }
        ], {
            environment: IN_MEMORY, timeoutMs: 420000,
            // It asks to prepare at its first start, and from the second notice on whenever the active document is named.
            languageClient: { debugSession: true, activeDocument: 'Main/UsesKit.swift', prepareAtStart: 1, prepareOnNameFromNotice: 2, watchGone: sentinel }
        });
        noCrash(results, 'background builds');
        const logOf = (index) => (results[index] && results[index].log) || [];
        const has = (index, pattern) => logOf(index).some((line) => pattern.test(line));
        const count = (index) => (((results[index] || {}).events || []).find((event) => event.type === 'processes') || {}).count;
        const names = (index) => events(results[index] || {}, 'sent').filter((event) => event.method === 'window/didChangeActiveDocument');

        report(events(results[0], 'prepare answered').length === 1 && !has(0, /background build/),
            'with a debug session active a prepare request is answered and nothing is built');
        report(has(1, /background build started: your build or run ended and the workspace changed meanwhile/) && count(2) > 0,
            'the session changing to none starts the build that is owed', `${count(2)} xcodebuild process(es) for the build folder`);

        const first = names(3);
        const notice = events(results[3], 'notice')[0];
        const after = notice ? first.filter((event) => event.at >= notice.at).map((event) => event.at - first[0].at) : [];
        report(has(3, /background build ended: exit 0/) && events(results[3], 'notice').length === 1, 'when it ends one change notice goes out',
            logOf(3).filter((line) => /background build/.test(line)).join(' | ').slice(0, 160));
        report(first.length === 3 && first.every((event) => event.document === 'Main/UsesKit.swift') && after[1] >= 200 && after[1] < 700 && after[2] >= 900 && after[2] < 2000
            && events(results[3], 'prepare asked').length === 0,
            'and with no prepare request following, the active document is named three times: at once, 250 ms and 1 s later',
            `${first.length} time(s), ${after.map((ms) => `+${ms} ms`).join(', ')}`);

        // The stand-in gets the name before the notice it belongs to (the notice comes over the socket), so the first
        // name prepares nothing; the one 250 ms later finds the notice taken and brings the prepare request.
        const second = names(6);
        const gap = second.length > 1 ? second[1].at - second[0].at : -1;
        report(has(6, /background build ended: exit 0/) && events(results[6], 'notice').length === 1 && second.length === 2 && gap >= 200 && gap < 700
            && events(results[6], 'prepare answered').length === 1,
            'a name that arrives before its notice prepares nothing, the next one brings the prepare request, and it is not named a third time',
            `${second.length} time(s), +${gap} ms, ${events(results[6], 'prepare answered').length} request(s) answered`);
        report(!has(4, /build graph refreshed/) && events(results[4], 'notice').length === 0, 'the saved file itself brought no refresh and no notice');

        const sequence = (results[13] || {}).sequence || [];
        const stopped = sequence.findIndex((entry) => /log: .*background build stopped after [\d.]+ s: the language support stops/.test(entry));
        const gone = sequence.indexOf('gone');
        report(count(12) > 0 && stopped !== -1 && gone !== -1 && stopped < gone,
            'Clean DerivedData stops the running build before it deletes the build folder', `${count(12)} process(es) before; stopped at ${stopped}, deleted at ${gone} of ${sequence.length}`);
        report(count(14) === 0 && !fs.existsSync(path.join(...sentinel)), 'no xcodebuild runs for the build folder when the command returns, and what the folder held is gone',
            `${count(14)} process(es)`);
        report(same(events(results[13]).filter((event) => ['stop', 'starting', 'started'].includes(event.what)).map((event) => event.what), ['stop', 'starting', 'started']),
            'and one new start follows', events(results[13]).map((event) => event.what).join(', '));

        report(has(17, /background build started/) && count(18) > 0 && has(19, /background build stopped after [\d.]+ s: the language support stops/) && count(20) === 0,
            "the extension's deactivate stops a running build, and no xcodebuild runs for the build folder afterwards", `${count(18)} then ${count(20)} process(es)`);
        report(written([stored, ...results], ['Kit/Kit.swift', 'VSXcodeCheck.xcodeproj/project.xcworkspace']).length === 0, 'and nothing but the saved file and xcodebuild\'s own folder is written in the workspace',
            written([stored, ...results], ['Kit/Kit.swift', 'VSXcodeCheck.xcodeproj/project.xcworkspace']).join(', '));
    } finally {
        fs.rmSync(marker, { force: true });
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
