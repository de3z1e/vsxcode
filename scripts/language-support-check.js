#!/usr/bin/env node
/**
 * Language support check: does the in-memory mode keep the build server current?
 *
 * It runs the compiled extension's activate() in plain Node against a stubbed `vscode` (scripts/lib/
 * extension-harness.js), in in-memory mode by the rule (a folder without VSXcode's Package.swift, a fit toolchain),
 * with a stand-in for the client library that talks to VSXcode's
 * build server the way SourceKit-LSP does and records what it is told (scripts/lib/language-client-stand-in.js). On
 * temp copies of the SyncApp fixture in the JSON format it delivers what a real window would deliver: picks, watcher
 * events for the project file, for files and folders, for Core Data models, the Clean DerivedData command. After
 * each it looks at the targets, sources and arguments the stand-in got, at the change notices, and at the files in
 * the workspace: nothing may be written there but the project file's own edits.
 *
 * Beside the Swift extension (a stand-in of the harness's with that extension's public API: it holds folders, replays
 * them to a new listener and awaits each listener when it takes another, as the real one does), VSXcode watches for
 * that extension's own language server and offers to end the doubled answers: one notice per window once a folder is
 * held, unless that extension's server is off; a listener that returns while the notice is open; the three choices
 * (the setting written and then marked as VSXcode's, the extension's page, both kept and not asked again); an API
 * that fails, differs or never answers, which must hold nothing up; an extension that appears later; and the watch
 * gone while VSXcode's own client does not run: after Clean DerivedData's new start has failed nothing is generated,
 * a warning says why, a notice still open writes nothing when answered, and the warning's Try Again starts the client
 * and the watch again.
 *
 * One case runs in package mode, with VSXcode's Package.swift in the folder: a model with generated classes must still
 * reach Package.swift as before.
 *
 * The folders of workspaces no longer opened, under a temp home, so that none of the user's is touched: of
 * trees planted under ~/Library/Developer/VSCode/Index, DerivedSources, DerivedData and Runs, those whose marker is older than
 * 30 days and whose writer is gone are removed once per window and every other one (including unmarked legacy DerivedData
 * folders) stays; a window in package mode removes nothing; and a window refreshes its Core Data and existing DerivedData
 * and Runs markers when it starts (including SwiftPM-kept workspaces). The check's other cases run under the real home, where the same pass runs: the check says at its
 * end how many folders it removed there.
 *
 * The editor's builds, and what VSXcode keeps of the compiler arguments Xcode prints, are checked on a temp copy of
 * the check's own project (scripts/fixtures/background-build/), whose build waits in a script phase while a marker
 * file exists (at the start of its second target for one marker, at the end of its main target for another). The
 * builds are real and go into the temp workspace's own folder, beside its index: with nothing built a prepare request
 * starts the build, a debug session being active or not, by the editor's command line (unsigned, for testing); when
 * it ends the request is answered, the targets it compiled have Xcode's own arguments, the tests and the framework
 * only they use among them, the package's target has joined, and the build has left its stamp; with the stamp there
 * a request is answered at once and an owed build follows; a build whose lines say what is kept makes the client name
 * the active document again until a prepare request comes; a project-file change puts a target's translation back
 * until a build has compiled it again; with a function body in the second target not compiling and a function added
 * beside it, the main target's arguments type-check with a use of that function after the one failed build, whose
 * error the log names; a second activation serves what the first kept and answers at once; Clean DerivedData and the
 * extension's deactivate stop a running build before they go on, and keep nothing it printed, nor a stamp. A variant
 * of the fixture's scheme that xcodebuild refuses for testing is built by the Build button's action. And on the Xcode
 * 27 app fixture: My Mac picked with nothing built gets the same unsigned build for the Mac, whose app the system's
 * registry no longer knows afterwards, and a stored device selection gets it for any iOS device, with no phone named.
 * And a stored simulator that is gone, on that fixture: the window selects an available one in its place before
 * anything is built for the editor, so no build names the one that is gone, with nothing built and with a stamp.
 * And a file several targets hold, on the check's project with a second target that holds the main target's folder:
 * the server lists such a file under one of them, a target a build has compiled before the selected one.
 *
 * momc, xcodebuild -list and those builds run for real, so a full Xcode with Swift 6.4 or later is required. What the
 * temp workspaces get under ~/Library/Developer/VSCode (the index folder with the editor's build folder in it, the
 * codegen folder, and the workspace's DerivedData folder) is removed. Clean DerivedData runs under an isolated temp home
 * so the host's DerivedData is never touched. No build of the check goes into the user's DerivedData folder.
 *
 * The Testing view, on the background-build fixture with scripts/fixtures/testing-view/Discovery.swift added and a
 * selection stored by a first window, with the stand-in answering `workspace/tests` from the answer that
 * `npm run test:testing-view` recorded:
 * - a window whose view is never resolved asks for no tests, also after the stand-in's first refresh;
 * - resolved at the window's first moment, the view lists SourceKit-LSP's tree once the server has listed the tests,
 *   never the scan's or an empty one, and a refresh with a changed answer brings exactly one more request;
 * - a run of one class, whose command the harness answers with recorded console lines, holds the discovery a refresh
 *   brings until the run's end;
 * - with scripts/fixtures/testing-view/Results.swift added, a run of the target whose command the harness answers with
 *   a recorded run's console lines and result stream (results.console.txt, results.stream, written in steps):
 *   - Swift Testing's results land on their items as the stream goes, a failure's message at its line;
 *   - the method a subclass inherits is created under it;
 *   - XCTest's failure is settled once, by the console;
 *   - the run makes no scheme folder under the real derived data;
 * - a restart that cuts a request gives the new server's tree;
 * - a start that fails gives the scan's.
 *
 * Usage: npm run test:language-support
 */
// What this check covers, in full (moved from CLAUDE.md):
// `npm run test:language-support` — Check that the in-memory mode keeps the build server current. It runs the compiled
// extension's `activate()` in plain Node (the harness of `test:swiftpm-project`), in in-memory mode by the rule (its
// fixtures hold no `Package.swift` of VSXcode's, and the toolchain is fit), with a stand-in for the client library
// (`scripts/lib/language-client-stand-in.js`) that finds VSXcode's build server through the connection file, as
// SourceKit-LSP does, and records the targets, their sources, tags, dependencies and arguments, and every change
// notice. On temp copies of the SyncApp fixture in the JSON format: activation gives the fixture's target for a
// simulator; a project-file event that arrives while the start is under way is served once the start resolves; picking
// My Mac brings one refresh, one notice and a macOS triple, and with no prepare request nothing is built; picking the
// build configuration Release, then Debug again, gives the model the configuration's conditions (DEBUG under Debug
// alone), the editor's testability and Release's products folder under Release, a build of the configuration picked
// with the four settings for Release and a stamp of each, and Debug picked back is answered at once by its stamp, a
// build owed beside it being Debug's; for a device and for My Mac in Release the editor's build is Release's with those
// settings, ends with exit 0 beside Debug's products, leaves Release's stamp and serves the target without DEBUG, and
// the Mac's record names the Release app it registered; a Swift file
// created in a synchronized folder joins the target with one notice, also in a hidden folder and in `node_modules`, one
// created outside every synchronized folder starts no refresh, and neither does a Swift file changed in a synchronized
// folder; a Swift version change reaches the arguments; a project-file event with nothing changed refreshes and sends
// no notice; a model bundle with a class-codegen entity brings its generated files into the target, a later activation
// and a refresh for another reason run no momc, an edited model generates anew while three more events are folded into
// one more refresh, a model changed while the window was closed lets the start go ahead without its classes, and a
// removed bundle prunes its folder; Clean DerivedData removes only what its pick names: the selected scheme's pick
// takes the user's build folder, leaves the editor's build folder and index and neither stops nor starts the language
// support, while the editor's pick, listed behind it, or first where the scheme has no build folder of the user's,
// removes the editor's tree between one stop and one new start and leaves the user's folder; in package mode it is
// offered for a tree an in-memory window left; it kills a server that outlives its stop before deleting, and when the
// new start fails generates nothing: the log and one warning with **Try Again** and **Generate Package.swift** say why,
// and the entry that kept the Swift extension off a package of the workspace is taken out then and comes back with the
// restart command (what Try Again runs). Beside the Swift extension, the entries in the workspace's settings
// (`src/utils/swiftExtensionExclusions.ts`, with the harness keeping what is written to the workspace's settings for
// these cases): the entry's form, the folder that would match the workspace's own path and the glob character left out,
// the user's own entries and one set to false left and not remembered, VSXcode's own following them sorted (also one
// added beside entries written before), an entry no longer wanted removed; once VSXcode's client runs, one write of the
// entries, relative and sorted, for every package folder the walk finds and none under `.build` or `node_modules`,
// remembered in workspace state, nothing else in the workspace and nothing at user level but the terminal's skip list;
// a `Package.swift` that appears, a package folder renamed as a whole (one delete and one create of the folder) and one
// whose `Package.swift` goes, one write each; none without the Swift extension, and its appearing while the window is
// open brings them; a refused write logged and shown once with nothing remembered; a Generate command takes them out,
// and a walk that comes due after that writes none; a window in package mode takes out what an in-memory window wrote.
// The manifests of the workspace's packages: one target each in the model, tagged `not-buildable`, holding the
// manifest, with SwiftPM's language and package-description versions and the workspace's module cache, none under
// `.build` or `node_modules`, none for a first line SwiftPM refuses, which the log names once, and none for a manifest
// the app's synchronized folder gives the app's target, which keeps it and which the log names once; the log names the
// manifests served, and its count of the targets leaves them out as before; a `Package.swift` that appears brings its
// target with one notice, one that goes takes it out, a changed tools-version line changes its arguments, a save that
// keeps the line brings no refresh; with nothing built a request naming only a manifest is answered at once and starts
// no build. Nothing else is written in the workspace but the project file's own edits. One case in package mode, with
// VSXcode's manifest in the folder: the same model must reach `Package.swift` as before. And the editor's folders of
// workspaces no longer opened, under a temp home so that none of the user's is touched: of trees planted under `Index`,
// `DerivedSources` and `DerivedData`, those whose marker is 31 days old with no process recorded or one that has ended are
// removed and the log names them, while one whose writer still runs, one 29 days old, one without a marker (including
// unmarked legacy `DerivedData` scheme folders), one whose marker does not parse, one named otherwise than its marker's
// workspace, a link and the window's own stay; a folder a pass left behind goes; a second start in the window makes no
// second pass; a window in package mode removes nothing; and a window refreshes its Core Data tree's marker and an
// existing DerivedData marker on open. The other cases run under the real home, where the same pass runs: the check says
// at its end how many folders it removed there. Clean DerivedData runs under an isolated temp home so the host's
// `~/Library/Developer/VSCode/DerivedData` is never touched, covering workspace-scoped scheme picks, the editor's tree,
// decoupled legacy pre-4.1.0 picks, and Core Data codegen. The editor's builds and Xcode's own arguments are checked on a temp copy of
// the check's own project (`scripts/fixtures/background-build/`), with real `xcodebuild` runs that wait in a script
// phase while a marker exists: at the start of the second target for one marker, before anything is compiled, and at
// the end of the main target for another, after every target has been compiled and its driver line printed (xcodebuild
// prints no other task's lines while a script phase runs). They go into the temp workspace's own folder beside its
// index. In a first activation, with a debug session active throughout: with nothing built a prepare request starts the
// editor's build, whose command line is the one for testing, unsigned, into that folder, under the window's Xcode (the
// harness records the `DEVELOPER_DIR` of the command's environment), and is answered when it ends; the change notice
// that follows carries Xcode's arguments for the four targets the build compiled, the tests and the module only they
// use among them, and the package's target, whose files are named as the workspace names them and which the target
// using the package depends on; the build has left its stamp, and the lines are kept in the editor's folder; with the
// stamp there a request after a saved file is answered at once and one build follows; a build whose lines say what is
// kept brings one notice and no refresh, and the active document is named three times (at once, 250 ms and 1 s later)
// while no prepare request follows; at the next, a name that reaches the stand-in before its notice prepares nothing,
// the next one brings the prepare request and there is no third; a project-file change that alters the main target's
// flags puts its translation back, and the build after it brings Xcode's arguments back with the change; with a
// function body in the second target that does not compile and a function added beside it, the one build that follows
// fails, the log names the error, and the main target's arguments, as the build server then answers them, type-check
// with a use of the new function (`swiftc -typecheck`): that is what holds the switch that lets a build go on past
// errors; after it a `.vscode/settings.json` reported as created brings no build, and a request is answered at once. A
// second activation serves the kept arguments from its first answer and, with the stamp, answers at once; Clean
// DerivedData stops a build that has printed driver lines (its log line counts them) before it deletes the editor's
// folder, no `xcodebuild` for that folder is left when the command returns, and neither the folder, the kept arguments
// nor the stamp are there; the extension's `deactivate` stops such a build too, and nothing it printed is kept, nor a
// stamp. None of it goes into the user's own build folders. A variant of the fixture's scheme whose entry is not built
// for testing and that names no tests, which xcodebuild refuses for that action, is built by the same command with
// `build`: the log says so, the targets it compiled get Xcode's arguments, and it leaves the stamp. And the sources
// Xcode generates, on the same project with a color in the main target's asset catalog and a file that names it by its
// generated symbol (both added by the check): once a build has compiled the target, its sources and arguments end with
// the symbols file in the editor's build folder, and its files type-check with the arguments the build server answers;
// a color added to the catalog and reported by the watcher, with nothing saved and nothing asked, makes VSXcode ask
// SourceKit-LSP to prepare again, whose request brings one build, after which open files are asked to look again and
// the same arguments type-check a use of the new color. And a module Xcode's build did not deliver, on the same
// project: with nothing built and a declaration that does not compile in the second target, beside a function the main
// target uses, the modules of the second target and of the main target are made after the build has ended and its lines
// are served, with Xcode's arguments, and the main target's and the tests' arguments, which begin with the folder of
// VSXcode's modules, type-check; one more build leaves both in place and makes neither again; a function then added
// beside the error is known once the build after it has ended, the second target's module made again for its saved
// source and the main target's for the other module it reads; in a second window, with the error put right, the build
// that succeeds removes both; in a third, broken again, none is made, the products folder's module stays what is read,
// and a function added beside the error is not known; with the local package's manifest missing and nothing built, the
// build that compiles nothing (exit 74) is followed by the modules of the three targets others depend on, each once,
// from the translated arguments, after which the tests, the second target and the test support type-check and the main
// target fails on the package's import alone; and with a file in the second target whose module takes seconds, a build
// of the editor's that starts while it is being made stops the emit, no module is put in place, and the look after that
// build makes it, once; the stop ends the compiler itself, so no staging folder is there afterwards, which a compiler
// that ran on makes anew for its module; and with the local package given a second target that its first imports, which
// holds a declaration that does not compile, nothing built: the modules of that target, of the package's first and of
// the main target are made in that order from Xcode's arguments once the build's lines are served, the package targets'
// arguments begin with the folder of VSXcode's modules, the main target's type-check, and in a second window the build
// that succeeds removes the three. And on a temp copy of the Xcode 27 app fixture, its placeholder team in place: My
// Mac picked with nothing built starts the same build for the Mac, unsigned, which ends with exit 0 and answers the
// request then; the app lies unsigned in the workspace's own folder, the build's record names it, and once the window
// has stayed open for the second look the system does not name that copy for the app's bundle id (asked of
// `NSWorkspace` through `osascript`, for the fixture's bundle id only); a stored device selection gets the same build
// for any iOS device, with no phone named, into the same folder, and the target is served for the device's triple;
// nothing goes into the scheme's folder among the user's own build folders. And on another temp copy of that fixture, a
// stored simulator that is gone (the stored identifier replaced by one no simulator has, the stand-in asking to prepare
// at its start and at every notice): with nothing built the window selects an available simulator of the same name, its
// one build names that one and never the one that is gone, ends with exit 0, leaves its stamp and answers the request
// then; with that stamp the request is answered at once, one build follows for the simulator selected in its place,
// open files are asked to look again once, and the request that brings finds the output current, so no second build
// follows. And a file several targets hold, on the check's project with a second target, named to sort before the main
// one, that holds the main target's folder and a file of its own (the check stores the selection each window opens
// with): with nothing built the shared files are listed under the selected target, and the other lists its own file
// alone and keeps them among its arguments; the other target picked in that window takes them, with one notice and no
// build; after the editor's build, which compiles the main target alone of the two, they are under the main target,
// also with the other selected, and still when a project-file change puts the main target's translation back until the
// next build. And the scheme that builds the file in front, on another copy of the check's project with a framework
// (also holding the second target's folder), a framework only it uses, a test bundle for it and an app for the Mac
// alone, none named by a scheme file: after the selected scheme's build its targets are listed once; a file of the
// framework passed by (back within 2 s) asks and builds nothing; left in front, the scheme of its target's name is
// listed and built once by the editor's command, while that build runs a request for the main target is answered at
// once and one for the framework at the build's end, its file then type-checks with Xcode's arguments where before it
// failed on the framework only it uses, and open files look again once; back and forth with nothing changed builds
// nothing, and after a save each scheme is built once when its file is in front; the shared file stays with the second
// target in every model served, through a project-file change and the build it brings; the Mac app's file in front gets
// its scheme built for the Mac, whose app the system's registry no longer names. In a second window with xcodebuild's
// made-up schemes turned off: the framework's file is named once as built by no scheme; a scheme file of the user's own
// that names it, reported as the watcher does, is found and built; the test bundle's file is named once, also beside a
// scheme file whose test plan is not there yet, and once the plan is written that scheme is found through it and built;
// a project-file change that adds nothing asks the listings anew and builds nothing; at its end, with the Mac app's
// scheme the front and a file of no target in front, My Mac picked: the front is let go and the selected scheme is
// built for the Mac first. The editor-builds scenario also gets its two listings (once its stamp is there, again after
// its project-file change), with no build's process beside either. And a local package's tests, on another copy of the
// check's project with its package listed as a folder (Xcode's own JSON form), a test target at a path of its own and
// three scheme files in the package (one that builds the library for testing after a pre-action that waits while a
// marker exists, a user's own whose testable the package lacks, one that tests the test target), and two Swift files of
// the package no target holds: with nothing built and an error in the library, the test file in front from the start,
// the selected scheme is built first, then the first candidate, which fails, and nothing more while nothing changes;
// the error put right, the candidates are built in turn, the first dropped, the second refused and dropped, the third
// serves the file, whose arguments then type-check, with no line that a scheme's builds compile nothing; a save of the
// library with its file in front and a request about its target brings that scheme's build; a file no target holds
// passed by builds nothing, left in front brings the out-of-date candidates' builds, judges the current one at once and
// says once that no scheme of the package builds it, a second such file is judged with no build at all, and neither is
// said twice; after a change of the user's own scheme file, a save of the file while the first candidate's build waits
// in its pre-action brings that candidate once more after it. In a second window, with a new test file and a second
// test target whose scheme names its folder: the new file is served by the test scheme; My Mac picked lets the front
// go, the selected scheme is built for the Mac first and a request about its target waits for it, after which the test
// scheme is built for the Mac; the second test target's file takes its scheme first; the simulator picked again lets
// the front go and a save of the library is built by the selected scheme for the simulator; and the second test
// target's file, served from the Mac's build until then, gets its scheme built for the simulator and the simulator's
// arguments. Requires a full Xcode with Swift 6.4 or later.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const harness = require('./lib/extension-harness.js');

// Every in-memory window removes the editor's folders of workspaces not opened for 30 days: under the real home those
// are the user's own, which any window would remove just the same. How many went is said at the end, not which.
let removedUnderTheRealHome = 0;
const runSteps = (workspace, steps, options = {}) => {
    const results = harness.runSteps(workspace, steps, options);
    if (!(options.environment && options.environment.HOME)) {
        for (const result of results) {
            for (const line of result.log || []) {
                const removed = /\[workspace-trees\] removed (\d+) unused tree\(s\) for (\d+) workspace\(s\)/.exec(line);
                if (removed) { removedUnderTheRealHome += Number(removed[1]); }
            }
        }
    }
    return results;
};

const REPO = path.resolve(__dirname, '..');
const OUT = path.join(REPO, 'out');
const { indexPathForWorkspace, derivedDataPathForScheme, derivedDataWorkspacePath, derivedDataBasePath, editorBuildStampPath, editorDerivedDataPath, registeredAppsRecordPath } = require(path.join(OUT, 'utils', 'destination.js'));
const { runsPathForWorkspace } = require(path.join(OUT, 'utils', 'runRecords.js'));
const { derivedSourcesPathForWorkspace, workspaceKey } = require(path.join(OUT, 'utils', 'coreDataCodegen.js'));
const { readRecord, recordFile } = require(path.join(OUT, 'buildServer', 'xcodeArguments.js'));

/** What VSXcode's log and notices call the two language modes. */
const OWN_SERVER = "language support from VSXcode's own server";
const FILE_BASED = 'file-based language support';

const PROJECT = 'SyncApp.xcodeproj/project.xcproj';
const SYNC_APP = fs.readFileSync(path.join(__dirname, 'fixtures', 'xcproj', 'synchronized.xcproj.txt'), 'utf8');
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
// The fixtures hold no Package.swift of VSXcode's and the toolchain is fit, so every activation is in in-memory mode by the rule.
const run = (workspace, steps, standIn = {}) => runSteps(workspace, steps, { languageClient: standIn });
/** The same beside a Swift extension that has its public API (the harness's `swiftExtension`). */
const runBeside = (workspace, steps, swiftExtension, more = {}) => runSteps(workspace, steps, { languageClient: {}, swiftExtension, ...more });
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

// ── The sweep of .gone folders (no Xcode) ──

/** What a pass of `removeUnusedWorkspaceTrees` does with `.gone` folders other passes left, and its own rename (scripts/lib/gone-sweep.js). */
function goneFolders() {
    console.log('the .gone folders a pass leaves (no Xcode)');
    const ran = spawnSync(process.execPath, [path.join(__dirname, 'lib', 'gone-sweep.js'), OUT], { encoding: 'utf8', timeout: 60000 });
    let found;
    try {
        found = JSON.parse((ran.stdout || '').trim().split('\n').pop());
    } catch {
        found = { threw: `no result: ${(ran.stderr || '').slice(0, 300)}` };
    }
    report(found.threw === undefined, 'the pass runs', found.threw);
    report(found.busy === true, 'a .gone folder whose pass is still under way (its process, in the name, runs) stays');
    report(found.taken?.back === true && found.taken?.gone === false, 'one whose pass ended and whose tree is used again (a fresh marker) is given back under its key');
    report(found.twice?.gone === false && found.twice?.live === true && found.twice?.marker === true,
        "where a window has made the key's tree meanwhile, the .gone folder goes and the live tree's marker stays as it was");
    report(found.dead === false, 'one whose pass ended and whose tree no window has used for 30 days goes');
    report(found.left === false, 'one with no marker goes');
    report(JSON.stringify(found.pass?.renamedTo) === JSON.stringify([found.pass?.expected]) && found.pass?.there === false,
        "the pass renames a tree away with its own process in the name, then deletes it", JSON.stringify(found.pass?.renamedTo));
    report(JSON.stringify(found.removed) === JSON.stringify([found.pass?.key]), "and names that tree alone as removed, not what it swept", JSON.stringify(found.removed));
}

/**
 * The client's life, with no Xcode: each scenario of scripts/lib/client-life.js runs in a child of its own (VSXcode's
 * startLanguageSupport with the real client library, a stand-in for SourceKit-LSP, channels that throw once disposed),
 * with HOME and the stand-in's control folder in temp folders. In every scenario nothing is written to a channel after
 * its dispose and nothing is rejected unhandled.
 */
function clientLife() {
    console.log("the language client's life (no Xcode)");
    const run = (scenario) => {
        const control = fs.mkdtempSync(path.join(os.tmpdir(), 'vsxcode-client-life-control-'));
        const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vsxcode-client-life-home-'));
        fs.writeFileSync(path.join(control, 'pids'), '');
        try {
            const ran = spawnSync(process.execPath, [path.join(__dirname, 'lib', 'client-life.js'), scenario],
                { encoding: 'utf8', timeout: 120000, env: { ...process.env, HOME: home, FAKE_LSP_CONTROL: control } });
            const line = (ran.stdout || '').trim().split('\n').pop() || '';
            try { return JSON.parse(line); } catch { return { scenario, failed: `no result: ${line.slice(0, 200) || (ran.stderr || '').trim().slice(-200)}` }; }
        } finally {
            fs.rmSync(control, { recursive: true, force: true });
            fs.rmSync(home, { recursive: true, force: true });
        }
    };
    const clean = (result) => result.failed === undefined && result.writesAfterDispose === 0 && result.unhandled === 0;
    const shown = (result) => (result.failed ? result.failed : JSON.stringify({ ...result, scenario: undefined })).slice(0, 400);

    const guard = run('guard');
    report(guard.failed === undefined && Array.isArray(guard.guardedThrows) && guard.guardedThrows.length === 0 && guard.disposedThrows === true,
        "the library's view of the channel drops every write once closed, where the disposed channel itself throws", shown(guard));

    const plain = run('start-stop');
    report(clean(plain) && plain.start === 'resolved' && plain.servers === 1 && plain.alive === 0 && plain.channels.created === 1 && plain.channels.disposed === 1,
        'a start and a stop: one server, none left, one channel created and disposed', shown(plain));

    const selection = run('selection-throws');
    report(clean(selection) && selection.start === 'resolved' && selection.listenerErrors.length === 0 && selection.servers === 1 && selection.alive === 0,
        'a selection that throws after the start (a bundle with both definition files) counts as none: the start resolves, an editor change throws nothing, one server', shown(selection));

    const logThrows = run('log-throws');
    report(clean(logThrows) && /^rejected/.test(logThrows.start) && logThrows.servers === 1 && logThrows.alive === 0 && logThrows.channels.created === 1 && logThrows.channels.disposed === 1,
        'a start that fails once its client is up: it rejects, one server ever, none left, one channel created and disposed', shown(logThrows));

    const exitAtOnce = run('exit-at-once');
    report(clean(exitAtOnce) && /^rejected/.test(exitAtOnce.start) && exitAtOnce.alive === 0 && exitAtOnce.channels.created === 1 && exitAtOnce.channels.disposed === 1,
        'a server that exits at once: the start rejects, one channel created and disposed', shown(exitAtOnce));

    const gap = run('gap');
    report(clean(gap) && gap.gap && gap.gap.starting === true && gap.gap.process === false && gap.stop === 'resolved' && gap.alive === 0 && gap.channels.disposed === 1,
        "a stop in the library's restart, before its server is spawned: no server is left", shown(gap));

    const slow = run('gap-slow');
    report(clean(slow) && slow.gap && slow.gap.starting === true && slow.stop === 'resolved' && slow.alive === 0
        && slow.channels.created === 1 && slow.channels.disposed === 1 && slow.popups.length === 0,
    "a stop in a restart whose server answers initialize 10 s late: killed at the stop's deadline, nothing left, no popup", shown(slow));

    const giveUp = run('give-up');
    report(clean(giveUp) && giveUp.serverGone === 1 && giveUp.waiting === 'undefined' && giveUp.asked === 'undefined'
        && giveUp.alive === 0 && giveUp.channels.created === 1 && giveUp.channels.disposed === 1,
    'the library gives up after five crashes: the owner is told once, a request for the tests already waiting and a new one answer that nothing serves, and the stop disposes the channel', shown(giveUp));

    const spawnFails = run('spawn-fails');
    report(clean(spawnFails) && spawnFails.serverGone === 1 && spawnFails.alive === 0,
        "the library's restart starts a server that exits at once: the owner is told once the library gives up", shown(spawnFails));
}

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
    // No prepare request here: one would start the editor's build for the Mac, which has its own cases below.
    const [open, pick] = run(workspace, [
        { kind: 'activate' },
        { kind: 'command', id: 'vsxcode.sidebar.selectSimulator', inputs: ['My Mac'] }
    ]);
    noCrash([open, pick], 'device pick');
    const view = lastView(pick);
    report(/-simulator$/.test((lastView(open) || {}).triple || '') && view !== undefined && /-apple-macos/.test(view.triple || ''),
        'My Mac brings a macOS triple', `${(lastView(open) || {}).triple} then ${view && view.triple}`);
    report(events(pick, 'notice').length === 1 && refreshed(pick).length === 1, 'with one refresh and one notice',
        `${refreshed(pick).length} refresh(es), ${events(pick, 'notice').length} notice(s)`);
    report(![...(open.log || []), ...(pick.log || [])].some((line) => /background build/.test(line)), 'and with no prepare request nothing is built');
    report(written([open, pick], []).length === 0, 'and nothing is written in the workspace', written([open, pick], []).join(', '));
}

/** The four settings the editor's build adds for a configuration other than Debug. */
const EDITOR_RELEASE_SETTINGS = 'ONLY_ACTIVE_ARCH=YES ENABLE_TESTABILITY=YES SWIFT_OPTIMIZATION_LEVEL=-Onone SWIFT_COMPILATION_MODE=singlefile';

function configurationPick() {
    console.log('a build configuration pick');
    const ENDED = 'background build ended';
    // DEBUG for Debug alone, as Xcode's templates set it; the fixture's Debug has no testability of its own.
    const workspace = makeWorkspace(replaceOnce(SYNC_APP, '    "SDKROOT": "iphoneos",\n', '    "SDKROOT": "iphoneos",\n    "SWIFT_ACTIVE_COMPILATION_CONDITIONS[config=Debug]": "DEBUG",\n'));
    const [open, release, debug] = run(workspace, [
        { kind: 'activate', untilLog: ENDED, timeoutMs: 300000 },
        { kind: 'command', id: 'vsxcode.sidebar.changeBuildConfiguration', inputs: ['Release'], untilLog: ENDED, timeoutMs: 300000 },
        { kind: 'command', id: 'vsxcode.sidebar.changeBuildConfiguration', inputs: ['Debug'] }
    ], { prepareAtStart: 1, prepareOnNotice: true, fullArguments: true });
    noCrash([open, release, debug], 'configuration pick');
    const [debugView, releaseView, backView] = [lastView(open), lastView(release), lastView(debug)];
    const has = (view, argument) => Boolean(view && (view.arguments || []).includes(argument));
    report(Boolean(debugView && releaseView && backView) && debugView.conditions.includes('DEBUG') && !releaseView.conditions.includes('DEBUG') && backView.conditions.includes('DEBUG'),
        "the model follows the configuration: DEBUG under Debug, none under Release, DEBUG again once Debug is picked back",
        [debugView, releaseView, backView].map((view) => (view ? view.conditions.join('+') || 'none' : '?')).join(' then '));
    report(!has(debugView, '-enable-testing') && has(releaseView, '-enable-testing')
        && (releaseView.arguments || []).some((argument) => argument.endsWith(`${path.sep}Release-iphonesimulator`)),
        "under Release the target has the testability the editor's build is given, and Release's products folder", `${has(releaseView, '-enable-testing')}`);
    const [forDebug, forRelease] = [shells(open), shells(release)];
    report(forDebug.length === 1 && forDebug[0].includes(`-configuration 'Debug'`) && !forDebug[0].includes('ONLY_ACTIVE_ARCH')
        && forRelease.length === 1 && forRelease[0].includes(`-configuration 'Release'`) && forRelease[0].includes(EDITOR_RELEASE_SETTINGS),
        "the editor builds the configuration picked, with the four settings for Release", `${forDebug.length} then ${forRelease.length} build(s)`);
    report(fs.existsSync(editorBuildStampPath(workspace.root, 'SyncApp', 'simulator')) && fs.existsSync(editorBuildStampPath(workspace.root, 'SyncApp', 'simulator', 'Release')),
        'each configuration leaves a stamp of its own');
    // The pick changes the translation, which counts as a change, as a destination switch does: Debug's stamp answers
    // at once, and one owed build beside the reply finds Debug's output as it was.
    const answered = events(debug, 'prepare answered');
    report(answered.length >= 1 && answered.every((event) => event.ms < 2000) && shells(debug).length <= 1
        && shells(debug).every((line) => line.includes(`-configuration 'Debug'`) && !line.includes('ONLY_ACTIVE_ARCH')),
        "with Debug picked back, its stamp answers the request at once; a build owed beside it is Debug's",
        `${shells(debug).length} build(s), answered in ${answered.map((event) => event.ms).join(', ')} ms`);
    const bySelection = (result) => refreshed(result).filter((line) => /\[selection\]/.test(line)).length;
    report([release, debug].every((result) => bySelection(result) === 1 && events(result, 'notice').length >= 1),
        "each pick brings one refresh of its own, and a notice", [release, debug].map((result) => `${bySelection(result)}/${events(result, 'notice').length}`).join(', '));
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

// ── Beside the Swift extension: entries in the workspace's settings keep it off the packages ──

const SWIFT_EXTENSION = 'swiftlang.swift-vscode';
const EXCLUDE = 'swift.excludePathsFromActivation';
const EXCLUSIONS_KEY = 'swiftExtensionExclusions';
const KEPT_OFF = "the Swift extension is kept off the workspace's packages";
const SKIP_LIST = 'terminal.integrated.commandsToSkipShell';
const typed = (result, type) => (result.events || []).filter((event) => event.type === type);
const storedKeys = (workspace) => { try { return Object.keys(JSON.parse(fs.readFileSync(workspace.statePath, 'utf8'))); } catch { return []; } };
const storedState = (workspace) => { try { return JSON.parse(fs.readFileSync(workspace.statePath, 'utf8')); } catch { return {}; } };
const exclusionWrites = (results) => results.flatMap((result) => typed(result || {}, 'setting')).filter((event) => event.key === EXCLUDE);
const userWrites = (results) => results.flatMap((result) => typed(result || {}, 'setting')).filter((event) => event.target === 'user' && event.key !== SKIP_LIST);
const settingsOf = (workspace) => { try { return JSON.parse(fs.readFileSync(path.join(workspace.root, '.vscode', 'settings.json'), 'utf8')); } catch { return undefined; } };
const exclusionsIn = (workspace) => (settingsOf(workspace) || {})[EXCLUDE];
const logLinesOf = (results, text) => results.flatMap((result) => (result.log || []).filter((line) => line.includes(text)));

function swiftExtensionExclusions() {
    console.log("beside the Swift extension: the entries that keep it off the workspace's packages");
    const exclusions = require(path.join(OUT, 'utils', 'swiftExtensionExclusions.js'));
    const KIT = '**/Packages/Kit/**';
    const OTHER = '**/Packages/Other/**';
    report(exclusions.entryFor(path.join('Packages', 'Kit')) === KIT, 'an entry names the folder relative to the workspace folder, anchored at whole segments', exclusions.entryFor(path.join('Packages', 'Kit')));
    report(exclusions.matchesOwnPath('/Users/t/Kit/Proj', 'Kit') && !exclusions.matchesOwnPath('/Users/t/Kitchen/Proj', 'Kit')
        && exclusions.matchesOwnPath('/a/Packages/Kit/w', path.join('Packages', 'Kit')) && !exclusions.matchesOwnPath('/a/Packages/w', path.join('Packages', 'Kit')),
        "an entry matches the workspace folder's own path where the folder's segments stand in a row in it, and only then");
    report(exclusions.hasGlobCharacter('Packages/K[it]') && exclusions.hasGlobCharacter('a*b') && exclusions.hasGlobCharacter('{x}') && !exclusions.hasGlobCharacter('Packages/Kit-2_x.y'),
        "a folder whose path holds a character the Swift extension's matcher reads as a glob is told apart");
    const wanted = exclusions.wantedEntries('/w/Proj', [path.join('Packages', 'Zed'), path.join('Packages', 'Kit'), '', 'K[it]', 'Proj']);
    report(same(wanted.entries, [KIT, '**/Packages/Zed/**']) && same(wanted.leftOut.map((entry) => entry.folder), ['K[it]', 'Proj']),
        "the entries wanted are sorted; the workspace folder itself, a folder with a glob character and one that would match the workspace folder's path get none",
        JSON.stringify(wanted));
    let plan = exclusions.planExclusions({ '**/Vendor/**': true, [KIT]: false, '**/Old/**': true }, ['**/Old/**', KIT], [KIT, '**/Packages/New/**']);
    report(same(plan.next, { '**/Vendor/**': true, [KIT]: false, '**/Packages/New/**': true }) && same(plan.remembered, ['**/Packages/New/**'])
        && same(plan.removed, ['**/Old/**']) && same(plan.added, ['**/Packages/New/**']),
        "an entry of the user's own and one set to false are left and not counted as VSXcode's; one VSXcode wrote that is no longer wanted goes; a new one is added",
        JSON.stringify(plan));
    plan = exclusions.planExclusions(['not', 'an', 'object'], [], [KIT]);
    report(!plan.changed, 'a value that is no object of entries is left alone');
    plan = exclusions.planRemoval({ [KIT]: true }, [KIT]);
    report(plan.changed && plan.next === undefined && same(plan.removed, [KIT]), 'taking out the last entry takes out the setting');
    plan = exclusions.planExclusions({ '**/Vendor/**': true, '**/Packages/Zed/**': true }, ['**/Packages/Zed/**'], ['**/Packages/Zed/**', KIT]);
    report(same(Object.keys(plan.next || {}), ['**/Vendor/**', KIT, '**/Packages/Zed/**']) && same(plan.added, [KIT]),
        "VSXcode's entries follow the user's, sorted, also where one is added after the others were written: every clone with the same packages writes the same text",
        JSON.stringify(plan.next));

    const packageManifest = '// swift-tools-version: 5.9\nimport PackageDescription\n\nlet package = Package(name: "Kit")\n';
    const withPackages = () => {
        const workspace = makeWorkspace();
        for (const folder of ['Packages/Kit', 'Packages/Other', '.build/checkouts/Dependency', 'node_modules/tool']) {
            workspace.write(`${folder}/Package.swift`, packageManifest);
        }
        return workspace;
    };
    const STARTED = { kind: 'activate', untilLog: KEPT_OFF, timeoutMs: 120000 };
    const options = { persistSettings: true, languageClient: {} };

    // Activation with the Swift extension there: written once, relative and sorted, remembered.
    let workspace = withPackages();
    let results = runSteps(workspace, [STARTED], options);
    noCrash(results, 'the entries');
    let writes = exclusionWrites(results);
    let value = exclusionsIn(workspace);
    report(writes.length === 1 && writes[0].target === 'workspace' && same(value, { [KIT]: true, [OTHER]: true }) && same(Object.keys(value || {}), [KIT, OTHER]),
        "once VSXcode's client runs beside the Swift extension, the entries are written once, in the workspace's settings, relative and sorted, for every package folder the walk finds (none under .build or node_modules)",
        `${writes.length} write(s): ${JSON.stringify(value)}`);
    report(same(storedState(workspace)[EXCLUSIONS_KEY], [KIT, OTHER]), 'and remembered as VSXcode\'s in workspace state', JSON.stringify(storedState(workspace)[EXCLUSIONS_KEY]));
    report(written(results, ['.vscode/settings.json']).length === 0 && userWrites(results).length === 0,
        `nothing else is written in the workspace, and nothing at user level but ${SKIP_LIST}`, [...written(results, ['.vscode/settings.json']), ...userWrites(results).map((event) => event.key)].join(', '));

    // A package that comes, a folder renamed as a whole (one delete and one create of the folder), and a package that goes.
    results = runSteps(workspace, [
        STARTED,
        { kind: 'fire', glob: '**/*', event: 'create', relative: 'Packages/New/Package.swift', write: { relative: 'Packages/New/Package.swift', contents: packageManifest },
            untilLog: 'a package folder came or went', timeoutMs: 10000 },
        { kind: 'fires', events: [
            { glob: '**/*', event: 'delete', relative: 'Packages/Kit', rename: { from: 'Packages/Kit', to: 'Packages/CoreKit' } },
            { glob: '**/*', event: 'create', relative: 'Packages/CoreKit' }
        ], untilLog: 'a package folder came or went', timeoutMs: 10000 },
        { kind: 'fire', glob: '**/*', event: 'delete', relative: 'Packages/Other/Package.swift', remove: 'Packages/Other/Package.swift', untilLog: 'a package folder came or went', timeoutMs: 10000 },
        { kind: 'wait', ms: 500 }
    ], options);
    noCrash(results, 'the entries, packages that come and go');
    value = exclusionsIn(workspace);
    report(same(value, { '**/Packages/CoreKit/**': true, '**/Packages/New/**': true }) && same(storedState(workspace)[EXCLUSIONS_KEY], ['**/Packages/CoreKit/**', '**/Packages/New/**']),
        "a Package.swift that appears brings its entry, a package folder renamed as a whole moves its entry, and one whose Package.swift goes loses it",
        JSON.stringify(value));
    report(exclusionWrites(results.slice(1)).length === 3, 'one write for each of the three', `${exclusionWrites(results.slice(1)).length} write(s)`);

    // The user's own entries stay, and one set to false; none for the workspace folder's own path or a glob character.
    workspace = withPackages();
    const own = path.basename(workspace.root);
    workspace.write(`${own}/Package.swift`, packageManifest);
    workspace.write('Packages/K[it]/Package.swift', packageManifest);
    workspace.write('.vscode/settings.json', JSON.stringify({ [EXCLUDE]: { '**/Vendor/**': true, [KIT]: false } }, null, 4));
    results = runSteps(workspace, [STARTED], options);
    noCrash(results, "the entries beside the user's own");
    value = exclusionsIn(workspace);
    report(same(value, { '**/Vendor/**': true, [KIT]: false, [OTHER]: true }) && same(storedState(workspace)[EXCLUSIONS_KEY], [OTHER]),
        "an entry of the user's own and one set to false are left as they are, and only VSXcode's own is remembered", JSON.stringify(value));
    report(logLinesOf(results, `no ${EXCLUDE.split('.')[1]} entry for ${own}`).length === 1 && logLinesOf(results, 'no excludePathsFromActivation entry for Packages/K[it]').length === 1,
        "a package folder whose entry would match the workspace folder's own path, and one whose path holds a glob character, get none, each said once");

    // Without the Swift extension nothing is written; it appearing while the window is open brings the entries.
    workspace = withPackages();
    results = runSteps(workspace, [
        { kind: 'activate', untilLog: "serves .* from VSXcode's build server", timeoutMs: 120000 },
        { kind: 'wait', ms: 1000 },
        { kind: 'extensions', appear: [SWIFT_EXTENSION], untilLog: KEPT_OFF, timeoutMs: 10000 }
    ], { ...options, missingExtensions: [SWIFT_EXTENSION] });
    noCrash(results, 'the entries, the Swift extension appearing');
    report(exclusionWrites(results.slice(0, 2)).length === 0 && exclusionWrites(results.slice(2)).length === 1 && same(exclusionsIn(workspace), { [KIT]: true, [OTHER]: true }),
        'without the Swift extension nothing is written, and its appearing while the window is open brings the entries once');

    // A write VS Code refuses: logged, one warning, nothing remembered.
    workspace = withPackages();
    results = runSteps(workspace, [{ kind: 'activate', untilLog: `could not write ${EXCLUDE}`, timeoutMs: 120000 }, { kind: 'wait', ms: 500 }],
        { ...options, failingSettings: [EXCLUDE] });
    noCrash(results, 'the entries, a refused write');
    const warnings = results.flatMap((result) => typed(result, 'notice')).filter((event) => event.message.includes("could not keep the Swift extension off this workspace's packages"));
    report(logLinesOf(results, `could not write ${EXCLUDE}`).length === 1 && warnings.length === 1 && !storedKeys(workspace).includes(EXCLUSIONS_KEY),
        "a write VS Code refuses is logged and shown once with VS Code's reason, and nothing is remembered", `${warnings.length} warning(s)`);

    // Leaving the mode: a Generate command takes them out; a walk that comes due after that writes nothing.
    workspace = withPackages();
    results = runSteps(workspace, [
        STARTED,
        { kind: 'fire', glob: '**/*', event: 'create', relative: 'Packages/Late/Package.swift', write: { relative: 'Packages/Late/Package.swift', contents: packageManifest } },
        { kind: 'command', id: 'vsxcode.createFromXcodeproj' },
        { kind: 'wait', ms: 2500 }
    ], options);
    noCrash(results, 'the entries, a Generate command');
    report(logLinesOf(results, `${OWN_SERVER} ends: Package.swift is generated on request, so this workspace uses the generated package from now on: removed the ${EXCLUDE.split('.')[1]} entries VSXcode wrote`).length === 1
        && exclusionsIn(workspace) === undefined && !storedKeys(workspace).includes(EXCLUSIONS_KEY),
        'a Generate command, which ends the in-memory mode, takes the entries out, and a walk that comes due after that writes none',
        `${JSON.stringify(exclusionsIn(workspace))}; remembered: ${JSON.stringify(storedState(workspace)[EXCLUSIONS_KEY])}; ${logLinesOf(results, '[swift-extension]').join(' | ').slice(0, 400)}`);

    // A window in package mode takes out what an in-memory window wrote, after the destination's arguments.
    workspace = withPackages();
    runSteps(workspace, [STARTED], options);
    workspace.write('Package.swift', '// swift-tools-version: 5.9\n// Managed by VSXcode — changes will be overwritten\n\nimport PackageDescription\n\nlet package = Package(name: "SyncApp")\n');
    results = runSteps(workspace, [{ kind: 'activate', untilLog: `removed the ${EXCLUDE.split('.')[1]} entries VSXcode wrote`, timeoutMs: 120000 }, { kind: 'wait', ms: 1000 }], options);
    noCrash(results, 'the entries, package mode');
    const order = results.flatMap((result) => typed(result, 'setting')).map((event) => event.key);
    report(exclusionsIn(workspace) === undefined && !storedKeys(workspace).includes(EXCLUSIONS_KEY) && order.includes(EXCLUDE),
        'a window in package mode takes out the entries an in-memory window wrote', order.join(', '));

    // The client library gives up on VSXcode's server: the entries go, as after a start that failed, and the log says
    // why; Restart Language Server brings the server and the entries back.
    workspace = withPackages();
    results = runSteps(workspace, [
        STARTED,
        { kind: 'client', giveUp: true, untilLog: 'will not start it again', timeoutMs: 10000 },
        { kind: 'wait', ms: 500 },
        { kind: 'command', id: 'vsxcode.restartLanguageServer', untilLog: KEPT_OFF, timeoutMs: 120000 }
    ], options);
    noCrash(results, 'the entries, the library gives up');
    const takenOut = exclusionWrites(results.slice(1, 3)).some((event) => event.removed);
    const writtenAgain = exclusionWrites([results[3]]).some((event) => event.value && event.value[KIT] === true);
    report(takenOut && logLinesOf(results, 'the client library will not start it again').length === 1 && writtenAgain && same(exclusionsIn(workspace), { [KIT]: true, [OTHER]: true }),
        "when the client library gives up on VSXcode's server the entries go and the log says why; Restart Language Server writes them again",
        `${exclusionWrites(results).map((event) => (event.removed ? 'removed' : JSON.stringify(event.value))).join(', ')}`);

    // A start held and failing, with a restart begun meanwhile: the superseded start warns of nothing, and the entries
    // are written once the restart's start succeeds.
    workspace = withPackages();
    results = runSteps(workspace, [
        { kind: 'activate', untilLanguage: 'start held', timeoutMs: 120000 },
        { kind: 'command', id: 'vsxcode.restartLanguageServer', noWait: true },
        { kind: 'client', release: 'start' },
        { kind: 'wait', ms: 500, untilLog: KEPT_OFF, timeoutMs: 120000 }
    ], { ...options, languageClient: { holdStart: 1, failStart: 1 } });
    noCrash(results, 'the entries, a held start that fails, a restart meanwhile');
    report(logLinesOf(results, 'could not start').length === 0 && same(exclusionsIn(workspace), { [KIT]: true, [OTHER]: true })
        && results.flatMap((result) => events(result, 'started')).length === 1,
    'a start that fails after a restart began warns of nothing, and the restart that succeeds writes the entries',
    `${logLinesOf(results, 'could not start').join(' | ').slice(0, 200)} | ${JSON.stringify(exclusionsIn(workspace))}`);
}

// ── The Swift extension's own server, turned off on request beside a root Package.swift ──

const DISABLE = 'swift.sourcekit-lsp.disable';
const SERVER_STATE = 'swiftExtensionServerOff';
const TURN_OFF = 'vsxcode.turnOffSwiftExtensionServer';
const TURN_ON = 'vsxcode.turnOnSwiftExtensionServer';
const OWN_ROOT_MANIFEST = '// swift-tools-version: 5.9\nimport PackageDescription\n\nlet package = Package(name: "Own")\n';
const disableWrites = (results) => results.flatMap((result) => typed(result || {}, 'setting')).filter((event) => event.key === DISABLE);
const dialogsOf = (results) => results.flatMap((result) => typed(result || {}, 'dialog'));
const infosOf = (results) => results.flatMap((result) => typed(result || {}, 'info')).map((event) => event.message);

function swiftExtensionServer() {
    console.log("beside the Swift extension: turning its server off and on");
    const server = require(path.join(OUT, 'utils', 'swiftExtensionServer.js'));
    const both = { wanted: true, written: true };
    const waiting = { wanted: true, written: false };
    let plan = server.planOnStop(both, true);
    report(plan.remove && same(plan.next, waiting), "when VSXcode's own client stops, its write goes and the wish stays", JSON.stringify(plan));
    plan = server.planOnStop(both, false);
    report(!plan.remove && plan.forgotten && plan.next === undefined, 'a value changed outside VSXcode stays, and VSXcode no longer manages it', JSON.stringify(plan));
    plan = server.planOnStop(undefined, true);
    report(!plan.remove && plan.next === undefined, "a value VSXcode did not write stays when VSXcode's client stops", JSON.stringify(plan));
    plan = server.planOnStart(waiting, undefined, true);
    report(plan.write && same(plan.next, both), 'when that client runs again, the wish is written again while the root holds a Package.swift', JSON.stringify(plan));
    plan = server.planOnStart(waiting, undefined, false);
    report(!plan.write && plan.next === undefined, 'and forgotten once the root holds none', JSON.stringify(plan));
    plan = server.planOnStart(both, true, false);
    report(plan.remove && plan.next === undefined, "VSXcode's write goes once the root holds no Package.swift: nothing is answered twice then", JSON.stringify(plan));
    plan = server.planOnStart(both, undefined, true);
    const removed = plan;
    plan = server.planOnStart(waiting, false, true);
    report(!removed.write && removed.forgotten && !plan.write && plan.forgotten,
        'a write removed outside VSXcode, or a value set to false, is never written again', `${JSON.stringify(removed)} ${JSON.stringify(plan)}`);
    plan = server.planOnStart(waiting, true, true);
    report(!plan.write && !plan.remove && same(plan.next, waiting), "someone else's true stays theirs: VSXcode does not take it for its own write", JSON.stringify(plan));
    const facts = { folders: 1, swiftExtensionThere: true, servedByVSXcode: true, rootManifest: 'own', alreadyOff: false };
    report(server.turnOffRefusal(facts) === undefined
        && /several folders/.test(server.turnOffRefusal({ ...facts, folders: 2 }))
        && /not installed or not enabled/.test(server.turnOffRefusal({ ...facts, swiftExtensionThere: false }))
        && /would leave none/.test(server.turnOffRefusal({ ...facts, servedByVSXcode: false }))
        && /holds no Package\.swift/.test(server.turnOffRefusal({ ...facts, rootManifest: 'none' }))
        && /already off/.test(server.turnOffRefusal({ ...facts, alreadyOff: true })),
        "the server is turned off only in a one-folder window VSXcode serves, beside the Swift extension, with a Package.swift at the root, and not twice");
    const tracked = server.turnOffDialog(path.join('.vscode', 'settings.json'), true).detail;
    const untracked = server.turnOffDialog(path.join('.vscode', 'settings.json'), undefined).detail;
    report(tracked.includes('.vscode/settings.json is tracked by git: this change shows up in your next commit')
        && untracked.includes('If .vscode/settings.json is ever committed') && untracked.includes(`"${DISABLE}": true to .vscode/settings.json`)
        && untracked.includes('the root Package.swift, and code of the root package that your Xcode project does not build'),
        'the question names the setting, the file, what loses its answers, and what committing the file does');

    const options = { persistSettings: true, languageClient: {} };
    const STARTED_ALONE = { kind: 'activate', untilLog: "serves .* from VSXcode's build server", timeoutMs: 120000 };
    const ownRoot = () => {
        const workspace = makeWorkspace();
        workspace.write('Package.swift', OWN_ROOT_MANIFEST);
        return workspace;
    };
    const disableIn = (workspace) => (settingsOf(workspace) || {})[DISABLE];

    // Turned off on request, kept by a later window, turned on again.
    let workspace = ownRoot();
    let results = runSteps(workspace, [STARTED_ALONE, { kind: 'command', id: TURN_OFF, answers: ['Turn Off'] }], options);
    noCrash(results, 'turning the server off');
    let dialogs = dialogsOf([results[1]]);
    report(dialogs.length === 1 && dialogs[0].message === "Turn off the Swift extension's language server in this workspace?" && same(dialogs[0].items, ['Turn Off'])
        && dialogs[0].detail.includes(`"${DISABLE}": true to .vscode/settings.json`) && dialogs[0].detail.includes('If .vscode/settings.json is ever committed'),
        'the command asks first, in a modal question naming the setting and the file, and outside a git repository says what committing the file would do',
        dialogs.map((dialog) => dialog.message).join(' | '));
    let writes = disableWrites(results);
    report(writes.length === 1 && writes[0].value === true && writes[0].target === 'workspace' && disableIn(workspace) === true
        && same(storedState(workspace)[SERVER_STATE], both) && userWrites(results).length === 0,
        "answered, the setting is written once, in the workspace's settings, and remembered as VSXcode's; nothing goes to user level",
        `${writes.length} write(s), value ${JSON.stringify(disableIn(workspace))}, state ${JSON.stringify(storedState(workspace)[SERVER_STATE])}`);
    results = runSteps(workspace, [STARTED_ALONE, { kind: 'command', id: TURN_ON }], options);
    noCrash(results, 'turning the server on again');
    writes = disableWrites(results);
    report(disableWrites([results[0]]).length === 0 && writes.length === 1 && writes[0].removed === true && disableIn(workspace) === undefined
        && storedState(workspace)[SERVER_STATE] === undefined && infosOf([results[1]]).some((message) => message.includes('on again in this workspace')),
        'a later window leaves the setting as it is, and Turn On removes it, forgets it and says so', `${writes.length} write(s)`);

    // Closed without Turn Off, and refused without a root Package.swift.
    workspace = ownRoot();
    results = runSteps(workspace, [STARTED_ALONE, { kind: 'command', id: TURN_OFF, answers: [null] }], options);
    noCrash(results, 'the question closed');
    report(dialogsOf(results).length === 1 && disableWrites(results).length === 0 && storedState(workspace)[SERVER_STATE] === undefined,
        'the question closed without Turn Off writes nothing');
    workspace = makeWorkspace();
    results = runSteps(workspace, [STARTED_ALONE, { kind: 'command', id: TURN_OFF, answers: ['Turn Off'] }], options);
    noCrash(results, 'no root Package.swift');
    report(dialogsOf(results).length === 0 && disableWrites(results).length === 0 && infosOf([results[1]]).some((message) => message.includes('holds no Package.swift')),
        'without a Package.swift at the root the command asks nothing, writes nothing and says why', infosOf([results[1]]).join(' | '));

    // A settings file git tracks: the question says the change shows up in the next commit.
    workspace = ownRoot();
    workspace.write('.vscode/settings.json', '{}\n');
    spawnSync('/usr/bin/git', ['init', '-q'], { cwd: workspace.root });
    spawnSync('/usr/bin/git', ['add', '.vscode/settings.json'], { cwd: workspace.root });
    results = runSteps(workspace, [STARTED_ALONE, { kind: 'command', id: TURN_OFF, answers: [null] }], options);
    noCrash(results, 'a settings file git tracks');
    dialogs = dialogsOf(results);
    report(dialogs.length === 1 && dialogs[0].detail.includes('.vscode/settings.json is tracked by git: this change shows up in your next commit'),
        'where git tracks the settings file, the question says the change shows up in the next commit and what committing it does');

    // A start that fails turns the Swift extension's server back on; one that succeeds afterwards turns it off again.
    workspace = ownRoot();
    runSteps(workspace, [STARTED_ALONE, { kind: 'command', id: TURN_OFF, answers: ['Turn Off'] }], options);
    results = runSteps(workspace, [
        { kind: 'activate', untilLog: "turned the Swift extension's language server back on", timeoutMs: 120000 },
        { kind: 'command', id: 'vsxcode.restartLanguageServer', untilLog: 'is off again in this workspace', timeoutMs: 120000 }
    ], { ...options, languageClient: { failStart: 1 } });
    noCrash(results, 'a start that fails, then one that succeeds');
    report(disableWrites([results[0]]).some((event) => event.removed) && disableWrites([results[1]]).some((event) => event.value === true)
        && disableIn(workspace) === true && same(storedState(workspace)[SERVER_STATE], both),
        "a start that fails turns the Swift extension's server back on, and the restart that succeeds turns it off again, as asked",
        `${disableWrites(results).map((event) => (event.removed ? 'removed' : JSON.stringify(event.value))).join(', ')}`);

    // A window in which VSXcode's start never begins (nothing selected) takes the write back: that server is the only one.
    let other = ownRoot();
    runSteps(other, [STARTED_ALONE, { kind: 'command', id: TURN_OFF, answers: ['Turn Off'] }], options);
    other.write(PROJECT, replaceOnce(SYNC_APP, '    "SDKROOT": "iphoneos",\n', '    "SDKROOT": "iphoneos",\n    "SUPPORTED_PLATFORMS": "watchos watchsimulator",\n'));
    const unselected = storedState(other);
    delete unselected.buildTaskConfig;
    fs.writeFileSync(other.statePath, JSON.stringify(unselected));
    results = runSteps(other, [{ kind: 'activate', untilLog: "nothing is selected yet: turned the Swift extension's language server back on", timeoutMs: 120000 }], options);
    noCrash(results, 'nothing selected');
    report(disableWrites(results).some((event) => event.removed) && disableIn(other) === undefined && same(storedState(other)[SERVER_STATE], waiting),
        "a window that begins no start of its own, nothing being selected, takes VSXcode's write back and keeps the wish for the start",
        `${disableWrites(results).length} write(s), state ${JSON.stringify(storedState(other)[SERVER_STATE])}`);

    // The Swift extension away while VSXcode's start fails: its write goes once that extension is there again.
    other = ownRoot();
    runSteps(other, [STARTED_ALONE, { kind: 'command', id: TURN_OFF, answers: ['Turn Off'] }], options);
    results = runSteps(other, [
        { kind: 'activate', untilLog: "VSXcode's language support could not start", timeoutMs: 120000 },
        { kind: 'extensions', appear: [SWIFT_EXTENSION], untilLog: "while VSXcode's own server is not running", timeoutMs: 10000 }
    ], { ...options, missingExtensions: [SWIFT_EXTENSION], languageClient: { failStart: 1 } });
    noCrash(results, 'the Swift extension coming back');
    report(disableWrites([results[0]]).length === 0 && disableWrites([results[1]]).some((event) => event.removed) && disableIn(other) === undefined,
        "with the Swift extension away when VSXcode's start fails, VSXcode's write goes once that extension is there again",
        `${disableWrites(results).map((event) => (event.removed ? 'removed' : JSON.stringify(event.value))).join(', ') || 'no write'}`);

    // Set to false outside VSXcode: the next window leaves it, and VSXcode manages it no more.
    workspace.write('.vscode/settings.json', `${JSON.stringify({ [DISABLE]: false }, null, 4)}\n`);
    results = runSteps(workspace, [STARTED_ALONE, { kind: 'wait', ms: 500 }], options);
    noCrash(results, 'a value changed outside VSXcode');
    report(disableWrites(results).length === 0 && disableIn(workspace) === false && storedState(workspace)[SERVER_STATE] === undefined
        && logLinesOf(results, 'was changed outside VSXcode').length === 1,
        'a value changed outside VSXcode is left, and VSXcode no longer turns that server off here');

    // Package mode: the Swift extension's server is the only one; a value that turns it off is said in the log.
    workspace = makeWorkspace();
    workspace.write('Package.swift', '// swift-tools-version: 5.9\n// Managed by VSXcode — changes will be overwritten\n\nimport PackageDescription\n\nlet package = Package(name: "SyncApp")\n');
    workspace.write('.vscode/settings.json', `${JSON.stringify({ [DISABLE]: true }, null, 4)}\n`);
    results = runSteps(workspace, [{ kind: 'activate' }, { kind: 'command', id: TURN_OFF, answers: ['Turn Off'] }], { persistSettings: true });
    noCrash(results, 'package mode');
    report(logLinesOf(results, `${DISABLE} is on for this workspace`).length === 1 && dialogsOf(results).length === 0 && disableWrites(results).length === 0
        && disableIn(workspace) === true && infosOf([results[1]]).some((message) => message.includes('would leave none')),
        "in package mode the command refuses, and a value that turns the Swift extension's server off is left and said once in the log",
        infosOf([results[1]]).join(' | '));
}

// ── The manifests of the workspace's packages ──

function packageManifests() {
    console.log("the manifests of the workspace's packages");
    const manifest = (tools, name, body = '') => `// swift-tools-version: ${tools}\nimport PackageDescription\n\nlet package = Package(name: "${name}")\n${body}`;
    const workspace = makeWorkspace();
    workspace.write('Packages/Kit/Package.swift', manifest('5.9', 'Kit'));
    workspace.write('Packages/Other/Package.swift', manifest('6.0', 'Other'));
    workspace.write('Packages/Bad/Package.swift', '// a comment first\nimport PackageDescription\n');
    workspace.write('.build/checkouts/Dependency/Package.swift', manifest('5.9', 'Dependency'));
    workspace.write('node_modules/tool/Package.swift', manifest('5.9', 'Tool'));
    // A package folder inside the app's synchronized folder: the app's target holds its manifest among its sources.
    workspace.write('SyncApp/Inner/Package.swift', manifest('5.9', 'Inner'));
    const REFRESHED = '\\[manifests\\]: build graph refreshed';
    const results = runSteps(workspace, [
        /* 0 */ { kind: 'activate', untilLog: "serves .* from VSXcode's build server", timeoutMs: 120000 },
        /* 1 */ { kind: 'fire', glob: '**/*', event: 'create', relative: 'Packages/New/Package.swift', write: { relative: 'Packages/New/Package.swift', contents: manifest('6.2', 'New') }, untilLog: REFRESHED, timeoutMs: 10000 },
        /* 2 */ { kind: 'fire', glob: '**/*', event: 'delete', relative: 'Packages/Other/Package.swift', remove: 'Packages/Other/Package.swift', untilLog: REFRESHED, timeoutMs: 10000 },
        /* 3 */ { kind: 'fire', glob: '**/*', event: 'change', relative: 'Packages/Kit/Package.swift', write: { relative: 'Packages/Kit/Package.swift', contents: manifest('6.0', 'Kit') }, untilLog: REFRESHED, timeoutMs: 10000 },
        // Saved with its first line as it was: nothing to serve anew.
        /* 4 */ { kind: 'fire', glob: '**/*', event: 'change', relative: 'Packages/Kit/Package.swift', write: { relative: 'Packages/Kit/Package.swift', contents: manifest('6.0', 'Kit', '// saved\n') } },
        /* 5 */ { kind: 'wait', ms: 1500 },
        /* 6 */ { kind: 'prepare', targets: ['Packages/Kit/Package.swift'] },
        /* 7 */ { kind: 'wait', ms: 1500 }
    ], { languageClient: {} });
    noCrash(results, "the packages' manifests");
    const lastView = (result) => events(result || {}, 'view').slice(-1)[0];
    const manifestsIn = (result) => (lastView(result) || {}).notBuildable || [];
    const names = (result) => manifestsIn(result).map((entry) => entry.name).join(', ');
    const versions = (result, name) => {
        const entry = manifestsIn(result).find((each) => each.name === name);
        const list = (entry && entry.arguments) || [];
        return `${list[list.indexOf('-swift-version') + 1]} ${list[list.indexOf('-package-description-version') + 1]}`;
    };
    const notices = (result) => events(result || {}, 'notice').length;
    const atStart = lastView(results[0]) || {};
    const kit = manifestsIn(results[0]).find((entry) => entry.name === 'Packages/Kit/Package.swift') || {};
    const caches = new Set([...(atStart.targets || []), ...manifestsIn(results[0])].map((entry) => entry.moduleCache));
    report(names(results[0]) === 'Packages/Kit/Package.swift, Packages/Other/Package.swift' && manifestsIn(results[0]).every((entry) => (entry.tags || []).includes('not-buildable'))
        && JSON.stringify(kit.sources) === JSON.stringify(['Packages/Kit/Package.swift']) && versions(results[0], 'Packages/Kit/Package.swift') === '5 5.9.0'
        && versions(results[0], 'Packages/Other/Package.swift') === '6 6.0.0' && caches.size === 1 && !caches.has(undefined),
        "in in-memory mode the model holds a target per package folder, tagged not-buildable, holding its manifest, with SwiftPM's language and package-description versions and the workspace's module cache; none under .build or node_modules, none for a first line SwiftPM refuses",
        `${names(results[0])}; ${versions(results[0], 'Packages/Kit/Package.swift')}; ${caches.size} cache(s)`);
    report(logLinesOf([results[0]], '[manifests] serves 2 package manifest(s): Packages/Kit/Package.swift (tools 5.9.0), Packages/Other/Package.swift (tools 6.0.0)').length === 1
        && logLinesOf(results, '[manifests] Packages/Bad/Package.swift gets no target: its first line is no tools version SwiftPM reads').length === 1,
        "the log names the manifests served, and once the one whose first line SwiftPM refuses");
    const app = (atStart.targets || []).find((entry) => entry.name === 'SyncApp') || {};
    report((app.sources || []).includes(path.join('SyncApp', 'Inner', 'Package.swift')) && !names(results[0]).includes('SyncApp/Inner')
        && logLinesOf(results, '[manifests] SyncApp/Inner/Package.swift gets no target: SyncApp holds it among its sources').length === 1,
        "a manifest a target of the project holds among its sources stays that target's, and the log says so once", (app.sources || []).join(', '));
    report(logLinesOf([results[0]], `serves ${path.basename(workspace.root)} from VSXcode's build server: ${(atStart.targets || []).length} target(s)`).length === 1,
        "the log's count of the targets served leaves the manifests out, as before", `${(atStart.targets || []).length} target(s)`);
    report(notices(results[1]) === 1 && names(results[1]) === 'Packages/Kit/Package.swift, Packages/New/Package.swift, Packages/Other/Package.swift' && versions(results[1], 'Packages/New/Package.swift') === '6 6.2.0',
        'a Package.swift that appears brings its target, with one notice', `${notices(results[1])} notice(s); ${names(results[1])}`);
    report(notices(results[2]) === 1 && names(results[2]) === 'Packages/Kit/Package.swift, Packages/New/Package.swift',
        'one that goes takes its target out, with one notice', `${notices(results[2])} notice(s); ${names(results[2])}`);
    report(notices(results[3]) === 1 && versions(results[3], 'Packages/Kit/Package.swift') === '6 6.0.0',
        "a changed tools-version line changes the manifest's arguments, with one notice", `${notices(results[3])} notice(s); ${versions(results[3], 'Packages/Kit/Package.swift')}`);
    report(notices(results[4]) + notices(results[5]) === 0 && logLinesOf(results.slice(4, 6), '[manifests]: build graph refreshed').length === 0,
        'a manifest saved with its first line as it was brings no refresh and no notice');
    const answered = [...events(results[6], 'prepare answered'), ...events(results[7], 'prepare answered')];
    report(answered.length === 1 && answered[0].ms < 1000 && logLinesOf(results, 'background build started').length === 0 && results.every((result) => typed(result, 'shell').length === 0),
        'with nothing built, a request naming only a manifest is answered at once and starts no build', `${answered.map((answer) => `${answer.ms} ms`).join(', ') || 'no answer'}`);
}

function cleanDerivedData() {
    console.log('Clean DerivedData');
    // An isolated home of its own: legacy-folder and scheme-folder deletions never touch the host's real DerivedData.
    const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vsxcode-language-support-clean-')));
    homes.push(home);
    const ddBase = path.join(home, 'Library', 'Developer', 'VSCode', 'DerivedData');
    const indexBase = path.join(home, 'Library', 'Developer', 'VSCode', 'Index');
    const classesBase = path.join(home, 'Library', 'Developer', 'VSCode', 'DerivedSources');
    const runsBase = path.join(home, 'Library', 'Developer', 'VSCode', 'Runs');
    const runInHome = (workspace, steps, standIn = {}, extra = {}) =>
        runSteps(workspace, steps, { ...extra, languageClient: standIn, environment: { HOME: home } });

    const SCHEMES_PICK = 'Clean "SyncApp"';
    const EDITORS_PICK = "Clean the Editor's Build Folder and Index";
    const RUNS_PICK = 'Clean Run Records';
    const LEGACY_PICK = 'Clean Legacy Build Folders (2)';
    const cleanScheme = { kind: 'command', id: 'vsxcode.sidebar.cleanDerivedData', inputs: [SCHEMES_PICK], answers: [{ answer: 'Delete', when: 'scheme "SyncApp"' }] };
    const cleanEditors = { kind: 'command', id: 'vsxcode.sidebar.cleanDerivedData', inputs: [EDITORS_PICK], answers: [{ answer: 'Delete', when: "the editor's build folder and index" }] };
    const cleanRuns = { kind: 'command', id: 'vsxcode.sidebar.cleanDerivedData', inputs: [RUNS_PICK], answers: [{ answer: 'Delete', when: 'saved run records and logs for this workspace' }] };
    const cleanLegacy = { kind: 'command', id: 'vsxcode.sidebar.cleanDerivedData', inputs: [LEGACY_PICK], answers: [{ answer: 'Delete', when: '2 legacy build folders ("OldAppScheme", "OldKitScheme") from before workspace isolation' }] };
    const prepare = () => {
        const workspace = makeWorkspace();
        runInHome(workspace, [{ kind: 'activate' }]);
        const stored = JSON.parse(fs.readFileSync(workspace.statePath, 'utf8')).buildTaskConfig;
        if (!stored || stored.schemeName !== 'SyncApp') {
            throw new Error(`the stored scheme is ${stored && stored.schemeName}, not the fixture's: Clean DerivedData is not run`);
        }
        const key = workspaceKey(workspace.root);
        const indexRoot = path.join(indexBase, key);
        const sentinel = path.join(indexRoot, 'index-store', 'sentinel');
        fs.mkdirSync(path.dirname(sentinel), { recursive: true });
        fs.writeFileSync(sentinel, 'x');
        // What an editor build would have left: its folder lies in the same tree.
        const built = path.join(indexRoot, 'DerivedData', 'Build', 'Products', 'sentinel');
        fs.mkdirSync(path.dirname(built), { recursive: true });
        fs.writeFileSync(built, 'x');
        const wsDerived = path.join(ddBase, key);
        const schemeFolder = path.join(wsDerived, 'SyncApp');
        fs.mkdirSync(schemeFolder, { recursive: true });
        fs.writeFileSync(path.join(wsDerived, 'workspace.json'), JSON.stringify({ workspacePath: workspace.root, pid: process.pid }) + '\n');
        return { workspace, sentinel, built, wsDerived, schemeFolder };
    };
    const offered = (result) => ((typed(result || {}, 'quickPick')[0] || {}).labels || []);
    const confirmation = (result) => typed(result || {}, 'dialog').map((event) => event.message).join(' | ');
    const stopsAndStarts = (result) => events(result || {}).filter((event) => ['stop', 'starting', 'started'].includes(event.what)).map((event) => event.what);

    // The user's own build folder of the scheme: what the editor has stays, and the empty workspace DerivedData folder goes with it.
    let { workspace, sentinel, built, wsDerived, schemeFolder } = prepare();
    let results = runInHome(workspace, [{ kind: 'activate' }, cleanScheme]);
    noCrash(results, 'clean, the scheme');
    report(same(offered(results[1]).slice(0, 2), [SCHEMES_PICK, EDITORS_PICK]), "the scheme's own build folder and the editor's are picks of their own, in that order",
        offered(results[1]).slice(0, 2).join(' | '));
    report(!fs.existsSync(schemeFolder) && !fs.existsSync(wsDerived) && fs.existsSync(sentinel) && fs.existsSync(built),
        "the scheme's pick removes the workspace's build folder of that scheme (and its now-empty workspace tree) and leaves the editor's build folder and index");
    report(/scheme "SyncApp"/.test(confirmation(results[1])) && !/editor/.test(confirmation(results[1])) && stopsAndStarts(results[1]).length === 0,
        'its confirmation names the scheme alone, and the language support is neither stopped nor started', `${confirmation(results[1]).slice(0, 160)}; ${stopsAndStarts(results[1]).join(', ') || 'no stop'}`);

    // The editor's own: the tree goes, the user's folder stays.
    ({ workspace, sentinel, built, wsDerived, schemeFolder } = prepare());
    results = runInHome(workspace, [{ kind: 'activate' }, cleanEditors]);
    noCrash(results, "clean, the editor's folder");
    report(!fs.existsSync(sentinel) && !fs.existsSync(built) && fs.existsSync(schemeFolder), "the editor's pick removes the editor's build folder and index and leaves the user's build folder");
    report(/The editor builds and indexes again\. Your own build folders stay\./.test(confirmation(results[1])), 'its confirmation says what follows and what stays', confirmation(results[1]).slice(0, 200));
    report(same(stopsAndStarts(results[1]), ['stop', 'starting', 'started']), 'between one stop of the language support and one new start', events(results[1]).map((event) => event.what).join(', '));
    report(
        (results[1].log || []).some((line) => line.includes("[clean-derived-data] removed the editor's build folder and index") && !line.includes('0 scheme tree')),
        "the editor's clean logs only what it removed (no '0 scheme tree(s)')",
        (results[1].log || []).filter((line) => line.includes('[clean-derived-data]')).join(' | ')
    );

    // In package mode, where VSXcode's manifest is in the folder: a tree an earlier in-memory window left is offered too.
    ({ workspace, sentinel, built, wsDerived, schemeFolder } = prepare());
    workspace.write('Package.swift', '// swift-tools-version: 5.9\n// Managed by VSXcode — changes will be overwritten\n\nimport PackageDescription\n\nlet package = Package(name: "SyncApp")\n');
    results = runSteps(workspace, [{ kind: 'activate' }, cleanScheme, cleanEditors], { environment: { HOME: home } });
    noCrash(results, 'clean, in package mode');
    report((results[0].log || []).some((line) => line.includes(`[language] ${FILE_BASED}: `)) && offered(results[1]).includes(EDITORS_PICK) && !fs.existsSync(schemeFolder),
        "in package mode the tree an in-memory window left is a pick too, and the scheme's pick leaves it");
    report(!fs.existsSync(sentinel) && !fs.existsSync(built) && confirmation(results[2]).includes(`A window with ${OWN_SERVER} left them`),
        'that pick removes it, with a confirmation that says whose it was', confirmation(results[2]).slice(0, 200));

    // With no build folder of the user's for the scheme, which is the usual state before the first Build, the
    // editor's pick comes first (a list is shown only where other picks are there).
    ({ workspace, sentinel, built, wsDerived, schemeFolder } = prepare());
    fs.rmSync(wsDerived, { recursive: true, force: true });
    results = runInHome(workspace, [{ kind: 'activate' }, cleanEditors]);
    noCrash(results, "clean, with no build folder of the user's");
    const listed = offered(results[1]);
    report(!fs.existsSync(sentinel) && !fs.existsSync(built) && (listed.length === 0 || listed[0] === EDITORS_PICK),
        "where the scheme has no build folder of the user's, the editor's pick is the first, or the only one, and removes the tree",
        listed.length === 0 ? 'the only pick: no list was shown' : `first of ${listed.length}`);

    // Legacy pre-4.1.0 folders: positive DerivedData root evidence required; unmarked 4.1.0 workspace dirs and unrelated dirs stay untouched.
    ({ workspace, sentinel, built, wsDerived, schemeFolder } = prepare());
    const codegenDir = path.join(classesBase, workspaceKey(workspace.root), 'SyncApp');
    fs.mkdirSync(codegenDir, { recursive: true });
    fs.writeFileSync(path.join(codegenDir, 'Entity+CoreDataClass.swift'), '// generated\n');
    const otherWorkspacePath = path.join(home, 'nowhere', 'OtherWorktree');
    const otherWsDerived = path.join(ddBase, workspaceKey(otherWorkspacePath));
    fs.mkdirSync(path.join(otherWsDerived, 'OtherScheme', 'Build'), { recursive: true });
    fs.writeFileSync(path.join(otherWsDerived, 'workspace.json'), JSON.stringify({ workspacePath: otherWorkspacePath, pid: process.pid }) + '\n');
    // Unmarked 4.1.0 workspace dir (e.g. marker write failed; Build lives one level deeper under <scheme>/Build) and an unrelated folder.
    const unmarkedWorkspaceDir = path.join(ddBase, 'UnmarkedWorktree-abcdef012345');
    fs.mkdirSync(path.join(unmarkedWorkspaceDir, 'SomeScheme', 'Build'), { recursive: true });
    const unrelatedDir = path.join(ddBase, 'OtherToolCache');
    fs.mkdirSync(unrelatedDir, { recursive: true });
    fs.writeFileSync(path.join(unrelatedDir, 'notes.txt'), 'keep');
    const legacyA = path.join(ddBase, 'OldAppScheme');
    const legacyB = path.join(ddBase, 'OldKitScheme');
    fs.mkdirSync(path.join(legacyA, 'Build'), { recursive: true });
    fs.mkdirSync(legacyB, { recursive: true });
    fs.writeFileSync(path.join(legacyB, 'info.plist'), '<plist/>');
    results = runInHome(workspace, [{ kind: 'activate' }, cleanLegacy]);
    noCrash(results, 'clean, legacy build folders');
    report(offered(results[1]).includes(LEGACY_PICK), 'legacy pre-4.1.0 folders (with positive DerivedData root evidence) are offered as a pick of their own', offered(results[1]).join(' | '));
    report(!fs.existsSync(legacyA) && !fs.existsSync(legacyB)
        && fs.existsSync(schemeFolder) && fs.existsSync(otherWsDerived)
        && fs.existsSync(unmarkedWorkspaceDir) && fs.existsSync(unrelatedDir)
        && fs.existsSync(codegenDir) && fs.existsSync(sentinel),
        'cleaning legacy folders deletes only verified legacy roots and leaves unmarked 4.1.0 workspaces, unrelated folders, codegen, and index intact');
    report(stopsAndStarts(results[1]).length === 0 && !/Core Data codegen will be regenerated/.test(confirmation(results[1]))
        && confirmation(results[1]).includes('("OldAppScheme", "OldKitScheme")')
        && (results[1].log || []).some((line) => line.includes('[clean-derived-data] removed 2 legacy build folder(s)')),
        'cleaning legacy folders names concrete folders in confirmation and does not restart the language server', confirmation(results[1]).slice(0, 220));
    fs.rmSync(unmarkedWorkspaceDir, { recursive: true, force: true });
    fs.rmSync(unrelatedDir, { recursive: true, force: true });

    // Pre-4.1.0 folders that failed during SPM resolution (holding only SourcePackages/ or Index.noindex/) are positively detected, while unmarked 4.1.0 workspace dirs remain spared.
    const legacySpm = path.join(ddBase, 'LegacySpmScheme');
    const legacyIdx = path.join(ddBase, 'LegacyIndexScheme');
    const unmarkedSpmWs = path.join(ddBase, 'UnmarkedSpm-abcdef012345');
    fs.mkdirSync(path.join(legacySpm, 'SourcePackages'), { recursive: true });
    fs.mkdirSync(path.join(legacyIdx, 'Index.noindex'), { recursive: true });
    fs.mkdirSync(path.join(unmarkedSpmWs, 'SomeScheme', 'SourcePackages'), { recursive: true });
    const spmLegacyRes = runInHome(workspace, [
        { kind: 'activate' },
        {
            kind: 'command',
            id: 'vsxcode.sidebar.cleanDerivedData',
            inputs: ['Clean Legacy Build Folders (2)'],
            answers: [{ answer: 'Delete', when: '2 legacy build folders ("LegacyIndexScheme", "LegacySpmScheme")' }],
        }
    ]);
    noCrash(spmLegacyRes, 'clean, SourcePackages and Index.noindex legacy folders');
    report(!fs.existsSync(legacySpm) && !fs.existsSync(legacyIdx) && fs.existsSync(unmarkedSpmWs),
        'SourcePackages and Index.noindex legacy roots are cleaned while unmarked 4.1.0 workspace dirs stay untouched');
    fs.rmSync(unmarkedSpmWs, { recursive: true, force: true });

    // More than 5 legacy folders: confirmation lists the first 5 sorted names plus ", and N more".
    const manyLegacy = ['Legacy06', 'Legacy02', 'Legacy05', 'Legacy01', 'Legacy04', 'Legacy03'].map((name) => {
        const dir = path.join(ddBase, name);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'info.plist'), '<plist/>');
        return dir;
    });
    const manyLegacyRes = runInHome(workspace, [
        { kind: 'activate' },
        {
            kind: 'command',
            id: 'vsxcode.sidebar.cleanDerivedData',
            inputs: ['Clean Legacy Build Folders (6)'],
            answers: [{ answer: 'Delete', when: '6 legacy build folders ("Legacy01", "Legacy02", "Legacy03", "Legacy04", "Legacy05", and 1 more)' }],
        }
    ]);
    noCrash(manyLegacyRes, 'clean, > 5 legacy folders truncation');
    report(manyLegacy.every((dir) => !fs.existsSync(dir))
        && confirmation(manyLegacyRes[1]).includes('("Legacy01", "Legacy02", "Legacy03", "Legacy04", "Legacy05", and 1 more)'),
        'legacy confirmation sorts and truncates > 5 folder names with "and N more" and removes all of them',
        confirmation(manyLegacyRes[1]).slice(0, 220));

    // Clean Run Records: removes Runs/<workspaceKey> while leaving DerivedData, Core Data codegen, and SourceKit-LSP untouched.
    const runsDir = path.join(runsBase, workspaceKey(workspace.root));
    fs.mkdirSync(runsDir, { recursive: true });
    fs.writeFileSync(path.join(runsDir, 'latest.json'), '{"schemaVersion":1}\n');
    const cleanRunsRes = runInHome(workspace, [{ kind: 'activate' }, cleanRuns]);
    noCrash(cleanRunsRes, 'clean, run records');
    report(offered(cleanRunsRes[1]).includes(RUNS_PICK)
        && !fs.existsSync(runsDir)
        && fs.existsSync(schemeFolder) && fs.existsSync(codegenDir) && fs.existsSync(sentinel)
        && stopsAndStarts(cleanRunsRes[1]).length === 0
        && (cleanRunsRes[1].log || []).some((line) => line.includes('[clean-derived-data] removed run records under')),
        'Clean Run Records removes only Runs/<workspaceKey> without touching DerivedData, codegen, or restarting the language server',
        offered(cleanRunsRes[1]).join(' | '));

    // When a workspace has Core Data codegen and legacy folders (but no workspace DerivedData or index), both Clean Core Data Codegen and Clean Legacy Build Folders are offered.
    const onlyCodegenAndLegacy = makeWorkspace();
    onlyCodegenAndLegacy.write('Package.swift', '// swift-tools-version: 5.9\n// Managed by VSXcode — changes will be overwritten\n\nimport PackageDescription\n\nlet package = Package(name: "SyncApp")\n');
    onlyCodegenAndLegacy.write(`${MODEL}/Model.xcdatamodel/contents`, model(['Item']));
    const onlyCodegenDir = path.join(classesBase, workspaceKey(onlyCodegenAndLegacy.root), 'SyncApp');
    const legacySolo = path.join(ddBase, 'SoloLegacyScheme');
    fs.mkdirSync(path.join(legacySolo, 'Logs'), { recursive: true });
    const legacyOnlyRes = runSteps(onlyCodegenAndLegacy, [
        { kind: 'activate' },
        { kind: 'command', id: 'vsxcode.sidebar.cleanDerivedData', inputs: ['Clean Legacy Build Folders (1)'], answers: [{ answer: 'Delete', when: 'legacy build folder "SoloLegacyScheme"' }] }
    ], { environment: { HOME: home } });
    noCrash(legacyOnlyRes, 'clean, codegen + legacy in package mode');
    report(same(offered(legacyOnlyRes[1]), ['Clean Core Data Codegen', 'Clean Legacy Build Folders (1)'])
        && !fs.existsSync(legacySolo) && fs.existsSync(onlyCodegenDir),
        'legacy folders never hide Clean Core Data Codegen, and cleaning them leaves the codegen tree alone',
        offered(legacyOnlyRes[1]).join(' | '));
    const staleCodegenMarker = path.join(onlyCodegenDir, 'stale-marker.txt');
    fs.writeFileSync(staleCodegenMarker, 'stale');
    const cleanCodegenRes = runSteps(onlyCodegenAndLegacy, [
        { kind: 'activate' },
        { kind: 'command', id: 'vsxcode.sidebar.cleanDerivedData', answers: [{ answer: 'Delete', when: 'Core Data codegen' }] }
    ], { environment: { HOME: home } });
    noCrash(cleanCodegenRes, 'clean, codegen alone in package mode');
    report(
        !fs.existsSync(staleCodegenMarker) && fs.existsSync(onlyCodegenDir)
            && (cleanCodegenRes[1].log || []).some((line) => line.includes('[clean-derived-data] removed the Core Data codegen tree') && !line.includes('0 scheme tree')),
        "Clean Core Data Codegen wipes and regenerates the codegen tree and logs only what it removed (no '0 scheme tree(s)')",
        (cleanCodegenRes[1].log || []).filter((line) => line.includes('[clean-derived-data]')).join(' | ')
    );
    // With nothing of this workspace at all (no scheme folder, no index, no codegen), a lone legacy folder is still cleanable (not reported as already clean).
    const loneLegacy = path.join(ddBase, 'LoneLegacyScheme');
    fs.mkdirSync(path.join(loneLegacy, 'ModuleCache.noindex'), { recursive: true });
    const bareWorkspace = makeWorkspace();
    bareWorkspace.write('Package.swift', '// swift-tools-version: 5.9\n// Managed by VSXcode — changes will be overwritten\n\nimport PackageDescription\n\nlet package = Package(name: "SyncApp")\n');
    const loneLegacyRes = runSteps(bareWorkspace, [
        { kind: 'activate' },
        { kind: 'command', id: 'vsxcode.sidebar.cleanDerivedData', answers: [{ answer: 'Delete', when: 'legacy build folder "LoneLegacyScheme"' }] }
    ], { environment: { HOME: home } });
    noCrash(loneLegacyRes, 'clean, lone legacy folder');
    report(!fs.existsSync(loneLegacy), 'a lone legacy folder is still offered and deleted when this workspace has no DerivedData, index or codegen');

    // A lone Runs/<workspaceKey> tree is also cleanable directly (not reported as already clean).
    const loneRunsDir = path.join(runsBase, workspaceKey(bareWorkspace.root));
    fs.mkdirSync(loneRunsDir, { recursive: true });
    fs.writeFileSync(path.join(loneRunsDir, 'latest.json'), '{"schemaVersion":1}\n');
    const loneRunsRes = runSteps(bareWorkspace, [
        { kind: 'activate' },
        { kind: 'command', id: 'vsxcode.sidebar.cleanDerivedData', answers: [{ answer: 'Delete', when: 'saved run records and logs for this workspace' }] }
    ], { environment: { HOME: home } });
    noCrash(loneRunsRes, 'clean, lone run records folder');
    report(!fs.existsSync(loneRunsDir), 'a lone Runs/<workspaceKey> tree is cleanable directly when no DerivedData, index, codegen, or legacy folders exist');

    ({ workspace, sentinel, built, wsDerived, schemeFolder } = prepare());
    results = runInHome(workspace, [{ kind: 'activate' }, cleanEditors], { processOutlivesStop: true, watch: sentinel });
    noCrash(results, 'clean, with a server that outlives its stop');
    const order = events(results[1]).map((event) => event.what);
    const kill = events(results[1], 'kill')[0];
    report(kill !== undefined && kill.signal === 'SIGKILL' && kill.watched === true && !fs.existsSync(sentinel) && order.indexOf('kill') < order.indexOf('starting'),
        'a server that outlives its stop is killed before the index goes and before the new start', order.join(', '));

    // Beside the Swift extension, with a package in the folder: its entry follows VSXcode's own client.
    ({ workspace, sentinel, built, wsDerived, schemeFolder } = prepare());
    workspace.write('Packages/Kit/Package.swift', '// swift-tools-version: 5.9\nimport PackageDescription\n\nlet package = Package(name: "Kit")\n');
    // The restart command is what the warning's Try Again runs.
    results = runSteps(workspace, [
        { kind: 'activate', untilLog: KEPT_OFF, timeoutMs: 120000 },
        cleanEditors,
        { kind: 'wait', ms: 1000 },
        { kind: 'command', id: 'vsxcode.restartLanguageServer', untilLog: KEPT_OFF, timeoutMs: 60000 }
    ], { languageClient: { failStart: 2 }, persistSettings: true, environment: { HOME: home } });
    noCrash(results, 'clean, with a start that fails');
    const [opened, cleaned, , retried] = results;
    const warned = cleaned ? typed(cleaned, 'notice').filter((event) => event.message.includes("VSXcode's language support could not start again: ")) : [];
    report(cleaned !== undefined && (cleaned.log || []).filter((line) => line.includes("[language] VSXcode's language support could not start again: ")).length === 1
        && warned.length === 1 && same(warned[0].items, ['Try Again', 'Generate Package.swift']),
        'a new start that fails is logged and told once, in a warning with the two ways on', warned.map((event) => (event.items || []).join(' / ')).join(' | ') || 'no warning');
    report(!fs.existsSync(path.join(workspace.root, 'Package.swift')) && written(results, ['.vscode/settings.json']).length === 0,
        'and nothing is generated or written in its place', written(results, ['.vscode/settings.json']).join(', '));
    const removedThen = cleaned ? exclusionWrites([cleaned]).filter((event) => event.removed || event.value === undefined) : [];
    report(exclusionWrites([opened || {}]).length === 1 && removedThen.length === 1,
        "the Swift extension's entry, written once VSXcode's client ran, is taken out when the new start fails: that extension's server is then the only one that can answer for the package",
        `${exclusionWrites([opened || {}]).length} write(s) at the start, ${removedThen.length} removal(s)`);
    report(retried !== undefined && events(retried, 'started').length === 1 && views(retried).length >= 1 && exclusionWrites([retried]).length === 1
        && same(exclusionsIn(workspace), { '**/Packages/Kit/**': true }),
        'the restart command starts the client again, and the entry comes back with it',
        `${retried ? events(retried, 'started').length : 0} start(s), ${JSON.stringify(exclusionsIn(workspace))}`);
}

/** A temp workspace with the check's own project, whose build waits in a script phase while a marker exists. */
function fixtureWorkspace() {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vsxcode-language-support-')));
    const workspace = { root, statePath: path.join(root, '..', `${path.basename(root)}-state.json`) };
    const marker = path.join(root, '..', `${path.basename(root)}-wait`);
    const afterMarker = `${marker}-after`;
    const write = (relative, contents) => {
        fs.mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
        fs.writeFileSync(path.join(root, relative), contents);
    };
    const fixture = path.join(__dirname, 'fixtures', 'background-build');
    const project = replaceOnce(replaceOnce(fs.readFileSync(path.join(fixture, 'VSXcodeCheck.xcproj.txt'), 'utf8'), '__WAIT_MARKER__', marker), '__WAIT_AFTER_MARKER__', afterMarker);
    write(FIXTURE_PROJECT_FILE, project);
    const sources = {
        ...JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'build-server', 'sources.json'), 'utf8')).files,
        ...JSON.parse(fs.readFileSync(path.join(fixture, 'sources.json'), 'utf8')).files
    };
    for (const [relative, contents] of Object.entries(sources)) { write(relative, contents); }
    workspace.write = write;
    workspaces.push(workspace);
    return { workspace, root, marker, afterMarker, project, sources };
}
const FIXTURE_PROJECT_FILE = 'VSXcodeCheck.xcodeproj/project.xcproj';
const FIXTURE_SCHEME = 'VSXcodeCheckMain';
const FIXTURE_SCHEME_FILE = `VSXcodeCheck.xcodeproj/xcshareddata/xcschemes/${FIXTURE_SCHEME}.xcscheme`;
/** The editor's builds a step ran, by their command lines; xcodebuild's listings of a scheme's targets are apart. */
const isListing = (commandLine) => / -showBuildSettings -json /.test(commandLine);
const shells = (result) => typed(result || {}, 'shell').map((event) => event.commandLine).filter((commandLine) => !isListing(commandLine));
const listings = (result) => typed(result || {}, 'shell').map((event) => event.commandLine).filter(isListing);
const quoted = (text) => `'${text.replace(/'/g, `'\\''`)}'`;

function editorBuilds() {
    console.log("the editor's builds");

    // The check's own project. Its build waits in a script phase while a marker exists: at its start, before anything
    // is compiled, for the first marker, and at its end, after every target has been compiled, for the second.
    // xcodebuild prints no other task's lines while a script phase runs, so only a build that waits at its end has
    // printed what it compiled.
    const { workspace, root, marker, afterMarker, project, sources } = fixtureWorkspace();
    const userDerived = derivedDataWorkspacePath(root);
    // Where the editor's builds of this workspace go: its own folder, beside its index.
    const folder = editorDerivedDataPath(root);
    // The xcodebuild processes for that folder. In parts, joined in the harness, whose own command line must not match.
    const named = ['xcodebuild.*Index', workspaceKey(root)];
    const sentinel = [folder, 'put-there-by-the-check'];
    const MAIN = 'VSXcodeCheckMain';
    const KIT = 'VSXcodeCheckKit';
    const PROBE = 'VSXcodeCheckProbe';
    const TESTS = 'VSXcodeCheckTests';
    const SUPPORT = 'VSXcodeCheckTestSupport';
    const PACKAGE = 'VSXcodeCheckPackage/VSXcodeCheckPackage';
    const USES = 'Main/UsesKit.swift';
    const KIT_FILE = 'Kit/Kit.swift';
    const GREETER = 'VSXcodeCheckPackage/Sources/VSXcodeCheckPackage/Greeter.swift';
    const WORDS = 'VSXcodeCheckPackage/Sources/VSXcodeCheckPackage/Words.swift';
    const change = (relative, contents) => ({ kind: 'fire', write: { relative, contents }, glob: '**/*', event: 'change', relative });
    const saved = (count) => change(KIT_FILE, `${sources[KIT_FILE]}// saved ${count}\n`);
    // SourceKit-LSP asks to prepare, as before it type-checks a file; the step ends once the log has the line.
    const ask = (untilLog) => ({ kind: 'prepare', untilLog, timeoutMs: 180000 });
    const STARTED = 'background build started';
    const ENDED = 'background build ended';
    const RECORDED = '\\[xcode-arguments\\]: build graph refreshed';
    // What VSXcode keeps of Xcode's arguments for this workspace, in the editor's build folder.
    const recordPath = recordFile(folder, workspaceKey(root));
    const stamp = editorBuildStampPath(root, FIXTURE_SCHEME, 'simulator');
    // The main target gets one more compilation condition: what VSXcode translates for it changes.
    const withCondition = replaceOnce(project, '"PRODUCT_BUNDLE_IDENTIFIER": "com.example.check.main",',
        '"PRODUCT_BUNDLE_IDENTIFIER": "com.example.check.main",\n        "SWIFT_ACTIVE_COMPILATION_CONDITIONS": "EXTRA $(inherited)",');
    // A function body in the second target that does not compile, with a function added beside it, which the main target uses.
    const kitWithBodyError = `${replaceOnce(sources[KIT_FILE], 'name.uppercased()', 'name.uppercased() + 1')}\npublic extension KitThing {\n    func whisper() -> String {\n        name.lowercased()\n    }\n}\n`;
    const usesWhisper = replaceOnce(sources[USES], '.shout()', '.whisper()');
    const clean = { kind: 'command', id: 'vsxcode.sidebar.cleanDerivedData', inputs: ["Clean the Editor's Build Folder and Index"], answers: [{ answer: 'Delete', when: "the editor's build folder and index" }] };
    try {
        fs.writeFileSync(marker, '');
        const results = runSteps(workspace, [
            /*  0 */ { kind: 'activate', untilLog: STARTED, timeoutMs: 120000 },
            /*  1 */ { kind: 'processes', named },
            /*  2 */ { kind: 'file', remove: marker, untilLog: RECORDED, timeoutMs: 300000 },
            /*  3 */ saved(1),
            /*  4 */ ask(ENDED),
            /*  5 */ saved(2),
            /*  6 */ ask(ENDED),
            /*  7 */ { kind: 'fire', write: { relative: FIXTURE_PROJECT_FILE, contents: withCondition }, glob: '**/*.xcproj', event: 'change', relative: FIXTURE_PROJECT_FILE },
            /*  8 */ ask(RECORDED),
            /*  9 */ change(KIT_FILE, kitWithBodyError),
            /* 10 */ change(USES, usesWhisper),
            /* 11 */ ask(ENDED),
            // A write in .vscode, where VSXcode keeps the Swift extension off the workspace's packages, as VS Code reports it.
            /* 12 */ { kind: 'fire', write: { relative: '.vscode/settings.json', contents: '{}\n' }, glob: '**/*', event: 'create', relative: '.vscode/settings.json' },
            /* 13 */ { kind: 'prepare' },
            /* 14 */ { kind: 'wait', ms: 3000 },
            /* 15 */ { kind: 'deactivate' }
        ], {
            timeoutMs: 900000,
            // A debug session is active throughout: it holds nothing back. The stand-in asks to prepare at its first
            // start, after the first notice (the one the changed arguments bring, after which SourceKit-LSP prepares by
            // itself), and from the third notice on whenever the active document is named.
            languageClient: { debugSession: true, activeDocument: USES, prepareAtStart: 1, prepareOnNoticeNumber: 1, prepareOnNameFromNotice: 3, fullArguments: true }
        });
        noCrash(results, "the editor's builds");
        const config = JSON.parse(fs.readFileSync(workspace.statePath, 'utf8')).buildTaskConfig;
        report(config !== undefined && config.schemeName === FIXTURE_SCHEME && config.destinationType === 'simulator', "the stored selection is the fixture's scheme for a simulator",
            config && `${config.schemeName} for ${config.destinationType}`);
        let logOf = (index) => (results[index] && results[index].log) || [];
        let has = (index, pattern) => logOf(index).some((line) => pattern.test(line));
        let count = (index) => (((results[index] || {}).events || []).find((event) => event.type === 'processes') || {}).count;
        const names = (index) => events(results[index] || {}, 'sent').filter((event) => event.method === 'window/didChangeActiveDocument');
        // Every target of a view, where the other cases look at the one target of their project.
        const targetsOf = (result) => events(result || {}, 'view').map((event) => event.targets);
        const lastTargets = (result) => targetsOf(result).pop();
        const target = (view, name) => (view || []).find((entry) => entry.name === name) || {};
        const shape = (view) => (view || []).map((entry) => `${entry.name}${entry.fromXcode ? ' (Xcode)' : ''}`).join(', ');
        const answers = (result) => events(result || {}, 'prepare answered');

        // The first build: for the stand-in's request, with a debug session active.
        const first = shells(results[0]);
        report(has(0, /background build started: nothing is built yet/) && count(1) > 0,
            'with nothing built, a prepare request starts a build, a debug session being active or not', `${count(1)} xcodebuild process(es) for the workspace's folder`);
        report(first.length === 1 && first[0].includes(`-derivedDataPath ${quoted(folder)}`) && / CODE_SIGNING_ALLOWED=NO VSXCODE_EDITOR_BUILD=YES -IDEBuildingContinueBuildingAfterErrors=YES -enableCodeCoverage NO ENABLE_ADDRESS_SANITIZER=NO ENABLE_THREAD_SANITIZER=NO ENABLE_UNDEFINED_BEHAVIOR_SANITIZER=NO build-for-testing 2>&1$/.test(first[0])
            && !/allowProvisioningUpdates/.test(first[0]),
            "its command line is the editor's: unsigned, for testing, into the workspace's own folder", (first[0] || '').split(folder).join('<folder>').slice(0, 260));
        const selectedXcode = spawnSync('xcode-select', ['-p'], { encoding: 'utf8' }).stdout.trim();
        const ranUnder = (typed(results[0] || {}, 'shell')[0] || {}).developerDir;
        report(selectedXcode !== '' && ranUnder === (process.env.DEVELOPER_DIR || selectedXcode), "it runs under the Xcode the window's language server came from, named in its environment", ranUnder ? path.basename(path.dirname(path.dirname(ranUnder))) : 'no DEVELOPER_DIR');
        report(answers(results[0]).length === 0, 'the request is not answered while that build runs');
        const atStart = lastTargets(results[0]);
        report(atStart !== undefined && atStart.length === 5 && atStart.every((entry) => entry.fromXcode === false),
            'the five targets have the arguments VSXcode translates', shape(atStart));

        // Its end: the request is answered, and its lines are new to the record.
        const recorded = lastTargets(results[2]);
        report(has(2, /background build ended: exit 0/) && answers(results[2]).length === 2 && events(results[2], 'notice').length === 1,
            "when it ends the request is answered, and the changed arguments bring one change notice, after which the stand-in's next request is answered too",
            `${answers(results[2]).length} answer(s), ${events(results[2], 'notice').length} notice(s)`);
        report(logOf(2).filter((line) => /background build started/.test(line)).length === 0 && !has(3, /background build started/),
            'and no build follows: nothing changed that a build would take up');
        report(has(2, /\[xcode-arguments\]: build graph refreshed, 6 target\(s\), 5 with Xcode's arguments, changed/)
            && target(recorded, MAIN).fromXcode === true && target(recorded, KIT).fromXcode === true && target(recorded, PROBE).fromXcode === false,
            "the targets the build compiled now have Xcode's own arguments, the one it didn't keeps the translation", shape(recorded));
        report(target(recorded, TESTS).fromXcode === true && target(recorded, SUPPORT).fromXcode === true,
            'among them the tests and the framework only they use: the build is one for testing', shape(recorded));
        const ofPackage = target(recorded, PACKAGE);
        report(same(ofPackage.sources, [GREETER, WORDS]) && ofPackage.fromXcode === true && same(ofPackage.tags, []) && (target(recorded, MAIN).dependencies || []).includes(PACKAGE)
            && !(target(recorded, KIT).dependencies || []).includes(PACKAGE),
            "the package's target has joined, with its two files named as the workspace names them, and the target that uses the package depends on it",
            `${(ofPackage.sources || []).join(', ')}; ${MAIN} depends on ${(target(recorded, MAIN).dependencies || []).join(', ')}`);
        const caches = new Set((recorded || []).map((entry) => entry.moduleCache));
        report(caches.size === 1 && String([...caches][0]).startsWith(indexPathForWorkspace(root)), "every target, Xcode's arguments or not, uses the workspace's own module cache");
        const kept = readRecord(recordPath);
        const keptFor = Object.keys(kept.folders['Debug-iphonesimulator'] || {}).map((key) => key.split('\t').slice(0, 2).join('/')).sort();
        report(same(keptFor, [`VSXcodeCheck/${KIT}`, `VSXcodeCheck/${MAIN}`, `VSXcodeCheck/${SUPPORT}`, `VSXcodeCheck/${TESTS}`, PACKAGE].sort()),
            "the lines are kept in the editor's build folder, in a file named for this workspace", `${path.relative(indexPathForWorkspace(root), recordPath)}: ${keptFor.join(', ')}`);
        report(fs.existsSync(stamp), 'and the build has left its stamp beside that folder', path.relative(indexPathForWorkspace(root), stamp));

        // The second: a request with the stamp there is answered at once; the owed build's lines say what the record holds.
        // The name and the notice travel on different connections: which of the two the stand-in gets first is open.
        const named1 = names(4);
        const notice = events(results[4], 'notice')[0];
        const after = notice && named1.length > 0 && Math.abs(notice.at - named1[0].at) < 200 ? named1.map((event) => event.at - named1[0].at) : [];
        report(has(4, /background build started: the build output is older than the workspace/) && has(4, /background build ended: exit 0/)
            && answers(results[4]).length === 1 && (answers(results[4])[0].ms || 0) < 1000,
            'after a saved file, a request is answered at once and one build brings the output up to date beside the reply', `${(answers(results[4])[0] || {}).ms} ms`);
        report(events(results[4], 'notice').length === 1 && !has(4, /build graph refreshed/),
            'a build whose lines say what is kept brings one change notice and no refresh',
            logOf(4).filter((line) => /background build|build graph/.test(line)).join(' | ').slice(0, 200));
        report(named1.length === 3 && named1.every((event) => event.document === USES) && after[1] >= 200 && after[1] < 700 && after[2] >= 900 && after[2] < 2000,
            'and with no prepare request following, the active document is named three times: at once, 250 ms and 1 s later',
            `${named1.length} time(s), ${after.map((ms) => `+${ms} ms`).join(', ')}`);

        // The stand-in gets the name before the notice it belongs to (the notice comes over the socket), so the first
        // name prepares nothing; the one 250 ms later finds the notice taken and brings the prepare request.
        const named2 = names(6);
        const gap = named2.length > 1 ? named2[1].at - named2[0].at : -1;
        report(has(6, /background build ended: exit 0/) && events(results[6], 'notice').length === 1 && named2.length === 2 && gap >= 200 && gap < 700
            && answers(results[6]).length === 2,
            'a name that arrives before its notice prepares nothing, the next one brings the prepare request, and it is not named a third time',
            `${named2.length} time(s), +${gap} ms, ${answers(results[6]).length} request(s) answered`);
        report(!has(3, /build graph refreshed/) && events(results[3], 'notice').length === 0, 'the saved file itself brought no refresh and no notice');
        // xcodebuild's listing of the selected scheme's targets: once its stamp is there, and again after the project-file change.
        const ordered = results.flatMap((result) => {
            let next = 0;
            const all = result.events || [];
            return (result.sequence || []).map((entry) => (entry.startsWith('log: ') ? { type: 'log', line: entry.slice(5) } : all[next++]));
        });
        const listed = ordered.map((entry, index) => ({ entry, index })).filter(({ entry }) => entry && entry.type === 'shell' && isListing(entry.commandLine));
        const besideListing = listed.some(({ index }) => {
            const end = ordered.findIndex((entry, at) => at > index && entry && entry.type === 'log' && /\[schemes\] (listing of|the listing of)/.test(entry.line));
            return end < 0 || ordered.slice(index + 1, end).some((entry) => entry && entry.type === 'shell' && !isListing(entry.commandLine));
        });
        report(listed.length === 2 && !results.some((result) => (result.log || []).some((line) => /\[scheme\]: build graph refreshed/.test(line))) && !besideListing,
            "with a file of the selected scheme in front, its targets are listed once its stamp is there and again after a project-file change; no file is held twice, so no refresh follows; no build's process starts while a listing runs",
            `${listed.length} listing(s)${besideListing ? ', a build beside one' : ''}`);

        // The project file changes what VSXcode translates for the main target.
        const translatedAgain = lastTargets(results[7]);
        report(target(translatedAgain, MAIN).fromXcode === false && (target(translatedAgain, MAIN).conditions || []).includes('EXTRA')
            && target(translatedAgain, KIT).fromXcode === true && target(translatedAgain, PACKAGE).fromXcode === true
            && has(7, /build graph refreshed, 6 target\(s\), 4 with Xcode's arguments, changed/),
            'a project-file change that alters a target\'s flags puts its translation back, and leaves the other targets Xcode\'s arguments',
            `${shape(translatedAgain)}; ${(target(translatedAgain, MAIN).conditions || []).join(' ')}`);
        const compiledAgain = lastTargets(results[8]);
        report(has(8, /background build started: the build output is older than the workspace/) && target(compiledAgain, MAIN).fromXcode === true
            && (target(compiledAgain, MAIN).conditions || []).includes('EXTRA'),
            "until the next build has compiled the target: then Xcode's arguments are back, with the change",
            `${shape(compiledAgain)}; ${(target(compiledAgain, MAIN).conditions || []).join(' ')}`);

        // A function body that does not compile in the second target, a function added beside it and used by the main
        // one. The window is closed with the files as they are, so what the server answered can be tried on them.
        const failed = logOf(11).find((line) => /background build ended/.test(line)) || '';
        report(/background build ended: exit 65 after [\d.]+ s: .*Kit\.swift:\d+:\d+: error: cannot convert value of type 'Int' to expected argument type 'String'/.test(failed),
            "a build that fails names the first error of its output in VSXcode's log", failed.split(root).join('<workspace>').slice(0, 220));
        const afterFailure = target(lastTargets(results[11]), MAIN);
        const checked = Array.isArray(afterFailure.arguments)
            ? spawnSync('xcrun', ['swiftc', '-typecheck', ...afterFailure.arguments], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 300000 })
            : { status: null, stderr: 'the stand-in saw no arguments for the main target' };
        report(afterFailure.fromXcode === true && checked.status === 0 && fs.readFileSync(path.join(root, USES), 'utf8') === usesWhisper,
            "after that one failed build the main target's arguments, as the build server answers them, type-check with a use of the new function: the build went on past the error",
            `exit ${checked.status}${checked.status === 0 ? '' : `: ${(checked.stderr || '').split('\n').filter((line) => /error/.test(line)).slice(0, 2).join(' | ').split(root).join('<workspace>').slice(0, 200)}`}`);
        const afterSettings = [13, 14].flatMap((index) => answers(results[index]));
        report(afterSettings.length >= 1 && afterSettings.every((answer) => (answer.ms || 0) < 1000) && ![12, 13, 14].some((index) => has(index, /background build started/)),
            "a write in .vscode makes the output no older: a request after it is answered at once and no build follows",
            `${afterSettings.map((answer) => answer.ms).join(', ') || 'no'} answer(s) in ms; ${[12, 13, 14].flatMap((index) => logOf(index).filter((line) => /background build/.test(line))).join(' | ').slice(0, 200)}`);
        // Back as they were, while no window is open.
        fs.writeFileSync(path.join(root, KIT_FILE), sources[KIT_FILE]);
        fs.rmSync(path.join(root, '.vscode'), { recursive: true, force: true });
        fs.writeFileSync(path.join(root, USES), sources[USES]);

        // ── A second activation: the lines kept by the first serve from the first answer on ──
        // The package's objects, wherever this Xcode puts them: one is rewritten when the package's file is compiled.
        const objects = [];
        const walk = (dir) => {
            for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
                const full = path.join(dir, entry.name);
                if (entry.isDirectory()) { walk(full); } else if (entry.name.endsWith('.o') && full.includes('VSXcodeCheckPackage.build')) { objects.push(full); }
            }
        };
        walk(path.join(folder, 'Build', 'Intermediates.noindex'));
        const inParts = (file) => [folder, path.relative(folder, file)];
        // From here a build waits at its end: it has compiled what changed and printed the lines.
        fs.writeFileSync(afterMarker, '');
        const again = runSteps(workspace, [
            /*  0 */ { kind: 'activate' },
            // A save that changes code: the compiler leaves an object file alone whose contents a save doesn't change.
            /*  1 */ change(GREETER, `${sources[GREETER]}public let vsxcodeCheckSaved = 1\n`),
            /*  2 */ ask(STARTED),
            /*  3 */ { kind: 'file', untilNewer: { files: objects.map(inParts), than: path.join(root, GREETER) }, timeoutMs: 180000 },
            /*  4 */ { kind: 'file', write: sentinel },
            /*  5 */ { kind: 'processes', named },
            /*  6 */ clean,
            /*  7 */ { kind: 'processes', named },
            /*  8 */ { kind: 'file', exists: [[recordPath], [folder]] },
            /*  9 */ { kind: 'deactivate' }
        ], {
            timeoutMs: 420000,
            // No debug session here: Clean DerivedData refuses to run during one.
            languageClient: { activeDocument: USES, watchGone: sentinel }
        });
        noCrash(again, "the editor's builds, the second activation");
        logOf = (index) => (again[index] && again[index].log) || [];
        has = (index, pattern) => logOf(index).some((line) => pattern.test(line));
        count = (index) => (((again[index] || {}).events || []).find((event) => event.type === 'processes') || {}).count;

        const served = targetsOf(again[0])[0];
        report(target(served, MAIN).fromXcode === true && (target(served, MAIN).conditions || []).includes('EXTRA') && target(served, KIT).fromXcode === true
            && same(target(served, PACKAGE).sources, [GREETER, WORDS]) && target(served, PROBE).fromXcode === false
            && has(0, /serves .* from VSXcode's build server: 6 target\(s\), 5 with Xcode's arguments for simulator/),
            "a second activation serves Xcode's arguments and the package's target from its first answer, read from the editor's folder", shape(served));
        report(answers(again[2]).length === 1 && (answers(again[2])[0].ms || 0) < 1000 && has(2, /background build started: the build output is older than the workspace/),
            'with the stamp of the window before, its request is answered at once, and the owed build starts beside the reply', `${(answers(again[2])[0] || {}).ms} ms`);

        const sequence = (again[6] || {}).sequence || [];
        const stopped = sequence.findIndex((entry) => /log: .*background build stopped after [\d.]+ s: the language support stops/.test(entry));
        const gone = sequence.indexOf('gone');
        const linesRead = (line) => Number((/the language support stops; (\d+) driver line\(s\) read/.exec(line || '') || [])[1]);
        const read = linesRead(sequence[stopped]);
        const compiled = ((again[3] || {}).events || []).find((event) => event.type === 'newer') || {};
        report(count(5) > 0 && stopped !== -1 && gone !== -1 && stopped < gone,
            "Clean DerivedData stops the running build before it deletes the editor's folder", `${count(5)} process(es) before; stopped at ${stopped}, deleted at ${gone} of ${sequence.length}`);
        report(compiled.found === true && read >= 1, "that build had compiled the package's changed file and printed its driver line, which the stopped build's log line counts",
            `${read} driver line(s) read`);
        const left = ((again[8] || {}).events || []).find((event) => event.type === 'exists') || { found: [] };
        report(count(7) === 0 && !fs.existsSync(path.join(...sentinel)) && same(left.found, [false, false]) && !fs.existsSync(stamp),
            'when the command returns no xcodebuild runs for the folder, and neither the folder, the kept arguments nor the stamp are there: a stopped build files nothing',
            `${count(7)} process(es); the file ${left.found[0] ? 'exists' : 'is gone'}, the folder ${left.found[1] ? 'exists' : 'is gone'}`);
        const afterClean = lastTargets(again[6]);
        report(same(events(again[6]).filter((event) => ['stop', 'starting', 'started'].includes(event.what)).map((event) => event.what), ['stop', 'starting', 'started'])
            && afterClean !== undefined && afterClean.length === 5 && afterClean.every((entry) => entry.fromXcode === false),
            'one new start follows, back on the translated arguments', `${events(again[6]).map((event) => event.what).join(', ')}; ${shape(afterClean)}`);

        // ── A third: the extension's deactivate stops a running build ──
        const last = runSteps(workspace, [
            /* 0 */ { kind: 'activate', untilLog: STARTED, timeoutMs: 120000 },
            /* 1 */ { kind: 'file', untilNewer: { files: objects.map(inParts), than: path.join(root, GREETER) }, timeoutMs: 240000 },
            /* 2 */ { kind: 'processes', named },
            /* 3 */ { kind: 'deactivate' },
            /* 4 */ { kind: 'processes', named }
        ], { timeoutMs: 420000, languageClient: { activeDocument: USES, prepareAtStart: 1 } });
        noCrash(last, "the editor's builds, the third activation");
        const lastLog = (index) => (last[index] && last[index].log) || [];
        const lastCount = (index) => (((last[index] || {}).events || []).find((event) => event.type === 'processes') || {}).count;
        const lastStopped = lastLog(3).find((line) => /background build stopped after [\d.]+ s: the language support stops/.test(line));
        report(lastLog(0).some((line) => /background build started: nothing is built yet/.test(line)) && lastCount(2) > 0 && lastStopped !== undefined && lastCount(4) === 0,
            "the extension's deactivate stops a running build, and no xcodebuild runs for the folder afterwards", `${lastCount(2)} then ${lastCount(4)} process(es)`);
        report(linesRead(lastStopped) >= 1 && !fs.existsSync(recordPath) && !fs.existsSync(stamp),
            'neither the lines it had printed nor a stamp are kept: nothing is filed once the stop has begun, and a stopped build leaves no stamp', `${linesRead(lastStopped)} driver line(s) read`);

        const ownWrites = [KIT_FILE, USES, GREETER, FIXTURE_PROJECT_FILE, 'VSXcodeCheck.xcodeproj/project.xcworkspace', '.vscode/settings.json'];
        report(written([...results, ...again, ...last], ownWrites).length === 0, "and nothing but the check's own saves and xcodebuild's own folder is written in the workspace",
            written([...results, ...again, ...last], ownWrites).join(', '));
        report(!fs.existsSync(userDerived), "none of it went into the user's own build folders", userDerived);
    } finally {
        fs.rmSync(marker, { force: true });
        fs.rmSync(afterMarker, { force: true });
    }
}

// ── A window's close, in VS Code's order ──

/** VS Code disposes the subscriptions without awaiting `deactivate()`: the stop must still log, kill the server, then close the channel. */
function windowClose() {
    console.log("a window's close, in VS Code's order");
    const { workspace, root, marker } = fixtureWorkspace();
    const USES = 'Main/UsesKit.swift';
    const named = ['xcodebuild.*Index', workspaceKey(root)];
    // The build waits in its script phase while the marker exists, so it demonstrably runs when the window closes.
    fs.writeFileSync(marker, '');
    try {
        const closing = runSteps(workspace, [
            /* 0 */ { kind: 'activate', untilLog: 'background build started', timeoutMs: 180000 },
            /* 1 */ { kind: 'processes', named },
            /* 2 */ { kind: 'deactivate', asHost: true },
            /* 3 */ { kind: 'processes', named }
        ], { timeoutMs: 420000, languageClient: { activeDocument: USES, prepareAtStart: 1, processOutlivesStop: true } });
        noCrash(closing, "a window's close");
        const count = (index) => (((closing[index] || {}).events || []).find((event) => event.type === 'processes') || {}).count;
        // The step's log lines and events in the one order they came in.
        const sequence = (closing[2] || {}).sequence || [];
        const stoppedAt = sequence.findIndex((entry) => /^log: .*background build stopped after [\d.]+ s: the language support stops/.test(entry));
        const killedAt = sequence.indexOf('language: kill');
        const closedAt = sequence.indexOf('channel closed');
        const kill = events(closing[2] || {}, 'kill')[0];
        report(count(1) > 0 && count(3) === 0 && stoppedAt !== -1 && kill !== undefined && kill.signal === 'SIGKILL' && closedAt > stoppedAt && closedAt > killedAt
            && !sequence.includes('deactivate timeout'),
            "a window's close, in VS Code's order: the running build is stopped and gone, the server's process is killed, and only then is the output channel closed",
            `${count(1)} then ${count(3)} process(es); stopped at ${stoppedAt}, killed (${kill ? kill.signal : 'never'}) at ${killedAt}, channel closed at ${closedAt} of ${sequence.length}`);
    } finally {
        fs.rmSync(marker, { force: true });
    }
}

// ── The Testing view ──

const TESTING_VIEW = path.join(__dirname, 'fixtures', 'testing-view');
/** SourceKit-LSP's answer for the background-build fixture with Discovery.swift, recorded by `npm run test:testing-view`. */
const RECORDED_TESTS = JSON.parse(fs.readFileSync(path.join(TESTING_VIEW, 'workspace-tests.json'), 'utf8'));
const TESTS_OUTLINE = [
    'VSXcodeCheckTests | VSXcodeCheckTests',
    'VSXcodeCheckTests/SandboxBase | SandboxBase',
    'VSXcodeCheckTests/BaseWithTest | BaseWithTest',
    'VSXcodeCheckTests/BaseWithTest/testInheritedFromBase | testInheritedFromBase()',
    'VSXcodeCheckTests/DerivedCase | DerivedCase',
    'VSXcodeCheckTests/DerivedCase/testOwn | testOwn()',
    'VSXcodeCheckTests/DerivedCase/testInExtension | testInExtension()',
    'VSXcodeCheckTests/OnSandbox | OnSandbox',
    'VSXcodeCheckTests/OnSandbox/testOnSandbox | testOnSandbox()',
    // Swift Testing's, listed with Xcode 27.2 and later, whose result stream a run reads.
    'VSXcodeCheckTests/DiscoverySuite | DiscoverySuite',
    'VSXcodeCheckTests/DiscoverySuite/plain() | plain()',
    'VSXcodeCheckTests/DiscoverySuite/parameterized(value:) | Named display',
    'VSXcodeCheckTests/freeFunction() | freeFunction()',
    'VSXcodeCheckTests/KitTests | KitTests',
    'VSXcodeCheckTests/KitTests/testShout | testShout()'
];

function testingView() {
    console.log('the Testing view');
    const trees = (...results) => results.flatMap((result) => (result.events || []).filter((event) => event.type === 'tests').map((event) => event.tree));
    const lastTree = (...results) => trees(...results).pop() || [];
    const asked = (...results) => results.flatMap((result) => events(result, 'tests asked'));
    const lines = (pattern, ...results) => results.flatMap((result) => (result.log || []).filter((line) => pattern.test(line)));
    const STARTED = { kind: 'activate', untilLog: "serves .* from VSXcode's build server", timeoutMs: 120000 };
    // A workspace opened before, as most are: its selection is stored when the window opens. Without one a discovery
    // does nothing, as before.
    const withTests = () => {
        const made = fixtureWorkspace();
        made.workspace.write('Tests/Discovery.swift', fs.readFileSync(path.join(TESTING_VIEW, 'Discovery.swift'), 'utf8'));
        const [setup] = runSteps(made.workspace, [STARTED], { languageClient: {} });
        noCrash([setup], 'the Testing view\'s workspace, opened once');
        return made.workspace;
    };
    const LISTED = '\\[tests\\] the Testing view lists';
    const tests = (more = {}) => ({ languageClient: { workspaceTests: RECORDED_TESTS, testsListedAfterMs: 1500, ...more } });

    // Never shown: nothing is asked, also once the server has listed its tests and sent its first refresh.
    let workspace = withTests();
    const [unopened, unopenedLater] = runSteps(workspace, [STARTED, { kind: 'wait', ms: 3000 }], tests());
    noCrash([unopened, unopenedLater], 'the Testing view never shown');
    report(asked(unopened, unopenedLater).length === 0 && events(unopened, 'tests refresh sent').length + events(unopenedLater, 'tests refresh sent').length === 1
        && trees(unopened, unopenedLater).length === 0 && lines(/\[tests\]/, unopened, unopenedLater).length === 0,
    "a window whose Testing view is never shown asks SourceKit-LSP for no tests, also after the server's first refresh",
    `${asked(unopened, unopenedLater).length} asked, ${trees(unopened, unopenedLater).length} tree(s)`);

    // Shown as the window opens: VS Code resolves the root before the setup has settled the mode.
    workspace = withTests();
    const [shown, changed] = runSteps(workspace, [
        { ...STARTED, resolveTestsAfterMs: 0, untilLog: LISTED },
        { kind: 'tests', answer: RECORDED_TESTS.filter((item) => !item.id.endsWith('.KitTests')), refresh: true, untilLog: LISTED }
    ], tests());
    noCrash([shown, changed], 'the Testing view shown as the window opens');
    const firstAsk = asked(shown)[0];
    const firstRefresh = events(shown, 'tests refresh sent')[0];
    report(same(lastTree(shown), TESTS_OUTLINE) && trees(shown).every((tree) => tree.length > 1)
        && lines(/from SourceKit-LSP/, shown).length >= 1 && lines(/from a scan/, shown).length === 0,
    "resolved at the window's first moment, before the mode is settled, the view lists the tests from SourceKit-LSP, never the scan's or an empty tree",
    lastTree(shown).join(' ; '));
    report(Boolean(firstAsk && firstRefresh && firstAsk.at >= firstRefresh.at && (shown.events || []).some((event) => event.type === 'tests resolved')),
        'it asks once the server has listed the tests (its first refresh), and the resolve settles',
        firstAsk && firstRefresh ? `asked ${firstAsk.at - firstRefresh.at} ms after the refresh` : 'no ask or no refresh');
    report(asked(changed).length === 1 && same(lastTree(changed), TESTS_OUTLINE.filter((line) => !line.includes('KitTests'))),
        'a refresh with a changed answer changes the tree, with exactly one more request', `${asked(changed).length} asked; ${lastTree(changed).length} item(s)`);

    // A run holds discovery: the refresh sent during it is answered after the run's end.
    workspace = withTests();
    const runLines = [
        "Test Suite 'Selected tests' started at 2026-11-26 12:00:00.000.",
        "Test Case '-[VSXcodeCheckTests.KitTests testShout]' started.",
        "Test Case '-[VSXcodeCheckTests.KitTests testShout]' passed (0.001 seconds).",
        "Test Suite 'Selected tests' passed at 2026-11-26 12:00:02.000."
    ];
    const [beforeRun, ran] = runSteps(workspace, [
        { ...STARTED, resolveTestsAfterMs: 0, untilLog: LISTED },
        { kind: 'tests', run: ['VSXcodeCheckTests/KitTests'], refreshAfterMs: 500, untilLog: LISTED }
    ], tests({ testRunOutput: { lines: runLines, ms: 2000 } }));
    noCrash([beforeRun, ran], 'a test run with a refresh during it');
    const states = (ran.events || []).filter((event) => event.type === 'test-run');
    const end = states.find((event) => event.what === 'end');
    const passed = states.find((event) => event.what === 'passed' && event.id === 'VSXcodeCheckTests/KitTests/testShout');
    const refreshedAt = (ran.events || []).find((event) => event.type === 'tests refresh');
    const runAsks = asked(ran);
    const testRuns = shells(ran).filter((line) => / test /.test(line));
    report(Boolean(passed && end) && testRuns.length === 1 && / -only-testing:'VSXcodeCheckTests\/KitTests'/.test(testRuns[0]),
        'the run passes its method on its item under the target level', `${states.map((event) => `${event.what}${event.id ? ` ${event.id}` : ''}`).join(', ')}`);
    report(Boolean(end && refreshedAt && refreshedAt.at < end.at) && runAsks.length === 1 && runAsks[0].at > end.at,
        'the refresh sent during the run is asked about only after its end', end && runAsks[0] ? `asked ${runAsks[0].at - end.at} ms after the end` : `${runAsks.length} asked`);

    // A restart while a request waits for its answer: the new server's tree, never the scan's.
    workspace = withTests();
    const [slow, restarted] = runSteps(workspace, [
        { ...STARTED, resolveTestsAfterMs: 0 },
        { kind: 'command', id: 'vsxcode.restartLanguageServer', untilLog: LISTED, timeoutMs: 120000 }
    ], tests({ testsListedAfterMs: 300, testsAnswerDelayMs: 4000 }));
    noCrash([slow, restarted], 'a restart while the tests are asked for');
    report(same(lastTree(slow, restarted), TESTS_OUTLINE) && lines(/from a scan/, slow, restarted).length === 0 && asked(slow, restarted).length >= 2
        && events(restarted, 'starting').length === 1,
    'a restart cuts the request; the new server is asked, and the tree is its own, never the scan\'s',
    `${asked(slow, restarted).length} asked; ${lastTree(slow, restarted).length} item(s)`);

    // A run of the whole target with Results.swift in it: the answered command prints a recorded run's console lines over
    // 3 s and writes that run's result stream in six steps over the same time, as xcodebuild writes it.
    workspace = withTests();
    workspace.write('Tests/Results.swift', fs.readFileSync(path.join(TESTING_VIEW, 'Results.swift'), 'utf8'));
    const rootUrl = require('url').pathToFileURL(workspace.root).href;
    const recordedLines = fs.readFileSync(path.join(TESTING_VIEW, 'results.console.txt'), 'utf8').split('\n').filter(Boolean)
        .map((line) => line.split('/WORKSPACE').join(workspace.root));
    const recordedStream = fs.readFileSync(path.join(TESTING_VIEW, 'results.stream'), 'utf8').split('file:///WORKSPACE').join(rootUrl);
    const schemeFolder = derivedDataPathForScheme(workspace.root, FIXTURE_SCHEME);
    const schemeFolderBefore = fs.existsSync(schemeFolder);
    const [, whole] = runSteps(workspace, [
        { ...STARTED, resolveTestsAfterMs: 0, untilLog: LISTED },
        { kind: 'tests', run: ['VSXcodeCheckTests'], untilLog: '\\[tests\\] the run ended' }
    ], tests({
        workspaceTests: JSON.parse(fs.readFileSync(path.join(TESTING_VIEW, 'workspace-tests-results.json'), 'utf8')),
        // The console's lines in the first 1.2 s, the stream's steps over 3 s: XCTest's lines come first, as with xcodebuild.
        testRunOutput: { lines: recordedLines, ms: 3000, linesMs: 1200, stream: recordedStream, streamSteps: 6 }
    }));
    noCrash([whole], 'a run of the target read from its result stream');
    const T = 'VSXcodeCheckTests';
    const runEvents = (whole.events || []).filter((event) => event.type === 'test-run');
    const finalState = (id) => runEvents.filter((event) => event.id === id && event.what !== 'enqueued' && event.what !== 'started').map((event) => event.what).pop();
    const failures = (id) => runEvents.filter((event) => event.id === id && event.what === 'failed');
    const messagesOf = (id) => failures(id).flatMap((event) => event.messages || []);
    const resultsText = fs.readFileSync(path.join(TESTING_VIEW, 'Results.swift'), 'utf8');
    const lineOf = (needle) => resultsText.split('\n').findIndex((line) => line.includes(needle));
    const wanted = {
        [`${T}/FailingSuite/failing()`]: 'failed', [`${T}/FailingSuite/passing()`]: 'passed', [`${T}/FailingSuite/cases(value:)`]: 'failed',
        [`${T}/FailingSuite/disabledOne()`]: 'skipped', [`${T}/FailingSuite/knownIssue()`]: 'passed', [`${T}/FailingSuite/Nested/deep()`]: 'passed',
        [`${T}/FailingSuite/Nested/innerFails()`]: 'failed', [`${T}/freeFails()`]: 'failed', [`${T}/DiscoverySuite/parameterized(value:)`]: 'passed',
        [`${T}/FailingCase/testSkipped`]: 'skipped', [`${T}/FailingCase/testFails`]: 'failed'
    };
    const wrong = Object.entries(wanted).filter(([id, state]) => finalState(id) !== state).map(([id, state]) => `${id}: ${finalState(id) || 'none'}, not ${state}`);
    const added = (whole.events || []).filter((event) => event.type === 'test item added');
    report(wrong.length === 0 && !added.some((event) => event.id.includes('FailingSuite')),
        "Swift Testing's results land on their listed items: a known issue passes, a disabled test is skipped, a failure in a nested suite fails",
        wrong.join(' | '));
    const failingMessage = messagesOf(`${T}/FailingSuite/failing()`).find((message) => message.file !== undefined);
    report(Boolean(failingMessage && path.basename(failingMessage.file) === 'Results.swift' && failingMessage.line === lineOf('func failing()'))
        && messagesOf(`${T}/FailingSuite/cases(value:)`).some((message) => message.line === lineOf('func cases(value: Int)')),
    "a failure's message is placed at its line, and a parameterized test fails for its one failing argument",
    failingMessage ? `${path.basename(failingMessage.file || '')}:${failingMessage.line}` : 'no message with a place');
    report(added.length === 1 && added[0].id === `${T}/DerivedCase/testInheritedFromBase` && added[0].parent === `${T}/DerivedCase` && finalState(added[0].id) === 'passed',
        'the one test the tree lacked, a method DerivedCase inherits, is created under its class and passes', added.map((event) => `${event.id} under ${event.parent}`).join(', '));
    report(failures(`${T}/FailingCase/testFails`).length === 1 && messagesOf(`${T}/FailingCase/testFails`).length === 1
        && path.basename(messagesOf(`${T}/FailingCase/testFails`)[0].file || '') === 'Results.swift',
    "XCTest's failure is settled once, by the console, with its one message; the stream's issue for it is dropped",
    `${failures(`${T}/FailingCase/testFails`).length} failure(s), ${messagesOf(`${T}/FailingCase/testFails`).length} message(s)`);
    const steps = (whole.events || []).filter((event) => event.type === 'stream step');
    const lastStep = steps[steps.length - 1];
    const exited = (whole.events || []).find((event) => event.type === 'answered exit');
    const firstFromStream = runEvents.find((event) => event.id === `${T}/FailingSuite/passing()` && event.what === 'passed');
    report(Boolean(firstFromStream && lastStep && exited && firstFromStream.at < lastStep.at && firstFromStream.at < exited.at),
        'a result the stream settles lands while the run goes, before its last step and before the process exits',
        firstFromStream && lastStep && exited ? `${lastStep.at - firstFromStream.at} ms before the last step, ${exited.at - firstFromStream.at} ms before the exit` : `${steps.length} step(s)`);
    report((whole.log || []).some((line) => /\[tests\] the run ended: \d+ passed, \d+ failed, \d+ skipped/.test(line)),
        'the log says how the run ended', ((whole.log || []).find((line) => /the run ended/.test(line)) || 'no line').replace(/^.*\[tests\] /, ''));
    report(schemeFolderBefore || !fs.existsSync(schemeFolder),
        "the run makes no folder of the fixture's scheme under ~/Library/Developer/VSCode/DerivedData",
        schemeFolderBefore ? 'the folder was there before the run: not judged' : '');

    // A start that fails: the scan answers, which finds nothing here (it looks in a folder named after the target).
    workspace = withTests();
    const [failed] = runSteps(workspace, [{ kind: 'activate', resolveTestsAfterMs: 0, untilLog: LISTED, timeoutMs: 120000 }], tests({ failStart: 1 }));
    noCrash([failed], 'the Testing view after a failed start');
    report(same(lastTree(failed), ['VSXcodeCheckTests | VSXcodeCheckTests']) && lines(/from a scan of the targets' folders/, failed).length === 1 && asked(failed).length === 0,
        "a start that fails gives the scan's tree", `${lastTree(failed).join(' ; ')} | ${lines(/\[tests\]/, failed).join(' | ')}`);

    // The window's first discovery asked while a restart stops the running support, and a second restart begun before
    // that stop ends: the first restart is superseded before it starts anything, and the discovery is asked again of
    // the second start, which answers from SourceKit-LSP.
    workspace = withTests();
    const superseded = runSteps(workspace, [
        STARTED,
        { kind: 'command', id: 'vsxcode.restartLanguageServer', noWait: true, untilLanguage: 'stop held', timeoutMs: 30000 },
        { kind: 'tests', resolve: true, noWait: true },
        { kind: 'command', id: 'vsxcode.restartLanguageServer', noWait: true },
        { kind: 'client', release: 'stop' },
        { kind: 'wait', ms: 500, untilLog: LISTED, timeoutMs: 120000 }
    ], tests({ holdStop: true }));
    noCrash(superseded, 'the Testing view across a superseded restart');
    report(lines(/from SourceKit-LSP/, ...superseded).length >= 1 && lines(/from a scan of the targets' folders/, ...superseded).length === 0,
        "a discovery asked while a restart was superseded is asked again of the newer start, and answers from SourceKit-LSP", lines(/\[tests\]/, ...superseded).join(' | ').slice(0, 300));
}

// ── Only the latest start decides, and none begins after the end ──

/**
 * A restart or a Generate command that comes while a stop is held, and the window's end meanwhile: the stand-in holds
 * every stop until a step releases it. No start may begin once a newer start, a leave or the window's end came, and
 * the window's end waits for a stop of a mode that was left.
 */
function startsAndEnds() {
    console.log('only the latest start decides, and none begins after the end');
    const STARTED = { kind: 'activate', untilLog: "serves .* from VSXcode's build server", timeoutMs: 120000 };
    const options = { languageClient: { holdStop: true } };
    const order = (results) => results.flatMap((result) => (result && result.sequence) || []);
    const starts = (results) => results.flatMap((result) => events(result, 'starting')).length;

    let workspace = makeWorkspace();
    let results = runSteps(workspace, [
        STARTED,
        { kind: 'command', id: 'vsxcode.restartLanguageServer', noWait: true, untilLanguage: 'stop held', timeoutMs: 30000 },
        { kind: 'deactivate', noWait: true },
        { kind: 'client', release: 'stop' },
        { kind: 'wait', ms: 2000 }
    ], options);
    noCrash(results, 'a restart, then the window closes');
    report(starts(results) === 1, "a restart whose stop is under way when the window closes starts nothing", order(results).filter((entry) => /language: (starting|stop)|deactivated|client/.test(entry)).join(' > '));

    workspace = makeWorkspace();
    results = runSteps(workspace, [
        STARTED,
        { kind: 'command', id: 'vsxcode.restartLanguageServer', noWait: true, untilLanguage: 'stop held', timeoutMs: 30000 },
        { kind: 'command', id: 'vsxcode.createFromXcodeproj', noWait: true },
        { kind: 'wait', ms: 500 },
        { kind: 'client', release: 'stop' },
        { kind: 'wait', ms: 2500 }
    ], options);
    noCrash(results, 'a restart, then a Generate command');
    report(starts(results) === 1, 'a restart whose stop is under way when a Generate command ends the mode starts nothing', order(results).filter((entry) => /language: (starting|stop)|command done|client/.test(entry)).join(' > '));

    workspace = makeWorkspace();
    results = runSteps(workspace, [
        STARTED,
        { kind: 'command', id: 'vsxcode.createFromXcodeproj', noWait: true, untilLanguage: 'stop held', timeoutMs: 30000 },
        { kind: 'deactivate', noWait: true },
        { kind: 'wait', ms: 500 },
        { kind: 'client', release: 'stop' },
        { kind: 'wait', ms: 1500 }
    ], options);
    noCrash(results, 'a Generate command, then the window closes');
    const ended = order(results);
    const at = (entry) => ended.indexOf(entry);
    report(at('deactivated') > at('client') && at('deactivated') > at('language: stopped') && at('language: stopped') >= 0,
        "the window's end waits for the stop of a mode a Generate command left", ended.filter((entry) => /language: stop|deactivated|client/.test(entry)).join(' > '));
}

// ── A scheme that cannot be built for testing ──

function schemeNotBuiltForTesting() {
    console.log('a scheme that cannot be built for testing');
    const { workspace, root, sources } = fixtureWorkspace();
    // The fixture's scheme with its entry not built for testing and no tests: xcodebuild refuses it for that action.
    const scheme = sources[FIXTURE_SCHEME_FILE];
    const withoutTests = replaceOnce(scheme.replace(/ *<Testables>[\s\S]*<\/Testables>\n/, ''), 'buildForTesting = "YES"', 'buildForTesting = "NO"');
    workspace.write(FIXTURE_SCHEME_FILE, withoutTests);
    const [open] = runSteps(workspace, [{ kind: 'activate', untilLog: '\\[xcode-arguments\\]: build graph refreshed', timeoutMs: 300000 }],
        { timeoutMs: 420000, languageClient: { prepareAtStart: 1 } });
    noCrash([open], 'a scheme not built for testing');
    const commands = shells(open);
    const log = open.log || [];
    report(/<Testables>/.test(scheme) && !/<Testables>/.test(withoutTests), "the fixture's scheme names its tests, and the variant none");
    report(commands.length === 2 && / build-for-testing 2>&1$/.test(commands[0]) && / build 2>&1$/.test(commands[1]) && commands[0].replace(' -enableCodeCoverage NO', '').replace(' build-for-testing 2>&1', '') === commands[1].replace(' build 2>&1', ''),
        "refused for testing, the same command runs with the Build button's action", commands.map((line) => line.split(' ').slice(-2).join(' ')).join(' | '));
    report(log.some((line) => /cannot be built for testing/.test(line)) && log.some((line) => /background build ended: exit 0/.test(line)) && events(open, 'prepare answered').length >= 1,
        'the log says so, that build succeeds, and the request is answered', log.filter((line) => /background build|cannot be built/.test(line)).map((line) => line.replace(/^.*\[language\] /, '')).join(' | ').slice(0, 240));
    const view = events(open, 'view').map((event) => event.targets).pop() || [];
    const fromXcode = view.filter((entry) => entry.fromXcode).map((entry) => entry.name).sort();
    report(fromXcode.includes('VSXcodeCheckMain') && fromXcode.includes('VSXcodeCheckKit') && !fromXcode.includes('VSXcodeCheckTests'),
        "its modules come from that build: the targets it compiled have Xcode's arguments, the tests none", fromXcode.join(', '));
    report(fs.existsSync(editorBuildStampPath(root, FIXTURE_SCHEME, 'simulator')), 'and it leaves the stamp');

    // A second window, its builds answered: refused for testing, then the packages unresolved twice. Each try is read
    // on its own, so the end says the last try's error lines alone. Without the stamp the request brings a build.
    fs.rmSync(editorBuildStampPath(root, FIXTURE_SCHEME, 'simulator'), { force: true });
    const answers = [
        { lines: [`xcodebuild: error: Failed to build project VSXcodeCheck with scheme ${FIXTURE_SCHEME}.: Scheme "${FIXTURE_SCHEME}" is not configured for testing.`], exitCode: 70 },
        { lines: ['xcodebuild: error: Could not resolve package dependencies:', '  the second try: error: offline'], exitCode: 74 },
        { lines: ['xcodebuild: error: Could not resolve package dependencies:', '  the third try: error: offline'], exitCode: 74 }
    ];
    const [retried] = runSteps(workspace, [{ kind: 'activate', untilLog: 'background build ended', timeoutMs: 300000 }],
        { timeoutMs: 420000, languageClient: { prepareAtStart: 1, editorBuildOutput: answers } });
    noCrash([retried], 'a build tried three times');
    const tries = shells(retried).filter((line) => /\bVSXCODE_EDITOR_BUILD=YES\b/.test(line));
    const said = retried.log || [];
    report(tries.length === 3 && / build-for-testing 2>&1$/.test(tries[0]) && / build 2>&1$/.test(tries[1]) && !/-skipPackageUpdates/.test(tries[1])
        && / -skipPackageUpdates build 2>&1$/.test(tries[2]),
        'refused for testing, then the packages unresolved: build-for-testing, build, then build once more without updating them', tries.map((line) => line.split(' ').slice(-3).join(' ')).join(' | '));
    report(said.filter((line) => /cannot be built for testing/.test(line)).length === 1 && said.filter((line) => /packages could not be fetched/.test(line)).length === 1,
        'each second try is said once');
    const ended = said.filter((line) => /background build ended/.test(line));
    report(ended.length === 1 && /background build ended: exit 74 after [\d.]+ s: xcodebuild: error: Could not resolve package dependencies: \| the third try: error: offline$/.test(ended[0]),
        "the end says exit 74 and the last try's error lines alone", (ended[0] || '').replace(/^.*\[language\] /, ''));
}

// ── The sources Xcode generates ──

function generatedSources() {
    console.log('the sources Xcode generates for a target');
    const { workspace, root } = fixtureWorkspace();
    const MAIN = 'VSXcodeCheckMain';
    const folder = editorDerivedDataPath(root);
    // The main target gets a color in an asset catalog, and a file that names the color by the symbol Xcode generates
    // for it. The symbols are a Swift file of the build's own, which the project file doesn't name.
    const colorset = (red) => `{\n  "colors" : [\n    {\n      "color" : {\n        "color-space" : "srgb",\n        "components" : {\n          "alpha" : "1.000",\n          "blue" : "0.300",\n          "green" : "0.200",\n          "red" : "${red}"\n        }\n      },\n      "idiom" : "universal"\n    }\n  ],\n  "info" : {\n    "author" : "xcode",\n    "version" : 1\n  }\n}\n`;
    const THEME = 'Main/Theme.swift';
    const theme = 'import SwiftUI\n\nstruct Theme {\n    let tint: ColorResource = .checkTint\n}\n';
    const ADDED = 'Main/Assets.xcassets/NewTint.colorset/Contents.json';
    workspace.write('Main/Assets.xcassets/Contents.json', '{\n  "info" : {\n    "author" : "xcode",\n    "version" : 1\n  }\n}\n');
    workspace.write('Main/Assets.xcassets/CheckTint.colorset/Contents.json', colorset('0.100'));
    workspace.write(THEME, theme);
    const RECORDED = '\\[xcode-arguments\\]: build graph refreshed';
    const LOOKED = 'open files asked to look at the build output again';
    const results = runSteps(workspace, [
        /* 0 */ { kind: 'activate', untilLog: RECORDED, timeoutMs: 300000 },
        // A color added to the catalog, as the editor's watcher reports it. Nothing else is done: no file is saved,
        // and the check asks for nothing.
        /* 1 */ { kind: 'fire', write: { relative: ADDED, contents: colorset('0.900') }, glob: '**/*', event: 'create', relative: ADDED, untilLog: LOOKED, timeoutMs: 180000 },
        /* 2 */ { kind: 'deactivate' }
    ], {
        timeoutMs: 600000,
        // The stand-in asks to prepare at its start, and from its second notice on whenever the active document is
        // named, as SourceKit-LSP does: the first notice is the one the recorded arguments bring.
        languageClient: { activeDocument: THEME, prepareAtStart: 1, prepareOnNameFromNotice: 2, fullArguments: true }
    });
    noCrash(results, 'the sources Xcode generates');
    const mainOf = (result) => events(result || {}, 'view').map((event) => event.targets.find((entry) => entry.name === MAIN)).filter(Boolean);
    const typecheck = (list) => (Array.isArray(list)
        ? spawnSync('xcrun', ['swiftc', '-typecheck', ...list], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 300000 })
        : { status: null, stderr: 'the stand-in saw no arguments for the main target' });
    const firstError = (checked) => (checked.status === 0 ? '' : `: ${(checked.stderr || '').split('\n').filter((line) => /error/.test(line)).slice(0, 2).join(' | ').split(root).join('<workspace>').slice(0, 200)}`);

    // After the first build: Xcode's arguments, and with them the file Xcode generated.
    const atStart = mainOf(results[0])[0] || {};
    const recorded = mainOf(results[0]).pop() || {};
    const generated = (recorded.arguments || []).filter((argument) => path.basename(argument) === 'GeneratedAssetSymbols.swift');
    let intermediates;
    try { intermediates = fs.realpathSync.native(path.join(folder, 'Build', 'Intermediates.noindex')); } catch { intermediates = undefined; }
    report(atStart.fromXcode === false && !(atStart.sources || []).some((source) => source.startsWith('generated:')),
        'with nothing built the main target has the translated arguments and its own files', (atStart.sources || []).join(', '));
    report(recorded.fromXcode === true && (recorded.sources || []).filter((source) => source === 'generated:GeneratedAssetSymbols.swift').length === 1
        && generated.length === 1 && intermediates !== undefined && generated[0].startsWith(intermediates + path.sep) && recorded.arguments[recorded.arguments.length - 1] === generated[0],
        "once a build has compiled it, the target's sources and arguments end with the symbols Xcode generated for its asset catalog, in the editor's build folder",
        `${(recorded.sources || []).join(', ')}; ${generated.map((file) => path.relative(folder, file)).join(', ')}`);
    const first = typecheck(recorded.arguments);
    report(first.status === 0, 'and the file that names the color by its symbol type-checks with the arguments the build server answers', `exit ${first.status}${firstError(first)}`);

    // The color added: the watcher's report alone brings the build.
    const log = results[1] ? results[1].log || [] : [];
    const sequence = (results[1] || {}).sequence || [];
    const at = (pattern) => sequence.findIndex((entry) => pattern.test(entry));
    const told = at(/^log: .*a catalog changed that Xcode generates sources from: SourceKit-LSP is asked to prepare again/);
    const asked = at(/^language: prepare asked/);
    const started = at(/^log: .*background build started: the build output is older than the workspace/);
    const ended = at(/^log: .*background build ended: exit 0/);
    const looked = at(/^log: .*open files asked to look at the build output again/);
    report(told !== -1 && told < asked && asked < started && started < ended && ended < looked,
        "a color added to the catalog makes VSXcode ask SourceKit-LSP to prepare again, whose request brings the editor's build, after which open files look again",
        `told at ${told}, asked at ${asked}, started at ${started}, ended at ${ended}, looked at ${looked} of ${sequence.length}`);
    report(log.filter((line) => /background build started/.test(line)).length === 1 && log.filter((line) => /a catalog changed/.test(line)).length === 1
        && !log.some((line) => /\[xcode-arguments\]/.test(line)),
        'it is one build, and the arguments it printed are the ones kept: nothing is served anew', log.filter((line) => /background build|catalog|xcode-arguments/.test(line)).map((line) => line.replace(/^.*\[language\] /, '')).join(' | ').slice(0, 260));
    // The window is closed; the file now names the new color too, and the same arguments are tried on it.
    fs.writeFileSync(path.join(root, THEME), `${theme}\nstruct NewTheme {\n    let tint: ColorResource = .newTint\n}\n`);
    const second = typecheck(recorded.arguments);
    let names = false;
    try { names = /newTint/.test(fs.readFileSync(generated[0], 'utf8')); } catch { names = false; }
    report(second.status === 0 && names, 'that build wrote the symbols anew under the same name: the same arguments type-check a use of the new color', `exit ${second.status}${firstError(second)}`);
    const ownWrites = [ADDED, 'VSXcodeCheck.xcodeproj/project.xcworkspace'];
    report(written(results, ownWrites).length === 0, "and nothing but the check's own color and xcodebuild's own folder is written in the workspace", written(results, ownWrites).join(', '));
}

// ── A module Xcode's build did not deliver ──

function modulesXcodeDidNotDeliver() {
    console.log("a module Xcode's build did not deliver");
    const MAIN = 'VSXcodeCheckMain';
    const KIT = 'VSXcodeCheckKit';
    const TESTS = 'VSXcodeCheckTests';
    const SUPPORT = 'VSXcodeCheckTestSupport';
    const USES = 'Main/UsesKit.swift';
    const KIT_FILE = 'Kit/Kit.swift';
    const WORDS = 'TestSupport/Words.swift';
    const STARTED = 'background build started';
    const ENDED = 'background build ended';
    const LOOKED = 'open files asked to look at the build output again';
    const making = (name) => `\\[stand-in\\] making a module for ${name} `;
    const madeLine = (name) => `\\[stand-in\\] made a module for ${name} in`;
    const change = (relative, contents) => ({ kind: 'fire', write: { relative, contents }, glob: '**/*', event: 'change', relative });
    const ask = (untilLog) => ({ kind: 'prepare', untilLog, timeoutMs: 240000 });
    const targetsOf = (results) => results.flatMap((result) => events(result || {}, 'view')).map((event) => event.targets).pop() || [];
    const argumentsOf = (results, name) => (targetsOf(results).find((entry) => entry.name === name) || {}).arguments;
    const logOf = (results) => results.flatMap((result) => (result && result.log) || []);
    const sequenceOf = (results) => results.flatMap((result) => (result && result.sequence) || []);
    const at = (sequence, pattern, from = 0) => sequence.findIndex((entry, index) => index >= from && pattern.test(entry));
    const count = (lines, pattern) => lines.filter((line) => pattern.test(line)).length;
    const typecheck = (root, list) => (Array.isArray(list)
        ? spawnSync('xcrun', ['swiftc', '-typecheck', ...list], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 300000 })
        : { status: null, stderr: 'error: the stand-in saw no arguments for the target' });
    const errorsOf = (root, checked) => [...new Set((checked.stderr || '').split('\n').filter((line) => /error: /.test(line)).map((line) => line.replace(/^.*error: /, '').split(root).join('<workspace>')))];
    const said = (root, checked) => `exit ${checked.status}${checked.status === 0 ? '' : `: ${errorsOf(root, checked).slice(0, 2).join(' | ').slice(0, 200)}`}`;
    const modulesIn = (root) => {
        const folder = path.join(editorDerivedDataPath(root), 'VSXcode', 'Modules', 'Debug-iphonesimulator');
        return fs.existsSync(folder) ? fs.readdirSync(folder).filter((entry) => entry.endsWith('.swiftmodule')).map((entry) => entry.replace('.swiftmodule', '')).sort() : [];
    };
    const broken = (name) => `\n    func ${name}() -> NoSuchTypeInTheCheck {\n        fatalError()\n    }\n`;

    // ── Nothing built, and a declaration that does not compile from the start ──
    {
        const { workspace, root, sources } = fixtureWorkspace();
        const withWhisper = `${sources[KIT_FILE]}\npublic extension KitThing {\n    func whisper() -> String {\n        name.lowercased()\n    }\n`;
        workspace.write(KIT_FILE, `${withWhisper}${broken('broken')}}\n`);
        workspace.write(USES, replaceOnce(sources[USES], '.shout()', '.whisper()'));
        const first = runSteps(workspace, [
            /* 0 */ { kind: 'activate', untilLog: madeLine(MAIN), timeoutMs: 300000 },
            // One more build, for a file of the test support: the two modules are still needed, and still good.
            /* 1 */ change(WORDS, `${sources[WORDS]}// saved\n`),
            /* 2 */ ask(LOOKED),
            // A function added beside the error, in the target no build has delivered a module of.
            /* 3 */ change(KIT_FILE, `${withWhisper}\n    func murmur() -> String {\n        name\n    }\n${broken('broken')}}\n`),
            /* 4 */ ask(madeLine(MAIN)),
            /* 5 */ { kind: 'deactivate' }
        ], { timeoutMs: 600000, languageClient: { activeDocument: USES, prepareAtStart: 1, prepareOnNameFromNotice: 2, fullArguments: true } });
        noCrash(first, "a module Xcode's build did not deliver, nothing built");
        const sequence = sequenceOf([first[0]]);
        const ended = at(sequence, /^log: .*background build ended: exit 65/);
        const served = at(sequence, /^log: .*\[xcode-arguments\]: build graph refreshed/, ended);
        const kitMaking = at(sequence, new RegExp(`^log: .*${making(KIT)}with Xcode's arguments`));
        const kitMade = at(sequence, new RegExp(`^log: .*${madeLine(KIT)}`));
        const mainMaking = at(sequence, new RegExp(`^log: .*${making(MAIN)}with Xcode's arguments`));
        const mainMade = at(sequence, new RegExp(`^log: .*${madeLine(MAIN)}`));
        const answered = at(sequence, /^language: prepare answered/);
        report(ended !== -1 && ended < served && served < kitMaking && kitMaking < kitMade && kitMade < mainMaking && mainMaking < mainMade && mainMade < answered,
            "with nothing built and a declaration that does not compile, the modules of the broken target and of the one that imports it are made after the build has ended and its lines are served, with Xcode's arguments, the imported one first, and the request is answered then",
            `ended ${ended}, served ${served}, ${KIT} ${kitMaking} to ${kitMade}, ${MAIN} ${mainMaking} to ${mainMade}, answered ${answered} of ${sequence.length}`);
        const log = logOf([first[0]]);
        report(count(log, /\[stand-in\] making a module/) === 2 && count(log, /delivered no module/) === 2 && same(modulesIn(root), [KIT, MAIN]),
            "one emit each, the log says why, and the modules lie in the editor's build folder; the tests' own and the test support's, which Xcode delivered, get none", modulesIn(root).join(', '));
        const mainArguments = argumentsOf(first, MAIN);
        const folder = path.join(editorDerivedDataPath(root), 'VSXcode', 'Modules', 'Debug-iphonesimulator');
        const main = typecheck(root, mainArguments);
        const tests = typecheck(root, argumentsOf(first, TESTS));
        report(Array.isArray(mainArguments) && mainArguments[0] === '-I' && mainArguments[1] === folder && main.status === 0 && tests.status === 0,
            "the main target's and the tests' arguments, as the build server answers them, begin with the folder of VSXcode's modules and type-check, the function beside the error included",
            `main: ${said(root, main)}; tests: ${said(root, tests)}`);
        const again = logOf([first[1], first[2]]);
        report(count(again, /background build ended: exit 65/) === 1 && count(again, /\[stand-in\] (making|removed)/) === 0 && same(modulesIn(root), [KIT, MAIN]),
            'after one more build that tries the three targets again, both modules are still there and neither is made again', again.filter((line) => /stand-in|background build ended/.test(line)).map((line) => line.replace(/^.*\] /, '')).join(' | ').slice(0, 200));
        const added = logOf([first[3], first[4]]);
        fs.writeFileSync(path.join(root, USES), replaceOnce(sources[USES], '.shout()', '.murmur()'));
        const withAdded = typecheck(root, argumentsOf(first, MAIN));
        fs.writeFileSync(path.join(root, USES), replaceOnce(sources[USES], '.shout()', '.whisper()'));
        report(count(added, /background build ended: exit 65/) === 1 && count(added, new RegExp(making(KIT))) === 1 && count(added, new RegExp(making(MAIN))) === 1 && withAdded.status === 0,
            'a function added beside the error is known once the build after it has ended: the module of the broken target is made again for its saved source, and the module of the target that imports it for the other module it then reads',
            `with the new function: ${said(root, withAdded)}; ${added.filter((line) => /stand-in/.test(line)).length} line(s) about modules`);

        // ── A second window: the error put right ──
        workspace.write(KIT_FILE, `${withWhisper}}\n`);
        const second = runSteps(workspace, [
            /* 0 */ { kind: 'activate', untilLog: LOOKED, timeoutMs: 300000 },
            /* 1 */ { kind: 'deactivate' }
        ], { timeoutMs: 600000, languageClient: { activeDocument: USES, prepareAtStart: 1, fullArguments: true } });
        noCrash(second, "a module Xcode's build did not deliver, the error put right");
        const fixed = logOf(second);
        const fixedMain = typecheck(root, argumentsOf(second, MAIN));
        report(count(fixed, /background build ended: exit 0/) === 1 && count(fixed, /\[stand-in\] removed the module made for VSXcodeCheck(Kit|Main) /) === 2 && same(modulesIn(root), []) && fixedMain.status === 0,
            "with the error put right, the build that succeeds removes both modules, and the main target's arguments type-check from Xcode's own", `${modulesIn(root).join(', ') || 'none left'}; ${said(root, fixedMain)}`);

        // ── A third: broken again, with Xcode's last module in the products folder ──
        workspace.write(KIT_FILE, `${withWhisper}\n    func mumble() -> String {\n        name\n    }\n${broken('brokenAgain')}}\n`);
        const third = runSteps(workspace, [
            /* 0 */ { kind: 'activate', untilLog: LOOKED, timeoutMs: 300000 },
            /* 1 */ { kind: 'deactivate' }
        ], { timeoutMs: 600000, languageClient: { activeDocument: USES, prepareAtStart: 1, prepareOnNameFromNotice: 1, fullArguments: true } });
        noCrash(third, "a module Xcode's build did not deliver, broken again");
        const kept = logOf(third);
        const asItWas = typecheck(root, argumentsOf(third, MAIN));
        fs.writeFileSync(path.join(root, USES), replaceOnce(sources[USES], '.shout()', '.mumble()'));
        const withNew = typecheck(root, argumentsOf(third, MAIN));
        report(count(kept, /background build ended: exit 65/) === 1 && count(kept, /\[stand-in\]/) === 0 && same(modulesIn(root), []) && asItWas.status === 0
            && withNew.status !== 0 && errorsOf(root, withNew).every((line) => /has no member 'mumble'/.test(line)),
            "broken again after a build that delivered its module: none of VSXcode's is made, the products folder's stays what is read, and a function added beside the error is not known until the error is put right",
            `as it was: ${said(root, asItWas)}; with the new function: ${said(root, withNew)}`);
    }

    // ── A package's own target that does not compile, nothing built ──
    {
        const { workspace, root, sources } = fixtureWorkspace();
        const PACKAGE = 'VSXcodeCheckPackage';
        const CORE = 'VSXcodeCheckCore';
        const CORE_TARGET = `${PACKAGE}/${CORE}`;
        const PACKAGE_TARGET = `${PACKAGE}/${PACKAGE}`;
        const CORE_FILE = `${PACKAGE}/Sources/${CORE}/Core.swift`;
        // The package gets a second target, which its first imports and which the main target reaches through it.
        workspace.write(`${PACKAGE}/Package.swift`, `// swift-tools-version: 5.9\nimport PackageDescription\n\nlet package = Package(\n    name: "${PACKAGE}",\n    products: [.library(name: "${PACKAGE}", targets: ["${PACKAGE}"])],\n    targets: [\n        .target(name: "${CORE}"),\n        .target(name: "${PACKAGE}", dependencies: ["${CORE}"])\n    ]\n)\n`);
        const core = (withError) => `public struct CoreWords {\n    public static let hello = "hello "\n\n    public init() {}\n}\n\npublic extension CoreWords {\n    func murmur() -> String {\n        "m"\n    }\n${withError ? broken('broken') : ''}}\n`;
        workspace.write(CORE_FILE, core(true));
        workspace.write(`${PACKAGE}/Sources/${PACKAGE}/Greeter.swift`, `import ${CORE}\n\npublic struct PackageGreeter {\n    public init() {}\n\n    public func greet(_ text: String) -> String {\n        CoreWords.hello + text\n    }\n\n    public func murmur() -> String {\n        CoreWords().murmur()\n    }\n}\n`);
        workspace.write(USES, `${sources[USES]}\nfunc usesMurmur() -> String {\n    PackageGreeter().murmur()\n}\n`);
        const first = runSteps(workspace, [
            /* 0 */ { kind: 'activate', untilLog: madeLine(MAIN), timeoutMs: 300000 },
            /* 1 */ { kind: 'deactivate' }
        ], { timeoutMs: 600000, languageClient: { activeDocument: USES, prepareAtStart: 1, fullArguments: true } });
        noCrash(first, "a package's own target that does not compile, nothing built");
        const sequence = sequenceOf([first[0]]);
        const ended = at(sequence, /^log: .*background build ended: exit 65/);
        const served = at(sequence, /^log: .*\[xcode-arguments\]: build graph refreshed/, ended);
        const marks = [CORE_TARGET, PACKAGE_TARGET, MAIN].flatMap((name) => [
            at(sequence, new RegExp(`^log: .*${making(name)}with Xcode's arguments`)), at(sequence, new RegExp(`^log: .*${madeLine(name)}`))
        ]);
        const answered = at(sequence, /^language: prepare answered/);
        report(ended !== -1 && ended < served && served < marks[0] && marks.every((mark, index) => mark !== -1 && (index === 0 || marks[index - 1] < mark)) && marks[5] < answered,
            "a package's target that this build was the first to compile, and left without a module, gets one from Xcode's arguments once the build's lines are served: the target the package's first target imports, then that one, then the main target, and the request is answered then",
            `ended ${ended}, served ${served}, made in the order ${marks.join(', ')}, answered ${answered} of ${sequence.length}`);
        const folder = path.join(editorDerivedDataPath(root), 'VSXcode', 'Modules', 'Debug-iphonesimulator');
        const begins = (name) => { const list = argumentsOf(first, name); return Array.isArray(list) && list[0] === '-I' && list[1] === folder; };
        const main = typecheck(root, argumentsOf(first, MAIN));
        report(same(modulesIn(root), [CORE, MAIN, PACKAGE].sort()) && begins(CORE_TARGET) && begins(PACKAGE_TARGET) && begins(MAIN) && main.status === 0,
            "the package targets' arguments, as the build server answers them, begin with the folder of VSXcode's modules like the main target's, and the main target's type-check with what it reaches through the package",
            `${modulesIn(root).join(', ')}; main: ${said(root, main)}`);

        // ── A second window: the error put right ──
        workspace.write(CORE_FILE, core(false));
        const second = runSteps(workspace, [
            /* 0 */ { kind: 'activate', untilLog: LOOKED, timeoutMs: 300000 },
            /* 1 */ { kind: 'deactivate' }
        ], { timeoutMs: 600000, languageClient: { activeDocument: USES, prepareAtStart: 1, fullArguments: true } });
        noCrash(second, "a package's own target that does not compile, the error put right");
        const fixed = logOf(second);
        const fixedMain = typecheck(root, argumentsOf(second, MAIN));
        report(count(fixed, /background build ended: exit 0/) === 1 && count(fixed, new RegExp(`\\[stand-in\\] removed the module made for (${CORE}|${PACKAGE}|${MAIN}) `)) === 3 && same(modulesIn(root), []) && fixedMain.status === 0,
            "with the error put right, the build that succeeds removes the three modules, and the main target's arguments type-check from Xcode's own", `${modulesIn(root).join(', ') || 'none left'}; ${said(root, fixedMain)}`);
    }

    // ── Builds that compile nothing ──
    {
        const { workspace, root } = fixtureWorkspace();
        fs.rmSync(path.join(root, 'VSXcodeCheckPackage', 'Package.swift'));
        const results = runSteps(workspace, [
            /* 0 */ { kind: 'activate', untilLog: madeLine(MAIN), timeoutMs: 300000 },
            /* 1 */ { kind: 'deactivate' }
        ], { timeoutMs: 600000, languageClient: { activeDocument: USES, prepareAtStart: 1, fullArguments: true } });
        noCrash(results, "a module Xcode's build did not deliver, builds that compile nothing");
        const log = logOf(results);
        const names = [KIT, MAIN, SUPPORT];
        report(count(log, /background build ended: exit 74/) === 1 && names.every((name) => count(log, new RegExp(`${making(name)}with the translated arguments: builds compile nothing`)) === 1 && count(log, new RegExp(madeLine(name))) === 1)
            && count(log, /\[stand-in\] making/) === 3 && same(modulesIn(root), [KIT, MAIN, SUPPORT].sort()) && events(results[0], 'prepare answered').length === 1,
            'where the packages cannot be resolved and nothing is built, the request that names every target is answered once the modules of the three targets others depend on are made, each once, from the translated arguments',
            `${modulesIn(root).join(', ')}; ${log.filter((line) => /background build ended|no module/.test(line)).map((line) => line.replace(/^.*\] /, '')).join(' | ').slice(0, 160)}`);
        const checked = Object.fromEntries([TESTS, KIT, SUPPORT, MAIN].map((name) => [name, typecheck(root, argumentsOf(results, name))]));
        report([TESTS, KIT, SUPPORT].every((name) => checked[name].status === 0) && checked[MAIN].status !== 0 && errorsOf(root, checked[MAIN]).every((line) => /no such module 'VSXcodeCheckPackage'/.test(line)),
            "the tests', the second target's and the test support's arguments type-check, and the main target's fail on the package's import alone",
            [TESTS, KIT, SUPPORT, MAIN].map((name) => `${name.replace('VSXcodeCheck', '')}: ${said(root, checked[name])}`).join('; '));
        report(written(results, ['VSXcodeCheck.xcodeproj/project.xcworkspace']).length === 0, "and nothing but xcodebuild's own folder is written in the workspace", written(results, ['VSXcodeCheck.xcodeproj/project.xcworkspace']).join(', '));
    }

    // ── A build that starts while a module is being made ──
    {
        const { workspace, root, sources } = fixtureWorkspace();
        workspace.write(KIT_FILE, `${sources[KIT_FILE]}\npublic extension KitThing {${broken('broken')}}\n`);
        // Globals whose types the compiler has to work out: their module takes seconds although bodies are skipped.
        workspace.write('Kit/Many.swift', `${Array.from({ length: 3000 }, (_, index) => `public let generated${index} = [String(${index}): [${index}, ${index + 1}].map { $0 * 2 }.filter { $0 > 1 }]`).join('\n')}\n`);
        // The save and the request follow the emit's start at once, so that the build starts while the compiler runs.
        const results = runSteps(workspace, [
            /* 0 */ { kind: 'activate', untilLog: making(KIT), timeoutMs: 420000, quietMs: 300 },
            /* 1 */ { ...change(WORDS, `${sources[WORDS]}// saved\n`), quietMs: 300 },
            /* 2 */ ask(madeLine(KIT)),
            /* 3 */ { kind: 'deactivate' }
        ], { timeoutMs: 900000, languageClient: { activeDocument: USES, prepareAtStart: 1, prepareOnNameFromNotice: 2, fullArguments: true } });
        noCrash(results, "a module Xcode's build did not deliver, a build that starts meanwhile");
        const sequence = sequenceOf(results);
        const firstMaking = at(sequence, new RegExp(`^log: .*${making(KIT)}`));
        const started = at(sequence, /^log: .*background build started/, firstMaking);
        const stopped = at(sequence, /^log: .*the module for VSXcodeCheckKit was not finished after [\d.]+ s: a build started/, firstMaking);
        const ended = at(sequence, /^log: .*background build ended/, started);
        const secondMaking = at(sequence, new RegExp(`^log: .*${making(KIT)}`), ended);
        const made = at(sequence, new RegExp(`^log: .*${madeLine(KIT)}`));
        report(firstMaking !== -1 && started > firstMaking && stopped > firstMaking && stopped < ended && ended < secondMaking && secondMaking < made
            && count(logOf(results), new RegExp(madeLine(KIT))) === 1,
            "a build of the editor's that starts while a module is being made stops the emit; its module is not put in place, and the look after that build makes it, once",
            `making ${firstMaking}, build started ${started}, emit stopped ${stopped}, build ended ${ended}, making ${secondMaking}, made ${made} of ${sequence.length}`);
        // A compiler that outlived the stop would have written its module by now, into a staging folder made anew.
        const stoppedAfter = Number((logOf(results).map((line) => /the module for VSXcodeCheckKit was not finished after ([\d.]+) s/.exec(line)).find(Boolean) || [])[1]);
        const modulesRoot = path.join(editorDerivedDataPath(root), 'VSXcode', 'Modules');
        const inModules = fs.existsSync(modulesRoot) ? fs.readdirSync(modulesRoot) : [];
        report(modulesIn(root).includes(KIT) && !inModules.some((entry) => entry.startsWith('staging-')) && stoppedAfter < 3
            && spawnSync('/usr/bin/pgrep', ['-f', path.join(modulesRoot, 'staging-')], { encoding: 'utf8' }).stdout.trim() === '',
            "the stop ends the compiler itself: no staging folder is there afterwards, which one that ran on would have made anew for its module, and no process names one", `stopped ${stoppedAfter} s into the emit; ${inModules.join(', ')}`);
    }
}

// ── The Mac and a device: the same build, unsigned ──

/** A temp workspace with the Xcode 27 app fixture, which builds for the Mac and for iOS. */
const APP_SCHEME = 'SwiftUISample';
function appWorkspace() {
    const SCHEME = APP_SCHEME;
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vsxcode-language-support-')));
    const workspace = { root, statePath: path.join(root, '..', `${path.basename(root)}-state.json`) };
    const write = (relative, contents) => {
        fs.mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
        fs.writeFileSync(path.join(root, relative), contents);
    };
    // The fixture as it is, its placeholder team included: an unsigned build needs none.
    write(`${SCHEME}.xcodeproj/project.pbxproj`, fs.readFileSync(path.join(__dirname, 'fixtures', 'pbxproj', 'xcode27-swiftui.txt'), 'utf8'));
    write(`${SCHEME}/${SCHEME}App.swift`, `import SwiftUI\n\n@main\nstruct ${SCHEME}App: App {\n    var body: some Scene {\n        WindowGroup {\n            ContentView()\n        }\n    }\n}\n`);
    write(`${SCHEME}/ContentView.swift`, 'import SwiftUI\n\nstruct ContentView: View {\n    var body: some View {\n        Text("Hello")\n    }\n}\n');
    workspaces.push(workspace);
    return { workspace, root };
}

function editorBuildsForMacAndDevice() {
    console.log("the editor's build for My Mac and for a device");
    // Nothing of the app fixture goes into a folder of the user's.
    const SCHEME = APP_SCHEME;
    const { workspace, root } = appWorkspace();
    const userFolder = derivedDataPathForScheme(root, SCHEME);
    const userFolderBefore = fs.existsSync(userFolder);
    const folder = editorDerivedDataPath(root);
    const ENDED = 'background build ended';

    // Nothing built: My Mac is picked, and the stand-in asks to prepare after the notice the pick brings.
    let results = run(workspace, [
        { kind: 'activate' },
        { kind: 'command', id: 'vsxcode.sidebar.selectSimulator', inputs: ['My Mac'], untilLog: ENDED, timeoutMs: 300000 },
        // The system can finish registering the app after the build has exited, so VSXcode takes it out of the
        // registry when the build ends and once more 3 s later: the window stays open that long.
        { kind: 'wait', ms: 4000 }
    ], { prepareOnNotice: true });
    noCrash(results, 'My Mac, nothing built');
    const picked = results[1] || {};
    const stored = (JSON.parse(fs.readFileSync(workspace.statePath, 'utf8')).buildTaskConfig || {});
    report(stored.destinationType === 'mac' && stored.schemeName === SCHEME, 'My Mac is the stored selection for the fixture', `${stored.destinationType}, ${stored.schemeName}`);
    const forMac = shells(picked);
    report(forMac.length === 1 && forMac[0].includes(`-destination 'platform=macOS'`) && forMac[0].includes(`-derivedDataPath ${quoted(folder)}`) && / CODE_SIGNING_ALLOWED=NO /.test(forMac[0])
        && !/allowProvisioningUpdates/.test(forMac[0]),
        "with nothing built for My Mac, a prepare request starts the editor's build: the same command, unsigned, for the Mac", (forMac[0] || '').split(folder).join('<folder>').slice(0, 240));
    // The stand-in asks at every notice: the first request is the one that waited, the one after the build's lines finds the output current.
    const macBuilt = (picked.log || []).map((line) => /background build ended: exit 0 after ([\d.]+) s/.exec(line)).find(Boolean);
    const macAnswers = events(picked, 'prepare answered');
    report(macBuilt !== undefined && macAnswers.length >= 1 && macAnswers[0].ms >= Number(macBuilt[1]) * 1000 - 500,
        'it ends with exit 0, and the request that waited for it is answered then', `the build took ${macBuilt ? macBuilt[1] : '?'} s, the request ${macAnswers[0] ? macAnswers[0].ms : '?'} ms`);
    const app = path.join(folder, 'Build', 'Products', 'Debug', `${SCHEME}.app`);
    const record = registeredAppsRecordPath(folder);
    const registered = fs.existsSync(record) ? fs.readFileSync(record, 'utf8').split('\n').filter(Boolean) : [];
    report(fs.existsSync(app) && !fs.existsSync(path.join(app, 'Contents', '_CodeSignature')) && fs.existsSync(editorBuildStampPath(root, SCHEME, 'mac')),
        "the app is in the workspace's own folder, unsigned, and the build has left its stamp");
    // Asked of the system as an app is looked up, for this one app's bundle id: the copies it names. (The registry's own
    // dump can list the path again a few seconds later, as a record it will not launch, so the dump is not what is asked.)
    const bundleId = spawnSync('plutil', ['-extract', 'CFBundleIdentifier', 'raw', path.join(app, 'Contents', 'Info.plist')], { encoding: 'utf8' }).stdout.trim();
    const lookedUp = spawnSync('osascript', ['-l', 'JavaScript', '-e',
        `ObjC.import('AppKit'); const urls = $.NSWorkspace.sharedWorkspace.URLsForApplicationsWithBundleIdentifier(${JSON.stringify(bundleId)}); const found = []; for (let n = 0; n < urls.count; n++) { found.push(ObjC.unwrap(urls.objectAtIndex(n).path)); } JSON.stringify(found)`],
        { encoding: 'utf8' });
    let namedCopies;
    try { namedCopies = JSON.parse(lookedUp.stdout); } catch { namedCopies = undefined; }
    report(registered.length === 1 && registered[0] === app && bundleId !== '' && Array.isArray(namedCopies) && !namedCopies.includes(app),
        "the build's own record names the app it registered, and the system no longer names that copy for the app's bundle id",
        `${registered.length} path(s) in the record; ${Array.isArray(namedCopies) ? `${namedCopies.length} copy(ies) named` : `no answer: ${(lookedUp.stderr || '').trim().slice(0, 120)}`}`);

    // A device: no phone is there, and none is needed. The selection is stored as a device pick stores it.
    const state = JSON.parse(fs.readFileSync(workspace.statePath, 'utf8'));
    state.buildTaskConfig = { ...state.buildTaskConfig, destinationType: 'device', isPhysicalDevice: true, simulatorDevice: 'My iPhone', simulatorUdid: '00000000-0000000000000002', deviceIdentifier: 'A0000000-0000-0000-0000-000000000002' };
    fs.writeFileSync(workspace.statePath, JSON.stringify(state));
    results = run(workspace, [{ kind: 'activate', untilLog: ENDED, timeoutMs: 300000 }], { prepareAtStart: 1 });
    noCrash(results, 'a device, nothing built');
    const [device] = results;
    const forDevice = shells(device);
    report(forDevice.length === 1 && forDevice[0].includes(`-destination 'generic/platform=iOS'`) && / CODE_SIGNING_ALLOWED=NO /.test(forDevice[0]) && !/00000000-0000000000000002|A0000000/.test(forDevice[0]),
        'for a device the same build runs for any iOS device: the phone is not named, and need not be there', (forDevice[0] || '').split(folder).join('<folder>').slice(0, 240));
    report((device.log || []).some((line) => /background build ended: exit 0 after/.test(line)) && events(device, 'prepare answered').length === 1
        && fs.existsSync(path.join(folder, 'Build', 'Products', 'Debug-iphoneos')) && fs.existsSync(editorBuildStampPath(root, SCHEME, 'device')),
        "it ends with exit 0 in the same folder, beside the Mac's products, and the request is answered then");
    const view = events(device, 'view').map((event) => event.targets).pop() || [];
    report(view.length > 0 && view.every((entry) => /-apple-ios[\d.]+$/.test(entry.triple || '')), "the target is served for the device's triple", view.map((entry) => entry.triple).join(', '));

    // Release, for the device and then the Mac: the editor follows the selected configuration on every destination.
    const forRelease = (change) => {
        const now = JSON.parse(fs.readFileSync(workspace.statePath, 'utf8'));
        now.buildTaskConfig = { ...now.buildTaskConfig, ...change, buildConfiguration: 'Release' };
        fs.writeFileSync(workspace.statePath, JSON.stringify(now));
    };
    forRelease({});
    results = run(workspace, [{ kind: 'activate', untilLog: ENDED, timeoutMs: 300000 }], { prepareAtStart: 1 });
    noCrash(results, 'a device, Release');
    const [deviceRelease] = results;
    const deviceReleaseBuild = shells(deviceRelease);
    report(deviceReleaseBuild.length === 1 && deviceReleaseBuild[0].includes(`-configuration 'Release'`) && deviceReleaseBuild[0].includes(EDITOR_RELEASE_SETTINGS)
        && deviceReleaseBuild[0].includes(`-destination 'generic/platform=iOS'`),
        "for a device in Release the editor builds Release, with the four settings, for any iOS device", (deviceReleaseBuild[0] || '').split(folder).join('<folder>').slice(0, 240));
    const deviceReleaseView = events(deviceRelease, 'view').map((event) => event.targets).pop() || [];
    report((deviceRelease.log || []).some((line) => /background build ended: exit 0 after/.test(line))
        && fs.existsSync(path.join(folder, 'Build', 'Products', 'Release-iphoneos')) && fs.existsSync(path.join(folder, 'Build', 'Products', 'Debug-iphoneos'))
        && fs.existsSync(editorBuildStampPath(root, SCHEME, 'device', 'Release'))
        && deviceReleaseView.length > 0 && deviceReleaseView.every((entry) => /-apple-ios[\d.]+$/.test(entry.triple || '') && !entry.conditions.includes('DEBUG')),
        "it ends with exit 0 in Release-iphoneos beside Debug's, leaves Release's stamp, and the target is served for the device without DEBUG",
        deviceReleaseView.map((entry) => `${entry.triple} ${entry.conditions.join('+') || 'none'}`).join(', '));
    forRelease({ destinationType: 'mac', isPhysicalDevice: false, simulatorDevice: 'My Mac', simulatorUdid: '', deviceIdentifier: '' });
    results = run(workspace, [{ kind: 'activate', untilLog: ENDED, timeoutMs: 300000 }, { kind: 'wait', ms: 4000 }], { prepareAtStart: 1 });
    noCrash(results, 'My Mac, Release');
    const [macRelease] = results;
    const macReleaseBuild = shells(macRelease);
    const releaseApp = path.join(folder, 'Build', 'Products', 'Release', `${SCHEME}.app`);
    const releaseRegistered = fs.existsSync(record) ? fs.readFileSync(record, 'utf8').split('\n').filter(Boolean) : [];
    report(macReleaseBuild.length === 1 && macReleaseBuild[0].includes(`-configuration 'Release'`) && macReleaseBuild[0].includes(EDITOR_RELEASE_SETTINGS)
        && macReleaseBuild[0].includes(`-destination 'platform=macOS'`)
        && (macRelease.log || []).some((line) => /background build ended: exit 0 after/.test(line))
        && fs.existsSync(releaseApp) && !fs.existsSync(path.join(releaseApp, 'Contents', '_CodeSignature')) && fs.existsSync(app)
        && fs.existsSync(editorBuildStampPath(root, SCHEME, 'mac', 'Release')) && releaseRegistered.includes(releaseApp),
        "for My Mac in Release it builds Release unsigned beside Debug's app, leaves Release's stamp, and its record names the Release app it registered",
        `${macReleaseBuild.length} build(s); record: ${releaseRegistered.map((entry) => entry.split(folder).join('<folder>')).join(', ')}`);
    report(fs.existsSync(userFolder) === userFolderBefore, "and nothing went into the scheme's folder among the user's own build folders");
}

// ── A file several targets hold ──

function fileSeveralTargetsHold() {
    console.log('a file several targets hold');
    // SourceKit-LSP takes, for a file two targets list among their sources, the one whose name sorts first. The check's
    // project gets a second target that holds the main target's folder and one file of its own, under a name that
    // sorts before the main target's; no scheme the check builds compiles it.
    const { workspace, project } = fixtureWorkspace();
    const MAIN = 'VSXcodeCheckMain';
    const ALSO = 'VSXcodeCheckAlso';
    const SHARED = ['Main/Platform.swift', 'Main/UsesKit.swift'];
    const OWN = 'Also/Own.swift';
    let withAlso = replaceOnce(project, '{ "kind": "folder", "path": "Main", "target-membership": [ "VSXcodeCheckMain" ] },',
        '{ "kind": "folder", "path": "Main", "target-membership": [ "VSXcodeCheckMain", "VSXcodeCheckAlso" ] },\n    { "kind": "folder", "path": "Also", "target-membership": [ "VSXcodeCheckAlso" ] },');
    withAlso = replaceOnce(withAlso, '{ "path": "<PRODUCTS>/VSXcodeCheckMain.framework", "id": "AA00000000000000000000A1", "type": "wrapper.framework", "index": false },',
        '{ "path": "<PRODUCTS>/VSXcodeCheckMain.framework", "id": "AA00000000000000000000A1", "type": "wrapper.framework", "index": false },\n'
        + '        { "path": "<PRODUCTS>/VSXcodeCheckAlso.framework", "id": "AA00000000000000000000A9", "type": "wrapper.framework", "index": false },');
    withAlso = replaceOnce(withAlso, '    }, {\n      "name": "VSXcodeCheckKit",', `    }, {
      "name": "VSXcodeCheckAlso",
      "id": "AA00000000000000000000B9",
      "product": "Products/VSXcodeCheckAlso.framework",
      "product-type": "framework",
      "dependencies": [
        "VSXcodeCheckKit",
        { "kind": "package", "package": "VSXcodeCheckPackage", "product-name": "VSXcodeCheckPackage" },
      ],
      "build-phases": [
        "compile-sources",
        "frameworks",
        "resources",
      ],
      "package-product-members": [
        {
          "package": "VSXcodeCheckPackage",
          "product-name": "VSXcodeCheckPackage",
          "build-phase": { "build-phase": "frameworks" },
        },
      ],
      "build-settings": {
        "DEFINES_MODULE": "YES",
        "GENERATE_INFOPLIST_FILE": "YES",
        "PRODUCT_BUNDLE_IDENTIFIER": "com.example.check.also",
        "PRODUCT_NAME": "$(TARGET_NAME)",
        "SWIFT_VERSION": "5.0",
      },
    }, {
      "name": "VSXcodeCheckKit",`);
    workspace.write(FIXTURE_PROJECT_FILE, withAlso);
    workspace.write(OWN, 'public struct AlsoOwn {}\n');
    // The main target with one more compilation condition: what VSXcode translates for it changes.
    const mainChanged = replaceOnce(withAlso, '"PRODUCT_BUNDLE_IDENTIFIER": "com.example.check.main",',
        '"PRODUCT_BUNDLE_IDENTIFIER": "com.example.check.main",\n        "SWIFT_ACTIVE_COMPILATION_CONDITIONS": "EXTRA $(inherited)",');
    const RECORDED = '\\[xcode-arguments\\]: build graph refreshed';
    const stored = () => JSON.parse(fs.readFileSync(workspace.statePath, 'utf8'));
    // The selection a window opens with is the check's, not auto-configure's: the target, with the main target's scheme.
    const select = (targetName) => {
        const state = stored();
        state.buildTaskConfig = { ...state.buildTaskConfig, targetName, schemeName: FIXTURE_SCHEME };
        fs.writeFileSync(workspace.statePath, JSON.stringify(state));
    };
    const lastView = (result) => events(result || {}, 'view').map((event) => event.targets).pop() || [];
    const of = (view, name) => view.find((entry) => entry.name === name) || { sources: [], arguments: [] };
    const naming = (entry) => SHARED.filter((file) => (entry.arguments || []).some((argument) => argument.endsWith(`/${file}`))).length;
    const shape = (view) => `${MAIN}: ${[...of(view, MAIN).sources].sort().join(' ') || 'none'} | ${ALSO}: ${[...of(view, ALSO).sources].sort().join(' ') || 'none'}`;
    const underMain = (view) => sameSources(of(view, MAIN).sources, SHARED) && sameSources(of(view, ALSO).sources, [OWN]);
    const underAlso = (view) => sameSources(of(view, MAIN).sources, []) && sameSources(of(view, ALSO).sources, [OWN, ...SHARED]);
    const all = [];
    // A window is looked at once its language support serves: with nothing selected yet that follows `xcodebuild -list`,
    // which can take longer than the quiet time that ends a step.
    const SERVES = "serves .* from VSXcode's build server";
    const open = { kind: 'activate', untilLog: SERVES, timeoutMs: 120000 };

    // A window to have a selection stored at all.
    all.push(...run(workspace, [open]));

    // Nothing built, the main target selected; then the second target picked in the same window.
    select(MAIN);
    let results = run(workspace, [
        open,
        { kind: 'command', id: 'vsxcode.sidebar.changeTarget', inputs: [ALSO] }
    ], { fullArguments: true });
    all.push(...results);
    noCrash(results, 'a file several targets hold, nothing built');
    const [opened, picked] = results;
    report(stored().buildTaskConfig.schemeName === FIXTURE_SCHEME && underMain(lastView(opened)) && naming(of(lastView(opened), ALSO)) === SHARED.length && shells(opened).length === 0,
        "with nothing built, the files two targets hold are listed under the selected one, and the other, whose name sorts first, lists its own file alone and keeps them among its arguments",
        shape(lastView(opened)));
    report(stored().buildTaskConfig.targetName === ALSO && underAlso(lastView(picked)) && events(picked, 'notice').length === 1 && shells(picked).length === 0
        && (picked.log || []).some((line) => /\[selection\]: build graph refreshed, .* changed/.test(line)),
        'the other target picked in that window takes them, with one notice and no build', `${shape(lastView(picked))}; ${events(picked, 'notice').length} notice(s)`);

    // The editor's build compiles the main target alone of the two.
    select(MAIN);
    results = run(workspace, [{ kind: 'activate', untilLog: RECORDED, timeoutMs: 300000 }], { prepareAtStart: 1, fullArguments: true });
    all.push(...results);
    noCrash(results, 'a file several targets hold, after a build');
    const built = lastView(results[0]);
    report(of(built, MAIN).fromXcode === true && of(built, ALSO).fromXcode === false && underMain(built) && naming(of(built, ALSO)) === SHARED.length,
        "after the editor's build, which compiles the main target alone of the two, the files are under the main target", shape(built));

    // The second target selected: a target a build has compiled keeps the files all the same. Then the main target's
    // translation changes, and its arguments from Xcode are put aside until a build: the files do not move for that.
    select(ALSO);
    results = run(workspace, [
        open,
        { kind: 'fire', write: { relative: FIXTURE_PROJECT_FILE, contents: mainChanged }, glob: '**/*.xcproj', event: 'change', relative: FIXTURE_PROJECT_FILE, untilLog: 'build graph refreshed', timeoutMs: 60000 }
    ], { fullArguments: true });
    all.push(...results);
    noCrash(results, 'a file several targets hold, the other target selected');
    const [reopened, changed] = results;
    report(stored().buildTaskConfig.targetName === ALSO && of(lastView(reopened), MAIN).fromXcode === true && underMain(lastView(reopened)),
        'with the other target selected they stay under the one a build has compiled', shape(lastView(reopened)));
    report(of(lastView(changed), MAIN).fromXcode === false && (of(lastView(changed), MAIN).conditions || []).includes('EXTRA') && underMain(lastView(changed)),
        "and still when a project-file change puts the main target's translation back until the next build", shape(lastView(changed)));
    const left = written(all, [FIXTURE_PROJECT_FILE, 'VSXcodeCheck.xcodeproj/project.xcworkspace']);
    report(left.length === 0, 'nothing is written in the workspace but the project file the check changed', left.join(', '));
}

// ── The scheme that builds the file in front ──

function schemeInFront() {
    console.log('the scheme that builds the file in front');
    const { workspace, root, project } = fixtureWorkspace();
    const MAIN = 'VSXcodeCheckMain';
    const KIT = 'VSXcodeCheckKit';
    const FAR = 'VSXcodeCheckFar';
    const FAR_TESTS = 'VSXcodeCheckFarTests';
    const MAC = 'VSXcodeCheckMac';
    const USES = 'Main/UsesKit.swift';
    const FAR_FILE = 'Far/UsesFarKit.swift';
    const TESTS_FILE = 'FarTests/FarTests.swift';
    const MAC_FILE = 'MacApp/CheckMac.swift';
    const KIT_FILE = 'Kit/Kit.swift';
    // The first added target's build waits in a script phase while this exists: the requests made meanwhile are the point.
    const farMarker = path.join(root, '..', `${path.basename(root)}-far-wait`);
    // The check's project with three more targets no scheme file names: a framework that also holds the second target's
    // folder, a framework only it uses and imports, a test bundle for it, and an app for the Mac alone.
    let edited = replaceOnce(project, '{ "kind": "folder", "path": "Kit", "target-membership": [ "VSXcodeCheckKit" ] },',
        '{ "kind": "folder", "path": "Kit", "target-membership": [ "VSXcodeCheckKit", "VSXcodeCheckFar" ] },\n'
        + '    { "kind": "folder", "path": "Far", "target-membership": [ "VSXcodeCheckFar" ] },\n'
        + '    { "kind": "folder", "path": "FarKit", "target-membership": [ "VSXcodeCheckFarKit" ] },\n'
        + '    { "kind": "folder", "path": "FarTests", "target-membership": [ "VSXcodeCheckFarTests" ] },\n'
        + '    { "kind": "folder", "path": "MacApp", "target-membership": [ "VSXcodeCheckMac" ] },');
    edited = replaceOnce(edited, '{ "path": "<PRODUCTS>/VSXcodeCheckMain.framework", "id": "AA00000000000000000000A1", "type": "wrapper.framework", "index": false },',
        '{ "path": "<PRODUCTS>/VSXcodeCheckMain.framework", "id": "AA00000000000000000000A1", "type": "wrapper.framework", "index": false },\n'
        + '        { "path": "<PRODUCTS>/VSXcodeCheckFar.framework", "id": "AA00000000000000000000A6", "type": "wrapper.framework", "index": false },\n'
        + '        { "path": "<PRODUCTS>/VSXcodeCheckFarKit.framework", "id": "AA00000000000000000000A7", "type": "wrapper.framework", "index": false },\n'
        + '        { "path": "<PRODUCTS>/VSXcodeCheckMac.app", "id": "AA00000000000000000000A8", "type": "wrapper.application", "index": false },\n'
        + '        { "path": "<PRODUCTS>/VSXcodeCheckFarTests.xctest", "id": "AA0000000000000000000AA9", "type": "wrapper.cfbundle", "index": false },');
    const settings = (bundle, more = '') => `      "build-settings": {\n        "DEFINES_MODULE": "YES",\n        "GENERATE_INFOPLIST_FILE": "YES",\n        "PRODUCT_BUNDLE_IDENTIFIER": "${bundle}",\n        "PRODUCT_NAME": "$(TARGET_NAME)",\n${more}        "SWIFT_VERSION": "5.0",\n      },\n`;
    const phases = (script) => `      "build-phases": [\n${script ? `        {\n          "kind": "script",\n          "name": "Wait while the check says so",\n          "shell": "/bin/sh",\n          "script": "i=0; while [ -e \\"${script}\\" ] && [ $i -lt 300 ]; do sleep 0.2; i=$((i+1)); done",\n        },\n` : ''}        "compile-sources",\n        "frameworks",\n        "resources",\n      ],\n`;
    edited = replaceOnce(edited, '    }, {\n      "name": "VSXcodeCheckKit",', `    }, {
      "name": "VSXcodeCheckFar",
      "id": "AA00000000000000000000B6",
      "product": "Products/VSXcodeCheckFar.framework",
      "product-type": "framework",
      "dependencies": [
        "VSXcodeCheckFarKit",
      ],
${phases(farMarker)}${settings('com.example.check.far')}    }, {
      "name": "VSXcodeCheckFarKit",
      "id": "AA00000000000000000000B7",
      "product": "Products/VSXcodeCheckFarKit.framework",
      "product-type": "framework",
${phases()}${settings('com.example.check.farkit')}    }, {
      "name": "VSXcodeCheckFarTests",
      "id": "AA0000000000000000000BB9",
      "product": "Products/VSXcodeCheckFarTests.xctest",
      "product-type": "bundle.unit-test",
      "dependencies": [
        "VSXcodeCheckFar",
      ],
${phases()}${settings('com.example.check.fartests')}    }, {
      "name": "VSXcodeCheckMac",
      "id": "AA00000000000000000000B8",
      "product": "Products/VSXcodeCheckMac.app",
      "product-type": "application",
${phases()}${settings('com.example.check.mac', '        "SDKROOT": "macosx",\n        "SUPPORTED_PLATFORMS": "macosx",\n')}    }, {
      "name": "VSXcodeCheckKit",`);
    workspace.write(FIXTURE_PROJECT_FILE, edited);
    workspace.write(FAR_FILE, 'import VSXcodeCheckFarKit\n\npublic func farGreeting() -> String {\n    FarKitThing().word\n}\n');
    workspace.write('FarKit/FarKit.swift', 'public struct FarKitThing {\n    public init() {}\n\n    public var word: String { "far" }\n}\n');
    workspace.write(TESTS_FILE, 'import XCTest\nimport VSXcodeCheckFar\n\nfinal class FarTests: XCTestCase {\n    func testGreeting() {\n        XCTAssertEqual(farGreeting(), "far")\n    }\n}\n');
    workspace.write(MAC_FILE, '@main\nstruct CheckMac {\n    static func main() {}\n}\n');
    const folder = editorDerivedDataPath(root);
    const ENDED = 'background build ended';
    const RECORDED = '\\[xcode-arguments\\]: build graph refreshed';
    const stored = () => JSON.parse(fs.readFileSync(workspace.statePath, 'utf8'));
    const select = () => {
        const state = stored();
        state.buildTaskConfig = { ...state.buildTaskConfig, targetName: MAIN, schemeName: FIXTURE_SCHEME };
        fs.writeFileSync(workspace.statePath, JSON.stringify(state));
    };
    const lastView = (results) => results.flatMap((result) => events(result || {}, 'view')).map((event) => event.targets).pop() || [];
    const viewsOf = (results) => results.flatMap((result) => events(result || {}, 'view')).map((event) => event.targets);
    const of = (view, name) => view.find((entry) => entry.name === name) || { sources: [], arguments: [] };
    const builds = (results) => results.flatMap(shells);
    const listingsIn = (results) => results.flatMap(listings);
    const lines = (results, pattern) => results.flatMap((result) => (result.log || []).filter((line) => pattern.test(line)));
    const typecheck = (list) => (Array.isArray(list) && list.length > 0
        ? spawnSync('xcrun', ['swiftc', '-typecheck', ...list], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 300000 })
        : { status: null, stderr: 'no arguments were served for the target' });
    const firstError = (checked) => (checked.status === 0 ? '' : `: ${(checked.stderr || '').split('\n').filter((line) => /error/.test(line)).slice(0, 1).join('').split(root).join('<workspace>').slice(0, 160)}`);
    const all = [];
    try {
        // A window to have a selection stored; then the selection the check needs. Nothing is built in it, so the first
        // added target's file is type-checked here with its translated arguments, before anything of its own is built.
        const plain = runSteps(workspace, [{ kind: 'activate', untilLog: "serves .* from VSXcode's build server", timeoutMs: 120000 }], { languageClient: { fullArguments: true } });
        all.push(...plain);
        const before = typecheck(of(lastView(plain), FAR).arguments);
        select();
        const steps = [
            /*  0 */ { kind: 'activate', untilLog: RECORDED, timeoutMs: 300000 },
            /*  1 */ { kind: 'wait', ms: 10, untilLog: `\\[schemes\\] listing of ${FIXTURE_SCHEME} took`, timeoutMs: 60000 },
            // A file of the first added target passed by: back to the main target's file within the dwell.
            /*  2 */ { kind: 'front', file: FAR_FILE, quietMs: 100 },
            /*  3 */ { kind: 'front', file: USES, quietMs: 3500 },
            // Now it stays in front: its scheme is listed and built, and the build waits in its script phase.
            /*  4 */ { kind: 'file', write: farMarker, contents: '' },
            /*  5 */ { kind: 'front', file: FAR_FILE, untilLog: `background build started: .*for the scheme ${FAR}, which builds the file in front`, timeoutMs: 60000 },
            /*  6 */ { kind: 'prepare', targets: [MAIN] },
            /*  7 */ { kind: 'prepare', targets: [FAR] },
            /*  8 */ { kind: 'file', remove: farMarker, untilLog: RECORDED, timeoutMs: 180000 },
            // Back and forth with nothing changed: nothing is built.
            /*  9 */ { kind: 'front', file: USES, quietMs: 3500 },
            /* 10 */ { kind: 'front', file: FAR_FILE, quietMs: 3500 },
            // A saved file: with the main target's file in front the selected scheme is built, with the other file its scheme.
            /* 11 */ { kind: 'fire', glob: '**/*', event: 'change', relative: KIT_FILE, write: { relative: KIT_FILE, contents: `${fs.readFileSync(path.join(root, KIT_FILE), 'utf8')}// saved\n` } },
            /* 12 */ { kind: 'front', file: USES, untilLog: ENDED, timeoutMs: 180000 },
            /* 13 */ { kind: 'front', file: FAR_FILE, untilLog: ENDED, timeoutMs: 180000 },
            // A project-file change that alters the translation, and the build it brings: the shared file stays where it was.
            /* 14 */ { kind: 'fire', glob: '**/*.xcproj', event: 'change', relative: FIXTURE_PROJECT_FILE, untilLog: 'build graph refreshed', timeoutMs: 60000,
                write: { relative: FIXTURE_PROJECT_FILE, contents: replaceOnce(edited, '"PRODUCT_BUNDLE_IDENTIFIER": "com.example.check.main",', '"PRODUCT_BUNDLE_IDENTIFIER": "com.example.check.main",\n        "SWIFT_ACTIVE_COMPILATION_CONDITIONS": "EXTRA $(inherited)",') } },
            /* 15 */ { kind: 'prepare', targets: [FAR], untilLog: ENDED, timeoutMs: 180000 },
            // The app for the Mac alone: its scheme is built with the Mac as its destination.
            /* 16 */ { kind: 'front', file: MAC_FILE, untilLog: ENDED, timeoutMs: 300000 },
            // The second look at what a Mac build registered comes 3 s after its end.
            /* 17 */ { kind: 'wait', ms: 4000 },
            // With the Mac app's scheme the front, a file of no target in front, and My Mac picked, for which the selected
            // scheme has nothing built here: the front is let go, and the selected scheme is built for the Mac first.
            /* 18 */ { kind: 'front', file: 'Notes.txt', quietMs: 500 },
            /* 19 */ { kind: 'command', id: 'vsxcode.sidebar.selectSimulator', inputs: ['My Mac'], untilLog: ENDED, timeoutMs: 300000 },
            /* 20 */ { kind: 'deactivate' }
        ];
        const results = runSteps(workspace, steps, { timeoutMs: 1200000, languageClient: { prepareAtStart: 1, activeDocument: USES, fullArguments: true } });
        all.push(...results);
        noCrash(results, 'the scheme in front');
        report(of(lastView(results.slice(0, 1)), MAIN).fromXcode === true && listingsIn(results.slice(0, 2)).length === 1,
            "after the selected scheme's build its targets are listed, once", `${listingsIn(results.slice(0, 2)).length} listing(s)`);
        report(listingsIn(results.slice(2, 4)).length === 0 && builds(results.slice(2, 4)).length === 0,
            "a file of a target outside passed by, back to a file of the selected scheme within 2 s: no listing, no build", `${listingsIn(results.slice(2, 4)).length} listing(s), ${builds(results.slice(2, 4)).length} build(s)`);
        const farBuilds = builds(results.slice(5, 9));
        report(listingsIn(results.slice(5, 6)).some((line) => line.includes(`-scheme ${quoted(FAR)}`)) && farBuilds.length === 1 && farBuilds[0].includes(`-scheme ${quoted(FAR)}`)
            && farBuilds[0].includes(`-derivedDataPath ${quoted(folder)}`) && / CODE_SIGNING_ALLOWED=NO /.test(farBuilds[0]) && / -enableCodeCoverage NO ENABLE_ADDRESS_SANITIZER=NO /.test(farBuilds[0]),
            "the file in front for the dwell: the scheme of its target's name is listed and built once, by the editor's command, unsigned, into the same folder, with the same test settings",
            (farBuilds[0] || '').split(folder).join('<folder>').slice(0, 240));
        const answered = (result, names) => events(result || {}, 'prepare answered').filter((event) => same(event.names, names));
        report(answered(results[6], [MAIN]).length === 1 && answered(results[6], [MAIN])[0].ms < 1000 && answered(results[7], [FAR]).length === 0 && answered(results[8], [FAR]).length === 1,
            "while that build runs, a request for the selected scheme's target is answered at once, and one for the target in front at the build's end",
            `${(answered(results[6], [MAIN])[0] || {}).ms} ms; the other answered ${answered(results[8], [FAR]).length === 1 ? 'at the end' : 'otherwise'}`);
        const after = typecheck(of(lastView(results.slice(0, 9)), FAR).arguments);
        report(before.status !== 0 && /no such module 'VSXcodeCheckFarKit'/.test(before.stderr || '') && of(lastView(results.slice(0, 9)), FAR).fromXcode === true && after.status === 0,
            "the target in front then has Xcode's arguments, and its file type-checks with them, which before failed on the framework only it uses",
            `before${firstError(before) || `: exit ${before.status}`}; after${firstError(after) || ': clean'}`);
        report(lines(results.slice(5, 9), /open files asked to look at the build output again/).length === 1, 'and open files are asked to look again once');
        report(builds(results.slice(9, 11)).length === 0, 'back to the main target\'s file and to the other again, with nothing changed: no build', `${builds(results.slice(9, 11)).length} build(s)`);
        const afterSave = builds(results.slice(11, 14));
        report(afterSave.length === 2 && afterSave[0].includes(`-scheme ${quoted(FIXTURE_SCHEME)}`) && afterSave[1].includes(`-scheme ${quoted(FAR)}`),
            "a saved file: the main target's file in front brings the selected scheme's build, once, and the other file its scheme's, once", afterSave.map((line) => (/-scheme '([^']*)'/.exec(line) || [])[1]).join(' | '));
        const kitKeeps = viewsOf(results.slice(1, 16)).every((view) => same(of(view, KIT).sources, [KIT_FILE]) && !of(view, FAR).sources.includes(KIT_FILE));
        report(kitKeeps && of(lastView(results.slice(0, 15)), MAIN).fromXcode === false,
            "a file the first added target holds with the second target, a target of the selected scheme that is not the selected one, stays with the second in every model served: also after the other's build and through a project-file change and the build it brings",
            `${viewsOf(results.slice(1, 16)).length} model(s) served`);
        const macBuilds = builds(results.slice(16, 17));
        const app = path.join(folder, 'Build', 'Products', 'Debug', `${MAC}.app`);
        const record = registeredAppsRecordPath(folder);
        const registered = fs.existsSync(record) ? fs.readFileSync(record, 'utf8').split('\n').filter(Boolean) : [];
        const lookedUp = spawnSync('osascript', ['-l', 'JavaScript', '-e',
            `ObjC.import('AppKit'); const urls = $.NSWorkspace.sharedWorkspace.URLsForApplicationsWithBundleIdentifier(${JSON.stringify('com.example.check.mac')}); const found = []; for (let n = 0; n < urls.count; n++) { found.push(ObjC.unwrap(urls.objectAtIndex(n).path)); } JSON.stringify(found)`],
            { encoding: 'utf8' });
        let namedCopies;
        try { namedCopies = JSON.parse(lookedUp.stdout); } catch { namedCopies = undefined; }
        report(macBuilds.length === 1 && macBuilds[0].includes(`-scheme ${quoted(MAC)}`) && macBuilds[0].includes(`-destination 'platform=macOS'`) && fs.existsSync(app)
            && fs.existsSync(editorBuildStampPath(root, MAC, 'mac')) && registered.some((file) => path.basename(file) === `${MAC}.app`) && Array.isArray(namedCopies) && !namedCopies.includes(app),
            "the app for the Mac alone in front: its scheme is built with the Mac as its destination, the build's record names the app, and the system does not name that copy for its bundle id",
            `${macBuilds.map((line) => `${(/-scheme '([^']*)'/.exec(line) || [])[1]} ${(/-destination '([^']*)'/.exec(line) || [])[1]}`.replace(/id=[0-9A-F-]{36}/, 'id=<simulator>')).join(' | ')}; ${registered.length} path(s) in the record; ${Array.isArray(namedCopies) ? `${namedCopies.length} copy(ies) named` : 'no answer'}; the app ${fs.existsSync(app) ? 'is' : 'is not'} there, the stamp ${fs.existsSync(editorBuildStampPath(root, MAC, 'mac')) ? 'is' : 'is not'}`);

        const picked = builds(results.slice(19, 20));
        report(lines(results.slice(19, 20), /is no longer built for the file in front: another destination is selected/).length === 1
            && picked.length > 0 && picked[0].includes(`-scheme ${quoted(FIXTURE_SCHEME)}`) && picked[0].includes(`-destination 'platform=macOS'`),
            "My Mac picked with another scheme the front and a file of no target in front: the front is let go, and the selected scheme is built for the Mac first",
            picked.map((line) => `${(/-scheme '([^']*)'/.exec(line) || [])[1]} ${(/-destination '([^']*)'/.exec(line) || [])[1]}`.replace(/id=[0-9A-F-]{36}/, 'id=<simulator>')).join(' | '));

        // A second window: the made-up schemes turned off in the project's shared settings.
        const bundle = path.join(root, 'VSXcodeCheck.xcodeproj');
        workspace.write('VSXcodeCheck.xcodeproj/project.xcworkspace/xcshareddata/WorkspaceSettings.xcsettings', '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n<dict>\n\t<key>IDEWorkspaceSharedSettings_AutocreateContextsIfNeeded</key>\n\t<false/>\n</dict>\n</plist>\n');
        const reference = (name, id, product) => `<BuildableReference BuildableIdentifier = "primary" BlueprintIdentifier = "${id}" BuildableName = "${product}" BlueprintName = "${name}" ReferencedContainer = "container:VSXcodeCheck.xcodeproj"></BuildableReference>`;
        const schemeFile = (entries, plans = '') => `<?xml version="1.0" encoding="UTF-8"?>\n<Scheme LastUpgradeVersion = "2720" version = "1.7">\n   <BuildAction parallelizeBuildables = "YES" buildImplicitDependencies = "YES">\n      <BuildActionEntries>\n${entries}\n      </BuildActionEntries>\n   </BuildAction>\n   <TestAction buildConfiguration = "Debug" selectedDebuggerIdentifier = "Xcode.DebuggerFoundation.Debugger.LLDB" selectedLauncherIdentifier = "Xcode.DebuggerFoundation.Launcher.LLDB" shouldUseLaunchSchemeArgsEnv = "YES">\n${plans}\n   </TestAction>\n</Scheme>\n`;
        const entry = (name, id, product) => `         <BuildActionEntry buildForTesting = "YES" buildForRunning = "YES" buildForProfiling = "NO" buildForArchiving = "YES" buildForAnalyzing = "NO">\n            ${reference(name, id, product)}\n         </BuildActionEntry>`;
        let user;
        try { user = os.userInfo().username; } catch { user = process.env.USER; }
        const MINE = `VSXcodeCheck.xcodeproj/xcuserdata/${user}.xcuserdatad/xcschemes/Mine.xcscheme`;
        const PLANNED = 'VSXcodeCheck.xcodeproj/xcshareddata/xcschemes/Planned.xcscheme';
        const PLAN = 'Plans/Far.xctestplan';
        const plan = JSON.stringify({ configurations: [{ id: 'A0000000-0000-4000-8000-0000000000C0', name: 'Configuration 1', options: {} }], defaultOptions: {},
            testTargets: [{ target: { containerPath: 'container:VSXcodeCheck.xcodeproj', identifier: 'AA0000000000000000000BB9', name: FAR_TESTS } }], version: 1 }, null, 2);
        const second = runSteps(workspace, [
            /* 0 */ { kind: 'activate', untilLog: "serves .* from VSXcode's build server", timeoutMs: 120000 },
            /* 1 */ { kind: 'wait', ms: 10, untilLog: `\\[schemes\\] listing of ${FIXTURE_SCHEME} took`, timeoutMs: 120000 },
            /* 2 */ { kind: 'front', file: FAR_FILE, untilLog: `no scheme builds ${FAR}`, timeoutMs: 60000 },
            /* 3 */ { kind: 'fire', glob: '**/*', event: 'create', relative: MINE, write: { relative: MINE, contents: schemeFile(entry(FAR, 'AA00000000000000000000B6', `${FAR}.framework`)) },
                untilLog: ENDED, timeoutMs: 120000 },
            /* 4 */ { kind: 'wait', ms: 100 },
            /* 5 */ { kind: 'front', file: TESTS_FILE, untilLog: `no scheme builds ${FAR_TESTS}`, timeoutMs: 60000 },
            /* 6 */ { kind: 'fire', glob: '**/*', event: 'create', relative: PLANNED, write: { relative: PLANNED, contents: schemeFile(entry('VSXcodeCheckFarKit', 'AA00000000000000000000B7', 'VSXcodeCheckFarKit.framework'), `      <TestPlans>\n         <TestPlanReference reference = "container:${PLAN}" default = "YES">\n         </TestPlanReference>\n      </TestPlans>`) }, quietMs: 4000 },
            /* 7 */ { kind: 'fire', glob: '**/*', event: 'create', relative: PLAN, write: { relative: PLAN, contents: plan }, untilLog: ENDED, timeoutMs: 120000 },
            /* 8 */ { kind: 'wait', ms: 100 },
            /* 9 */ { kind: 'fire', glob: '**/*.xcproj', event: 'change', relative: FIXTURE_PROJECT_FILE, quietMs: 6000 },
            /* 10 */ { kind: 'deactivate' }
        ], { timeoutMs: 900000, languageClient: { activeDocument: USES, fullArguments: true } });
        all.push(...second);
        noCrash(second, 'the scheme in front, the made-up schemes off');
        report(lines(second.slice(2, 3), new RegExp(`no scheme builds ${FAR}`)).length === 1 && builds(second.slice(2, 3)).length === 0,
            "with xcodebuild's made-up schemes turned off, the first added target's file in front, which no scheme file names: named once as built by no scheme, and nothing is built");
        report(lines(second.slice(3, 4), /the editor builds Mine for it/).length === 1 && builds(second.slice(3, 5)).length === 1 && builds(second.slice(3, 5))[0].includes(`-scheme 'Mine'`),
            "a scheme file of the user's own that names it, reported as the watcher reports a new file: what was known is asked anew, and that scheme is found and built", (builds(second.slice(3, 5))[0] || '').split(folder).join('<folder>').slice(0, 200));
        const others = (results) => builds(results).filter((line) => !line.includes(`-scheme ${quoted(FIXTURE_SCHEME)}`));
        report(lines(second.slice(5, 7), new RegExp(`no scheme builds ${FAR_TESTS}`)).length === 1 && others(second.slice(5, 7)).length === 0,
            "the test bundle's file in front: named once, also after a scheme file appears that names a test plan which is not there yet, and built by no other scheme (the selected one follows, as for a file of its own)",
            `${others(second.slice(5, 7)).length} build(s) of another scheme`);
        report(lines(second.slice(7, 8), /the editor builds Planned for it/).length === 1 && builds(second.slice(7, 9)).length === 1 && builds(second.slice(7, 9))[0].includes(`-scheme 'Planned'`),
            'once the plan is written, the scheme is found through it and built', (builds(second.slice(7, 9))[0] || '').split(folder).join('<folder>').slice(0, 200));
        report(listingsIn(second.slice(9, 10)).length > 0 && builds(second.slice(9, 10)).length === 0,
            "a project-file change that adds nothing asks the listings anew, and with the same answers nothing is built", `${listingsIn(second.slice(9, 10)).length} listing(s), ${builds(second.slice(9, 10)).length} build(s)`);
        const left = written(all, [FIXTURE_PROJECT_FILE, 'VSXcodeCheck.xcodeproj/project.xcworkspace', MINE, PLANNED, PLAN, KIT_FILE, 'VSXcodeCheck.xcodeproj/xcuserdata']);
        report(left.length === 0, 'nothing is written in the workspace but what the check wrote', left.join(', '));
    } finally {
        fs.rmSync(farMarker, { force: true });
        // What the Mac build registered is not to stay registered with the system.
        const record = registeredAppsRecordPath(folder);
        if (fs.existsSync(record)) {
            for (const app of fs.readFileSync(record, 'utf8').split('\n').filter(Boolean)) {
                spawnSync('/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister', ['-u', app], { encoding: 'utf8' });
            }
        }
    }
}

// ── A local package's tests ──

function packageTests() {
    console.log("a local package's own schemes for a file of it that nothing serves");
    const { workspace, root, project } = fixtureWorkspace();
    const PACKAGE = 'VSXcodeCheckPackage';
    const TESTS = 'VSXcodeCheckPackageTests';
    const MAIN = 'VSXcodeCheckMain';
    const TEST_FILE = `${PACKAGE}/Checks/GreeterTests.swift`;
    const NEW_TESTS = `${PACKAGE}/Checks/NewTests.swift`;
    const MORE_TESTS = `${PACKAGE}/Tests/MoreChecks/MoreTests.swift`;
    const LIBRARY_FILE = `${PACKAGE}/Sources/${PACKAGE}/Greeter.swift`;
    const STRAY = `${PACKAGE}/Scripts/Tool.swift`;
    const STRAY_2 = `${PACKAGE}/Scripts/Other.swift`;
    const USES = 'Main/UsesKit.swift';
    const SERVED_AS = `${PACKAGE}/${TESTS}-product`;
    const MORE_AS = `${PACKAGE}/MoreChecks-product`;
    const LIBRARY_TARGET = `${PACKAGE}/${PACKAGE}`;
    const ENDED = 'background build ended';
    const folder = editorDerivedDataPath(root);
    // While this exists, a build of the scheme ALibrary waits in its pre-action (a minute at most).
    const hold = path.join(root, '..', `${path.basename(root)}-far-wait`);
    let user;
    try { user = os.userInfo().username; } catch { user = process.env.USER; }
    const SHARED = `${PACKAGE}/.swiftpm/xcode/xcshareddata/xcschemes`;
    const STALE_FILE = `${PACKAGE}/.swiftpm/xcode/xcuserdata/${user}.xcuserdatad/xcschemes/AStale.xcscheme`;
    const pattern = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // The package listed as a folder, as Xcode's own JSON form of such a project has it (measured): no `packages`, a file
    // element for the folder, and product dependencies that name no package.
    let edited = replaceOnce(project, '  "packages": [\n    {\n      "kind": "local",\n      "path": "VSXcodeCheckPackage",\n    },\n  ],\n', '');
    edited = replaceOnce(edited, '  "files": [\n', '  "files": [\n    { "path": "VSXcodeCheckPackage" },\n');
    edited = replaceOnce(edited, '{ "kind": "package", "package": "VSXcodeCheckPackage", "product-name": "VSXcodeCheckPackage" },', '{ "kind": "package", "product-name": "VSXcodeCheckPackage" },');
    edited = replaceOnce(edited, '          "package": "VSXcodeCheckPackage",\n          "product-name": "VSXcodeCheckPackage",', '          "product-name": "VSXcodeCheckPackage",');
    workspace.write(FIXTURE_PROJECT_FILE, edited);
    const manifest = (more) => `// swift-tools-version: 5.9\nimport PackageDescription\n\nlet package = Package(\n    name: "${PACKAGE}",\n`
        + `    products: [.library(name: "${PACKAGE}", targets: ["${PACKAGE}"])],\n    targets: [\n        .target(name: "${PACKAGE}"),\n`
        + `        .testTarget(name: "${TESTS}", dependencies: ["${PACKAGE}"], path: "Checks")${more ? `,\n        .testTarget(name: "MoreChecks", dependencies: ["${PACKAGE}"])` : ''}\n    ]\n)\n`;
    workspace.write(`${PACKAGE}/Package.swift`, manifest(false));
    const greeter = fs.readFileSync(path.join(root, LIBRARY_FILE), 'utf8');
    // An error in a function body of the library: every build that compiles it fails, after compiling.
    workspace.write(LIBRARY_FILE, replaceOnce(greeter, 'PackageWords.hello + text', 'PackageWords.hello + text + 1'));
    const testFile = (name, body) => `import XCTest\n@testable import ${PACKAGE}\n\nfinal class ${name}: XCTestCase {\n    func testIt() {\n        ${body}\n    }\n}\n`;
    workspace.write(TEST_FILE, testFile('GreeterTests', 'XCTAssertEqual(PackageGreeter().greet("x"), PackageWords.hello + "x")'));
    workspace.write(STRAY, 'struct Tool {}\n');
    workspace.write(STRAY_2, 'struct OtherTool {}\n');
    const reference = (name) => `<BuildableReference BuildableIdentifier = "primary" BlueprintIdentifier = "${name}" BuildableName = "${name}" BlueprintName = "${name}" ReferencedContainer = "container:">\n            </BuildableReference>`;
    const testing = (name) => '<?xml version="1.0" encoding="UTF-8"?>\n<Scheme LastUpgradeVersion = "1600" version = "1.7">\n'
        + '   <BuildAction parallelizeBuildables = "YES" buildImplicitDependencies = "YES">\n   </BuildAction>\n'
        + '   <TestAction buildConfiguration = "Debug" selectedDebuggerIdentifier = "Xcode.DebuggerFoundation.Debugger.LLDB" selectedLauncherIdentifier = "Xcode.DebuggerFoundation.Launcher.LLDB" shouldUseLaunchSchemeArgsEnv = "YES">\n'
        + `      <Testables>\n         <TestableReference skipped = "NO">\n            ${reference(name)}\n         </TestableReference>\n      </Testables>\n   </TestAction>\n</Scheme>\n`;
    const library = '<?xml version="1.0" encoding="UTF-8"?>\n<Scheme LastUpgradeVersion = "1600" version = "1.7">\n'
        + '   <BuildAction parallelizeBuildables = "YES" buildImplicitDependencies = "YES">\n      <PreActions>\n'
        + '         <ExecutionAction ActionType = "Xcode.IDEStandardExecutionActionsCore.ExecutionActionType.ShellScriptAction">\n'
        + `            <ActionContent title = "Hold" scriptText = "i=0; while [ -e ${hold} ] &amp;&amp; [ $i -lt 600 ]; do sleep 0.1; i=$((i+1)); done">\n            </ActionContent>\n`
        + '         </ExecutionAction>\n      </PreActions>\n      <BuildActionEntries>\n         <BuildActionEntry buildForTesting = "YES" buildForRunning = "YES">\n'
        + `            ${reference(PACKAGE)}\n         </BuildActionEntry>\n      </BuildActionEntries>\n   </BuildAction>\n</Scheme>\n`;
    workspace.write(`${SHARED}/ALibrary.xcscheme`, library);
    workspace.write(STALE_FILE, testing('NoSuchTests'));
    workspace.write(`${SHARED}/PackageChecks.xcscheme`, testing(TESTS));
    const stored = () => JSON.parse(fs.readFileSync(workspace.statePath, 'utf8'));
    const select = () => {
        const state = stored();
        state.buildTaskConfig = { ...state.buildTaskConfig, targetName: MAIN, schemeName: FIXTURE_SCHEME };
        fs.writeFileSync(workspace.statePath, JSON.stringify(state));
    };
    const viewsOf = (results) => results.flatMap((result) => events(result || {}, 'view')).map((event) => event.targets);
    const lastIn = (results) => viewsOf(results).pop() || [];
    const of = (view, name) => view.find((entry) => entry.name === name) || { sources: [], arguments: [] };
    const builds = (results) => results.flatMap(shells);
    const schemeOf = (line) => (/-scheme '([^']*)'/.exec(line) || [])[1];
    const schemesBuilt = (results) => builds(results).map(schemeOf);
    const packageBuilds = (results) => schemesBuilt(results).filter((scheme) => scheme !== FIXTURE_SCHEME);
    const lines = (results, regex) => results.flatMap((result) => (result.log || []).filter((line) => regex.test(line)));
    const typecheck = (list) => (Array.isArray(list) && list.length > 0
        ? spawnSync('xcrun', ['swiftc', '-typecheck', ...list], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 300000 })
        : { status: null, stderr: 'no arguments were served for the target' });
    const firstError = (checked) => (checked.status === 0 ? '' : `: ${(checked.stderr || '').split('\n').filter((line) => /error/.test(line)).slice(0, 1).join('').split(root).join('<workspace>').slice(0, 160)}`);
    const servedLine = (file, scheme) => `${pattern(file)} is served now, by ${scheme}`;
    const noneLine = (file) => `no scheme of the package ${PACKAGE} builds ${pattern(file)}`;
    const all = [];
    try {
        const plain = runSteps(workspace, [{ kind: 'activate', untilLog: "serves .* from VSXcode's build server", timeoutMs: 120000 }], { languageClient: { fullArguments: true } });
        all.push(...plain);
        select();
        const first = runSteps(workspace, [
            /*  0 */ { kind: 'activate', untilLog: 'for the scheme ALibrary, which builds the file in front', timeoutMs: 300000 },
            /*  1 */ { kind: 'wait', ms: 10, untilLog: ENDED, timeoutMs: 180000 },
            /*  2 */ { kind: 'wait', ms: 4000 },
            // The error put right, the file still in front.
            /*  3 */ { kind: 'fire', glob: '**/*', event: 'change', relative: LIBRARY_FILE, write: { relative: LIBRARY_FILE, contents: greeter },
                untilLog: servedLine(TEST_FILE, 'PackageChecks'), timeoutMs: 300000 },
            /*  4 */ { kind: 'wait', ms: 3000 },
            // The library's file in front, a function added and saved, and SourceKit-LSP's request about the library's target.
            /*  5 */ { kind: 'front', file: LIBRARY_FILE, quietMs: 500 },
            /*  6 */ { kind: 'fire', glob: '**/*', event: 'change', relative: LIBRARY_FILE,
                write: { relative: LIBRARY_FILE, contents: `${greeter}\nextension PackageGreeter {\n    public func loud() -> String { "LOUD" }\n}\n` }, quietMs: 1000 },
            /*  7 */ { kind: 'prepare', targets: [LIBRARY_TARGET], untilLog: 'for the scheme PackageChecks, which builds the file in front', timeoutMs: 60000 },
            /*  8 */ { kind: 'wait', ms: 10, untilLog: ENDED, timeoutMs: 180000 },
            // A file no target holds passed by, then the main target's file, whose scheme is built for the save.
            /*  9 */ { kind: 'front', file: STRAY, quietMs: 100 },
            /* 10 */ { kind: 'front', file: USES, untilLog: ENDED, timeoutMs: 180000 },
            /* 11 */ { kind: 'front', file: STRAY, untilLog: noneLine(STRAY), timeoutMs: 300000 },
            /* 12 */ { kind: 'front', file: STRAY_2, untilLog: noneLine(STRAY_2), timeoutMs: 60000 },
            /* 13 */ { kind: 'front', file: USES, quietMs: 3500 },
            /* 14 */ { kind: 'front', file: STRAY, quietMs: 3500 },
            // The user's own scheme file changed: the drops forgotten, the outputs older; a save while ALibrary is held.
            /* 15 */ { kind: 'file', write: hold, contents: '' },
            /* 16 */ { kind: 'fire', glob: '**/*', event: 'change', relative: STALE_FILE, write: { relative: STALE_FILE, contents: `${testing('NoSuchTests')}<!-- edited -->\n` },
                untilLog: 'for the scheme ALibrary, which builds the file in front', timeoutMs: 60000 },
            /* 17 */ { kind: 'fire', glob: '**/*', event: 'change', relative: STRAY, write: { relative: STRAY, contents: 'struct Tool {}\n// saved\n' }, quietMs: 1000 },
            /* 18 */ { kind: 'file', remove: hold, untilLog: noneLine(STRAY), timeoutMs: 300000 },
            /* 19 */ { kind: 'deactivate' }
        ], { timeoutMs: 1800000, languageClient: { prepareAtStart: 1, activeDocument: TEST_FILE, fullArguments: true } });
        all.push(...first);
        noCrash(first, "a package's own schemes");
        const openBuilds = schemesBuilt(first.slice(0, 2));
        report(openBuilds[0] === FIXTURE_SCHEME && openBuilds.slice(1).every((scheme) => scheme === 'ALibrary') && openBuilds.length === 2
            && lines(first.slice(0, 2), /background build ended: exit 65/).length === 2,
            "nothing built, the test file in front: the selected scheme is built first, then ALibrary, which fails on the library's error", openBuilds.join(' | '));
        report(builds(first.slice(2, 3)).length === 0, 'after a failed candidate, nothing more is built while nothing changes', `${builds(first.slice(2, 3)).length} build(s)`);
        const afterFix = packageBuilds(first.slice(3, 5));
        report(same(afterFix, ['ALibrary', 'AStale', 'PackageChecks']), 'the error put right: ALibrary is built again and dropped, AStale is refused and dropped, PackageChecks is built', afterFix.join(' | '));
        report(lines(first.slice(3, 5), /ALibrary left .* unserved/).length === 1 && lines(first.slice(3, 5), /AStale left .* unserved/).length === 1
            && lines(first.slice(3, 5), new RegExp(servedLine(TEST_FILE, 'PackageChecks'))).length === 1,
            'the two drops and the served line are each said once');
        const served = of(lastIn(first.slice(0, 5)), SERVED_AS);
        const checked = typecheck(served.arguments);
        report(served.sources.some((file) => file.endsWith(TEST_FILE)) && checked.status === 0,
            `the model serves the test file under ${SERVED_AS}, and its served arguments type-check`, `${served.sources.length} source(s)${firstError(checked)}`);
        report(lines(first, /compile nothing/).length === 0, "no line says that a scheme's builds compile nothing (the refusal is not told to the modules' maker)");
        report(packageBuilds(first.slice(6, 9)).length === 1 && packageBuilds(first.slice(6, 9))[0] === 'PackageChecks',
            "the library's file in front, a save and a request about the library's target: PackageChecks is built", packageBuilds(first.slice(6, 9)).join(' | '));
        report(packageBuilds(first.slice(9, 11)).length === 0, 'a file no target holds passed by within the dwell: no package scheme built');
        const forStray = packageBuilds(first.slice(11, 12));
        report(same(forStray, ['ALibrary', 'AStale']) && lines(first.slice(11, 12), /PackageChecks left .* unserved/).length === 1 && lines(first.slice(11, 12), new RegExp(noneLine(STRAY))).length === 1,
            'left in front: ALibrary and AStale built again (the save made them older), PackageChecks, current, judged with no build, then one line', forStray.join(' | '));
        report(builds(first.slice(12, 13)).length === 0 && lines(first.slice(12, 13), new RegExp(noneLine(STRAY_2))).length === 1,
            'the second such file with nothing changed: every candidate judged at once, nothing built, its own line', `${builds(first.slice(12, 13)).length} build(s)`);
        report(builds(first.slice(13, 15)).length === 0 && lines(first.slice(13, 15), new RegExp(noneLine(STRAY))).length === 0,
            'the first file in front again after the main target\'s file: nothing built, no second line');
        const held = packageBuilds(first.slice(16, 19));
        report(same(held, ['ALibrary', 'ALibrary', 'AStale', 'PackageChecks']) && lines(first.slice(16, 19), new RegExp(noneLine(STRAY))).length === 1,
            "the user's own scheme file changed: each candidate built again; the file saved while ALibrary's build waits brings ALibrary once more after it, with no other file in front",
            held.join(' | '));
        // The function added to the library, used by the test file: what the server answered for the test target type-checks.
        workspace.write(TEST_FILE, testFile('GreeterTests', 'XCTAssertEqual(PackageGreeter().loud(), "LOUD")'));
        const loud = typecheck(of(lastIn(first), SERVED_AS).arguments);
        report(loud.status === 0, "the test file using the function added to the library type-checks with the served arguments", firstError(loud) || 'clean');

        // A second window: a new test file, a second test target with a scheme that names its folder; the Mac, and back.
        const simulatorName = stored().buildTaskConfig?.simulatorDevice;
        workspace.write(`${PACKAGE}/Package.swift`, manifest(true));
        workspace.write(NEW_TESTS, testFile('NewTests', '_ = PackageGreeter()'));
        workspace.write(MORE_TESTS, testFile('MoreTests', 'XCTAssertEqual(PackageWords.hello, "hello ")'));
        workspace.write(`${SHARED}/ZMore.xcscheme`, testing('MoreChecks'));
        const second = runSteps(workspace, [
            /*  0 */ { kind: 'activate', untilLog: servedLine(NEW_TESTS, 'PackageChecks'), timeoutMs: 300000 },
            /*  1 */ { kind: 'command', id: 'vsxcode.sidebar.selectSimulator', inputs: ['My Mac'], untilLog: 'is no longer built for the file in front', timeoutMs: 60000 },
            /*  2 */ { kind: 'prepare', targets: [MAIN], untilLog: ENDED, timeoutMs: 300000 },
            /*  3 */ { kind: 'wait', ms: 10, untilLog: servedLine(NEW_TESTS, 'PackageChecks'), timeoutMs: 300000 },
            /*  4 */ { kind: 'front', file: MORE_TESTS, untilLog: servedLine(MORE_TESTS, 'ZMore'), timeoutMs: 300000 },
            /*  5 */ { kind: 'front', file: TEST_FILE, quietMs: 1000 },
            /*  6 */ { kind: 'command', id: 'vsxcode.sidebar.selectSimulator', inputs: [simulatorName], untilLog: 'is no longer built for the file in front', timeoutMs: 60000 },
            /*  7 */ { kind: 'front', file: LIBRARY_FILE, quietMs: 500 },
            /*  8 */ { kind: 'fire', glob: '**/*', event: 'change', relative: LIBRARY_FILE,
                write: { relative: LIBRARY_FILE, contents: `${greeter}\nextension PackageGreeter {\n    public func loud() -> String { "LOUD" }\n    public func quiet() -> String { "quiet" }\n}\n` }, quietMs: 1000 },
            /*  9 */ { kind: 'prepare', targets: [LIBRARY_TARGET], untilLog: 'background build started', timeoutMs: 60000 },
            /* 10 */ { kind: 'wait', ms: 10, untilLog: ENDED, timeoutMs: 180000 },
            /* 11 */ { kind: 'front', file: MORE_TESTS, untilLog: servedLine(MORE_TESTS, 'ZMore'), timeoutMs: 300000 },
            /* 12 */ { kind: 'deactivate' }
        ], { timeoutMs: 1800000, languageClient: { prepareAtStart: 1, activeDocument: NEW_TESTS, fullArguments: true } });
        all.push(...second);
        noCrash(second, "a package's own schemes, a second window");
        report(of(lastIn(second.slice(0, 1)), SERVED_AS).sources.some((file) => file.endsWith(NEW_TESTS)) && packageBuilds(second.slice(0, 1)).includes('PackageChecks'),
            'a second window, a new test file in front: its candidates are taken and PackageChecks serves it', packageBuilds(second.slice(0, 1)).join(' | '));
        const afterPick = builds(second.slice(1, 4));
        // Answered when that build ends, which can be recorded with the step after the one that waits for its end.
        const answered = second.slice(2, 4).flatMap((result) => events(result || {}, 'prepare answered')).filter((event) => same(event.names, [MAIN]));
        report(afterPick.length > 0 && schemeOf(afterPick[0]) === FIXTURE_SCHEME && afterPick[0].includes(`-destination 'platform=macOS'`)
            && answered.length === 1 && answered[0].ms > 1000,
            "My Mac picked with PackageChecks the front: the front is let go, the selected scheme is built for the Mac first, and a request about its target waits for it",
            `${afterPick.map((line) => `${schemeOf(line)} ${(/-destination '([^']*)'/.exec(line) || [])[1]}`.replace(/id=[0-9A-Fa-f-]{36}/, 'id=<simulator>')).join(' | ')}; ${(answered[0] || {}).ms} ms`);
        const macServed = of(lastIn(second.slice(0, 4)), SERVED_AS);
        report(afterPick.slice(1).some((line) => schemeOf(line) === 'PackageChecks' && line.includes(`-destination 'platform=macOS'`)) && macServed.sources.some((file) => file.endsWith(NEW_TESTS))
            && macServed.arguments.some((argument) => /-apple-macos/.test(argument)),
            "after it, the new test file, unserved for the Mac, brings PackageChecks built for the Mac, which serves it with the Mac's arguments");
        report(packageBuilds(second.slice(4, 5)).length === 1 && packageBuilds(second.slice(4, 5))[0] === 'ZMore' && lines(second.slice(4, 5), /left .*MoreTests\.swift unserved/).length === 0,
            "the second test target's file: ZMore, which names a folder on the file's path, is taken first and built for the Mac, no candidate dropped before it", packageBuilds(second.slice(4, 5)).join(' | '));
        const afterBack = builds(second.slice(6, 11));
        report(lines(second.slice(6, 7), /is no longer built for the file in front: another destination is selected/).length === 1
            && afterBack.length > 0 && afterBack.every((line) => schemeOf(line) === FIXTURE_SCHEME && !line.includes('platform=macOS')),
            "the simulator picked again with ZMore the front and a served file in front: the front is let go, and the library's save is built by the selected scheme for the simulator",
            afterBack.map(schemeOf).join(' | '));
        const moreBack = of(lastIn(second), MORE_AS);
        report(packageBuilds(second.slice(11, 12)).includes('ZMore') && moreBack.sources.some((file) => file.endsWith(MORE_TESTS))
            && moreBack.arguments.some((argument) => /-apple-ios[0-9.]*-simulator/.test(argument)),
            "the second test target's file under the simulator, served from the Mac's build before: ZMore is built for the simulator, which serves it with the simulator's arguments",
            packageBuilds(second.slice(11, 12)).join(' | '));
        const left = written(all, [FIXTURE_PROJECT_FILE, `${PACKAGE}/Package.swift`, LIBRARY_FILE, TEST_FILE, NEW_TESTS, MORE_TESTS, STRAY, STRAY_2, `${PACKAGE}/.swiftpm`]);
        report(left.length === 0, 'nothing is written in the workspace but what the check wrote', left.join(', '));
    } finally {
        fs.rmSync(hold, { force: true });
    }
}

// ── A stored simulator that is gone ──

/** The available iOS simulators' identifiers, as simctl lists them. Never printed. */
function availableSimulatorIds() {
    const result = spawnSync('/usr/bin/xcrun', ['simctl', 'list', 'devices', 'available', '-j'], { encoding: 'utf8' });
    const found = new Set();
    if (result.status !== 0) { return found; }
    for (const [runtime, devices] of Object.entries(JSON.parse(result.stdout).devices)) {
        if (!/iOS/.test(runtime)) { continue; }
        for (const device of devices) {
            if (device.isAvailable) { found.add(device.udid); }
        }
    }
    return found;
}

function storedSimulatorGone() {
    console.log('a stored simulator that is gone');
    // An Xcode upgrade takes old systems' simulators along, and the selection stored for a workspace then names one
    // no build can use: xcodebuild looks for it for a minute and ends with exit 70. The identifier is one no simulator has.
    const GONE = '00000000-0000-4000-8000-00000000DEAD';
    const REPLACED = 'is not among the available ones';
    const ENDED = 'background build ended';
    const SCHEME = APP_SCHEME;
    const { workspace, root } = appWorkspace();
    const listed = availableSimulatorIds();
    const stored = () => (JSON.parse(fs.readFileSync(workspace.statePath, 'utf8')).buildTaskConfig || {});
    const storeGone = () => {
        const state = JSON.parse(fs.readFileSync(workspace.statePath, 'utf8'));
        state.buildTaskConfig = { ...state.buildTaskConfig, simulatorUdid: GONE };
        fs.writeFileSync(workspace.statePath, JSON.stringify(state));
    };
    // Simulators can carry custom names, and an identifier says nothing to a reader: neither is printed.
    const masked = (line) => (line || '').split(editorDerivedDataPath(root)).join('<folder>').replace(/id=[0-9A-Fa-f-]{36}/g, (match) => (match.includes(GONE) ? 'id=<the one that is gone>' : 'id=<an available one>'));
    const answers = (result) => events(result, 'prepare answered');
    const lines = (result, pattern) => (result.log || []).filter((line) => pattern.test(line));

    // A first window stores a selection. Nothing asks to prepare, so nothing is built. It is looked at once its
    // language support serves, which follows the selection: `xcodebuild -list` can take longer than a step's quiet time.
    let results = run(workspace, [{ kind: 'activate', untilLog: "serves .* from VSXcode's build server", timeoutMs: 120000 }]);
    noCrash(results, 'a first window');
    const chosen = stored();
    const stamp = editorBuildStampPath(root, SCHEME, 'simulator');
    report(chosen.destinationType === 'simulator' && listed.has(chosen.simulatorUdid) && shells(results[0]).length === 0 && !fs.existsSync(stamp) && lines(results[0], /is not among the available ones/).length === 0,
        'a first window selects an available simulator, replaces nothing and builds nothing', `${chosen.destinationType}, ${shells(results[0]).length} build(s), ${listed.size} simulator(s) listed`);

    // Nothing built: SourceKit-LSP asks to prepare as soon as it has started, which can be before the check of the selection has ended.
    storeGone();
    results = run(workspace, [{ kind: 'activate', untilLog: ENDED, timeoutMs: 300000 }], { prepareAtStart: 1, prepareOnNotice: true });
    noCrash(results, 'a stored simulator that is gone, nothing built');
    const [unbuilt] = results;
    const replaced = stored();
    report(replaced.simulatorUdid !== GONE && listed.has(replaced.simulatorUdid) && replaced.simulatorDevice === chosen.simulatorDevice && replaced.schemeName === chosen.schemeName
        && replaced.targetName === chosen.targetName && lines(unbuilt, /is not among the available ones/).length === 1,
        'the window selects an available simulator of the same name in its place, and its log says so once', `${lines(unbuilt, /is not among the available ones/).length} line(s)`);
    const first = shells(unbuilt);
    report(first.length === 1 && !first[0].includes(GONE) && first[0].includes(`-destination 'id=${replaced.simulatorUdid}'`),
        "with nothing built, no build of the editor's names the simulator that is gone: the one build is for the one selected in its place", first.map((line) => masked(line).slice(0, 200)).join(' | '));
    const built = (unbuilt.log || []).map((line) => /background build ended: exit 0 after ([\d.]+) s/.exec(line)).find(Boolean);
    report(built !== undefined && answers(unbuilt).length >= 1 && answers(unbuilt)[0].ms >= Number(built[1]) * 1000 - 500 && lines(unbuilt, /background build ended: exit (?!0 )/).length === 0
        && fs.existsSync(stamp),
        'that build ends with exit 0 and leaves its stamp, and the request that waited for it is answered then', `the build took ${built ? built[1] : '?'} s, the request ${answers(unbuilt)[0] ? answers(unbuilt)[0].ms : '?'} ms`);

    // With the stamp of that build: the request is answered at once, and the build owed beside it is the one that must not name the simulator.
    storeGone();
    results = run(workspace, [{ kind: 'activate', untilLog: ENDED, timeoutMs: 300000 }], { prepareAtStart: 1, prepareOnNotice: true });
    noCrash(results, 'a stored simulator that is gone, with a stamp');
    const [stamped] = results;
    const again = stored();
    const second = shells(stamped);
    report(again.simulatorUdid !== GONE && listed.has(again.simulatorUdid) && lines(stamped, /is not among the available ones/).length === 1
        && answers(stamped).length >= 1 && (answers(stamped)[0].ms || 0) < 1000,
        'with a stamp the simulator is replaced as well, and the request is answered at once', `${(answers(stamped)[0] || {}).ms} ms`);
    report(second.length === 1 && !second[0].includes(GONE) && second[0].includes(`-destination 'id=${again.simulatorUdid}'`)
        && lines(stamped, /background build started/).length === 1 && lines(stamped, /background build ended: exit 0 after/).length === 1,
        'one build follows, for the simulator selected in its place, and ends with exit 0', second.map((line) => masked(line).slice(0, 200)).join(' | '));
    // The stand-in asks to prepare at every notice, as SourceKit-LSP does: were the output not current after that build, another would follow.
    report(lines(stamped, /open files asked to look at the build output again/).length === 1 && answers(stamped).length >= 2 && second.length === 1,
        'open files are asked to look again once, and the request that brings finds the output current: no second build', `${answers(stamped).length} request(s) answered, ${second.length} build(s)`);
}

function packageMode() {
    console.log('package mode');
    const workspace = makeWorkspace();
    workspace.write(`${MODEL}/Model.xcdatamodel/contents`, model(['Item']));
    // A manifest VSXcode generated some time ago: by its marker line the workspace is in package mode.
    workspace.write('Package.swift', '// swift-tools-version: 5.9\n// Managed by VSXcode — changes will be overwritten\n\nimport PackageDescription\n\nlet package = Package(name: "SyncApp")\n');
    const [open] = runSteps(workspace, [{ kind: 'activate' }]);
    noCrash([open], 'package mode');
    let manifest = '';
    try { manifest = fs.readFileSync(path.join(workspace.root, 'Package.swift'), 'utf8'); } catch { /* reported below */ }
    const flags = /\.unsafeFlags\(\[([^\]]*)\]\)/.exec(manifest);
    report(flags !== null && CLASSES.every((entry) => flags[1].includes(`/SyncApp/${entry.slice('generated:'.length)}"`)),
        'a model with generated classes reaches Package.swift as before', flags ? `${flags[1].split(',').length} file(s)` : 'no .unsafeFlags entry');
    const named = (open.log || []).filter((line) => line.includes('[language]'));
    report(events(open).length === 0 && named.length === 1 && named[0].includes(`${FILE_BASED}: the workspace root holds VSXcode's Package.swift`),
        'and nothing of the in-memory mode runs: the log names the mode and its reason, and no more', named.map((line) => line.replace(/^\[[^\]]*\] /, '')).join(' | '));
}

// ── The editor's folders of workspaces no longer opened ──────────────────────────────

const homes = [];
function unusedTrees() {
    console.log("the editor's folders of workspaces no longer opened");
    // A home of its own for these windows: the folders looked at are then the check's, not the user's.
    const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vsxcode-language-support-home-')));
    homes.push(home);
    const DAY = 24 * 60 * 60 * 1000;
    const index = path.join(home, 'Library', 'Developer', 'VSCode', 'Index');
    const classes = path.join(home, 'Library', 'Developer', 'VSCode', 'DerivedSources');
    const derived = path.join(home, 'Library', 'Developer', 'VSCode', 'DerivedData');
    const runs = path.join(home, 'Library', 'Developer', 'VSCode', 'Runs');
    const underHome = { languageClient: {}, environment: { HOME: home } };
    // A process that has ended.
    const ended = spawnSync(process.execPath, ['-e', '']).pid;
    const dated = (file, days) => { const then = new Date(Date.now() - days * DAY); fs.utimesSync(file, then, then); };
    /** A tree for a workspace of that name, which exists nowhere and is never looked at, its marker `days` old. */
    const plant = (under, workspaceName, { days = 31, pid, marker = 'valid', as } = {}) => {
        const workspacePath = path.join(home, 'nowhere', workspaceName);
        const tree = path.join(under, as || workspaceKey(workspacePath));
        fs.mkdirSync(path.join(tree, 'inside'), { recursive: true });
        fs.writeFileSync(path.join(tree, 'inside', 'file'), 'x');
        if (marker !== 'none') {
            const file = path.join(tree, 'workspace.json');
            fs.writeFileSync(file, marker === 'broken' ? '{ not json' : JSON.stringify({ workspacePath, ...(pid ? { pid } : {}) }));
            dated(file, days);
        }
        return tree;
    };
    const goes = [
        ['31 days old with no process recorded, under Index', plant(index, 'OldOne')],
        ['31 days old with no process recorded, under DerivedSources', plant(classes, 'OldOne')],
        ['31 days old with no process recorded, under DerivedData', plant(derived, 'OldOne')],
        ['31 days old with no process recorded, under Runs', plant(runs, 'OldOne')],
        ['31 days old, written by a process that has ended', plant(index, 'Ended', { pid: ended })]
    ];
    const stays = [
        ['31 days old whose writer still runs', plant(index, 'Running', { pid: process.pid })],
        ['29 days old', plant(index, 'Recent', { days: 29 })],
        ['without a marker', plant(index, 'Unmarked', { marker: 'none' })],
        ['unmarked legacy scheme folder under DerivedData', plant(derived, 'LegacyApp', { marker: 'none', as: 'LegacyApp' })],
        ['whose marker does not parse', plant(index, 'Broken', { marker: 'broken' })],
        ["named otherwise than its marker's workspace", plant(index, 'Misnamed', { as: 'Other-000000000000' })]
    ];
    // A link under the base to a folder elsewhere with an old marker: neither goes.
    const linked = plant(path.join(home, 'elsewhere'), 'Linked');
    fs.symlinkSync(linked, path.join(index, path.basename(linked)));
    stays.push(['a link under the base points at', linked]);
    const leftover = path.join(index, 'Left-000000000000.gone');
    fs.mkdirSync(path.join(leftover, 'inside'), { recursive: true });

    const workspace = makeWorkspace();
    const laterWorkspace = path.join(home, 'nowhere', 'Later');
    const later = path.join(index, workspaceKey(laterWorkspace));
    const [open, , restarted] = runSteps(workspace, [
        { kind: 'activate', untilLog: '\\[workspace-trees\\] removed' },
        // Planted once the first pass is over: a second pass would take it.
        { kind: 'file', write: path.join(later, 'workspace.json'), contents: JSON.stringify({ workspacePath: laterWorkspace }), daysAgo: 31 },
        { kind: 'command', id: 'vsxcode.restartLanguageServer' }
    ], underHome);
    noCrash([open, restarted], 'unused trees');
    for (const [what, tree] of goes) {
        report(!fs.existsSync(tree), `a tree ${what} is removed`);
    }
    for (const [what, tree] of stays) {
        report(fs.existsSync(path.join(tree, 'inside', 'file')), `a tree ${what} stays`);
    }
    report(fs.lstatSync(path.join(index, path.basename(linked))).isSymbolicLink(), 'and so does the link');
    report(!fs.existsSync(leftover), 'a folder that a pass left behind is removed');
    const said = (open.log || []).filter((line) => line.includes('[workspace-trees]'));
    const uniqueGone = [...new Set(goes.map(([, tree]) => path.basename(tree)))];
    report(
        said.length === 1
            && /removed 5 unused tree\(s\) for 2 workspace\(s\)/.test(said[0])
            && uniqueGone.every((key) => said[0].split(key).length - 1 === 1),
        'the log reports 5 unused trees across 2 unique workspaces, naming each workspace once',
        said.map((line) => line.replace(/^\[[^\]]*\] /, '').slice(0, 120)).join(' | ')
    );
    let ownMarker = {};
    try { ownMarker = JSON.parse(fs.readFileSync(path.join(index, workspaceKey(workspace.root), 'workspace.json'), 'utf8')); } catch { /* reported below */ }
    report(ownMarker.workspacePath === workspace.root && Number.isInteger(ownMarker.pid) && ownMarker.pid > 0 && ownMarker.pid !== process.pid,
        "the window's own tree stays, and its marker holds the window's process");
    report(events(restarted, 'started').length === 1 && fs.existsSync(later) && (restarted.log || []).every((line) => !line.includes('[workspace-trees]')),
        'a second start in the same window makes no second pass', `${events(restarted, 'started').length} start(s)`);

    // Package mode starts no language support of VSXcode's, and so makes no pass.
    const packaged = makeWorkspace();
    packaged.write('Package.swift', '// swift-tools-version: 5.9\n// Managed by VSXcode — changes will be overwritten\n\nimport PackageDescription\n\nlet package = Package(name: "SyncApp")\n');
    const idle = plant(index, 'SeenFromPackageMode');
    const [inPackageMode] = runSteps(packaged, [{ kind: 'activate' }], { environment: { HOME: home } });
    noCrash([inPackageMode], 'unused trees, package mode');
    report(fs.existsSync(idle) && (inPackageMode.log || []).every((line) => !line.includes('[workspace-trees]')), 'a window in package mode removes nothing');

    // The Core Data tree's marker is the tree's last use: written at every start, also when no model changed and momc does not run.
    const withModel = makeWorkspace();
    withModel.write(`${MODEL}/Model.xcdatamodel/contents`, model(['Item']));
    const tree = path.join(classes, workspaceKey(withModel.root));
    const marker = path.join(tree, 'workspace.json');
    const generatedFile = path.join(tree, 'SyncApp', 'Item+CoreDataClass.swift');
    const [first] = runSteps(withModel, [{ kind: 'activate' }], underHome);
    let generatedAt;
    try { generatedAt = fs.statSync(generatedFile).mtimeMs; } catch { generatedAt = undefined; }
    report(generatedAt !== undefined && fs.existsSync(marker), 'a first window generates the classes of its model under the temp home');
    if (generatedAt !== undefined && fs.existsSync(marker)) {
        fs.writeFileSync(marker, JSON.stringify({ workspacePath: withModel.root, pid: ended }));
        dated(marker, 31);
        const [again] = runSteps(withModel, [{ kind: 'activate' }], underHome);
        noCrash([first, again], 'unused trees, the Core Data marker');
        let rewritten = {};
        try { rewritten = JSON.parse(fs.readFileSync(marker, 'utf8')); } catch { /* reported below */ }
        const ageMs = Date.now() - fs.statSync(marker).mtimeMs;
        report(fs.statSync(generatedFile).mtimeMs === generatedAt && ageMs < 10 * 60 * 1000 && Number.isInteger(rewritten.pid) && rewritten.pid !== ended,
            "a later window writes its Core Data tree's marker anew, with its own process, though its classes still stand and momc does not run",
            `the marker is ${(ageMs / DAY).toFixed(1)} day(s) old`);
    }

    // Opening a workspace in either mode refreshes existing 31-day-old DerivedData and Runs markers without building.
    for (const [modeLabel, isPackage] of [['in-memory mode', false], ['package mode', true]]) {
        const ws = makeWorkspace();
        if (isPackage) {
            ws.write('Package.swift', '// swift-tools-version: 5.9\n// Managed by VSXcode — changes will be overwritten\n\nimport PackageDescription\n\nlet package = Package(name: "SyncApp")\n');
        }
        const ddTree = path.join(derived, workspaceKey(ws.root));
        const ddMarker = path.join(ddTree, 'workspace.json');
        fs.mkdirSync(path.join(ddTree, 'SyncApp'), { recursive: true });
        fs.writeFileSync(ddMarker, JSON.stringify({ workspacePath: ws.root, pid: ended }));
        dated(ddMarker, 31);
        const runsTree = path.join(runs, workspaceKey(ws.root));
        const runsMarker = path.join(runsTree, 'workspace.json');
        fs.mkdirSync(runsTree, { recursive: true });
        fs.writeFileSync(runsMarker, JSON.stringify({ workspacePath: ws.root, pid: ended }));
        dated(runsMarker, 31);
        const [reopened] = runSteps(ws, [{ kind: 'activate' }], isPackage ? { environment: { HOME: home } } : underHome);
        noCrash([reopened], `unused trees, DerivedData and Runs marker refresh (${modeLabel})`);
        let refreshedMarker = {};
        try { refreshedMarker = JSON.parse(fs.readFileSync(ddMarker, 'utf8')); } catch { /* reported below */ }
        const ageMs = Date.now() - fs.statSync(ddMarker).mtimeMs;
        report(ageMs < 10 * 60 * 1000 && refreshedMarker.workspacePath === ws.root && Number.isInteger(refreshedMarker.pid) && refreshedMarker.pid !== ended,
            `opening a workspace in ${modeLabel} refreshes a 31-day-old DerivedData marker without running a build`,
            `the marker is ${(ageMs / DAY).toFixed(1)} day(s) old`);
        let refreshedRunsMarker = {};
        try { refreshedRunsMarker = JSON.parse(fs.readFileSync(runsMarker, 'utf8')); } catch { /* reported below */ }
        const runsAgeMs = Date.now() - fs.statSync(runsMarker).mtimeMs;
        report(runsAgeMs < 10 * 60 * 1000 && refreshedRunsMarker.workspacePath === ws.root && Number.isInteger(refreshedRunsMarker.pid) && refreshedRunsMarker.pid !== ended,
            `opening a workspace in ${modeLabel} refreshes a 31-day-old Runs marker without running a build`,
            `the marker is ${(runsAgeMs / DAY).toFixed(1)} day(s) old`);
    }

    // SwiftPM-kept workspaces also refresh existing DerivedData and Runs markers without writing inside the workspace or creating missing dirs.
    const makeSwiftPMWorkspace = () => {
        const spmRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vsxcode-language-support-')));
        const spmWs = { root: spmRoot, statePath: path.join(spmRoot, '..', `${path.basename(spmRoot)}-state.json`) };
        workspaces.push(spmWs);
        fs.mkdirSync(path.join(spmRoot, 'SampleKit.xcodeproj'), { recursive: true });
        fs.mkdirSync(path.join(spmRoot, 'Sources', 'SampleKit'), { recursive: true });
        fs.writeFileSync(path.join(spmRoot, 'SampleKit.xcodeproj', 'project.xcproj'),
            fs.readFileSync(path.join(__dirname, 'fixtures', 'xcproj', 'generated-ids.xcproj.txt'), 'utf8'));
        fs.writeFileSync(path.join(spmRoot, 'Sources', 'SampleKit', 'SampleKit.swift'), 'public struct SampleKit {}\n');
        fs.writeFileSync(path.join(spmRoot, 'Package.swift'),
            '// swift-tools-version:5.9\nimport PackageDescription\n\nlet package = Package(name: "SampleKit", targets: [.target(name: "SampleKit")])\n');
        fs.writeFileSync(spmWs.statePath, JSON.stringify({ swiftPMProjectChoices: { 'SampleKit.xcodeproj': 'keep' } }));
        return spmWs;
    };
    const spmWs = makeSwiftPMWorkspace();
    const spmDdTree = path.join(derived, workspaceKey(spmWs.root));
    const spmDdMarker = path.join(spmDdTree, 'workspace.json');
    fs.mkdirSync(path.join(spmDdTree, 'SampleKit'), { recursive: true });
    fs.writeFileSync(spmDdMarker, JSON.stringify({ workspacePath: spmWs.root, pid: ended }));
    dated(spmDdMarker, 31);
    const spmRunsTree = path.join(runs, workspaceKey(spmWs.root));
    const spmRunsMarker = path.join(spmRunsTree, 'workspace.json');
    fs.mkdirSync(spmRunsTree, { recursive: true });
    fs.writeFileSync(spmRunsMarker, JSON.stringify({ workspacePath: spmWs.root, pid: ended }));
    dated(spmRunsMarker, 31);
    const [spmReopened] = runSteps(spmWs, [{ kind: 'activate' }], underHome);
    noCrash([spmReopened], 'unused trees, SwiftPM-kept marker refresh');
    let spmDdAfter = {};
    try { spmDdAfter = JSON.parse(fs.readFileSync(spmDdMarker, 'utf8')); } catch { /* reported below */ }
    let spmRunsAfter = {};
    try { spmRunsAfter = JSON.parse(fs.readFileSync(spmRunsMarker, 'utf8')); } catch { /* reported below */ }
    const spmDdAgeMs = Date.now() - fs.statSync(spmDdMarker).mtimeMs;
    const spmRunsAgeMs = Date.now() - fs.statSync(spmRunsMarker).mtimeMs;
    report(
        spmDdAgeMs < 10 * 60 * 1000 && spmDdAfter.workspacePath === spmWs.root && Number.isInteger(spmDdAfter.pid) && spmDdAfter.pid !== ended
            && spmRunsAgeMs < 10 * 60 * 1000 && spmRunsAfter.workspacePath === spmWs.root && Number.isInteger(spmRunsAfter.pid) && spmRunsAfter.pid !== ended
            && written([spmReopened], []).length === 0,
        'opening a SwiftPM-kept workspace refreshes existing 31-day-old DerivedData and Runs markers without writing inside the workspace',
        `ddAge=${(spmDdAgeMs / DAY).toFixed(1)}d, runsAge=${(spmRunsAgeMs / DAY).toFixed(1)}d, written=${written([spmReopened], []).join(', ')}`
    );
    const spmCleanWs = makeSwiftPMWorkspace();
    const [spmCleanOpen] = runSteps(spmCleanWs, [{ kind: 'activate' }], underHome);
    noCrash([spmCleanOpen], 'unused trees, SwiftPM-kept without existing dirs');
    report(
        !fs.existsSync(path.join(derived, workspaceKey(spmCleanWs.root)))
            && !fs.existsSync(path.join(runs, workspaceKey(spmCleanWs.root)))
            && written([spmCleanOpen], []).length === 0,
        'opening a SwiftPM-kept workspace without existing DerivedData or Runs dirs creates neither directory'
    );
}

function main() {
    try {
        clientLife();
        goneFolders();
        activation();
        whileStarting();
        selection();
        configurationPick();
        filesOnDisk();
        projectFile();
        coreData();
        swiftExtensionExclusions();
        swiftExtensionServer();
        packageManifests();
        cleanDerivedData();
        editorBuilds();
        windowClose();
        startsAndEnds();
        schemeNotBuiltForTesting();
        generatedSources();
        modulesXcodeDidNotDeliver();
        editorBuildsForMacAndDevice();
        storedSimulatorGone();
        fileSeveralTargetsHold();
        testingView();
        schemeInFront();
        packageTests();
        packageMode();
        unusedTrees();
    } finally {
        for (const home of homes) { fs.rmSync(home, { recursive: true, force: true }); }
        for (const workspace of workspaces) {
            // What the temp workspaces got outside themselves.
            fs.rmSync(indexPathForWorkspace(workspace.root), { recursive: true, force: true });
            fs.rmSync(derivedSourcesPathForWorkspace(workspace.root), { recursive: true, force: true });
            fs.rmSync(derivedDataWorkspacePath(workspace.root), { recursive: true, force: true });
            fs.rmSync(runsPathForWorkspace(workspace.root), { recursive: true, force: true });
            if (failures === 0) {
                fs.rmSync(workspace.root, { recursive: true, force: true });
                fs.rmSync(workspace.statePath, { force: true });
            }
        }
    }
    if (removedUnderTheRealHome > 0) {
        console.log(`\n  NOTE  ${removedUnderTheRealHome} of the editor's folders under the real home, of workspaces not opened for 30 days, were removed by the windows of this check, as any window removes them.`);
    }
    if (failures > 0) {
        console.log(`        workspaces kept in ${os.tmpdir()} (vsxcode-language-support-*)`);
        console.log(`\n${failures} language support failure(s).`);
        process.exit(1);
    }
    console.log('\nLanguage support OK.');
}

main();
