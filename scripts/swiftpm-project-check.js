#!/usr/bin/env node
/**
 * SwiftPM-generated project check.
 *
 * Runs the compiled extension's activate() in plain Node against a stubbed `vscode`, on temp workspaces, and records
 * what the extension does: dialogs, QuickPicks, setting and state updates, watchers and their disposal, and every file
 * in the workspace. A project with SwiftPM's `OBJ_n` ids must get the modal choice before VSXcode changes anything, each
 * answer must do exactly what the dialog says, and an ordinary project must behave as before.
 *
 * Each activation runs in its own child process (scripts/lib/extension-harness.js), so module state never carries over;
 * workspace state persists between them in a JSON file. Activation runs real tools (xcodebuild -list, simctl), so a
 * full Xcode is required.
 *
 * Opening a workspace adds nothing to its project: on test:file-sync's project with a Swift file and a Core Data model
 * its target folders hold and it doesn't list, the open leaves the project file as it is, and the Sync Project Files
 * command then adds both and says so. The build-graph fixture's open, whose Core Data model lies outside every folder
 * named after a target, leaves its project file byte for byte as it was too.
 *
 * Projects in Xcode's JSON format (project.xcproj) get the same choice, listing and backing up project.xcproj. The
 * extension's own handling of the project file is checked through the same activation: a setting command writes only a
 * changed text, which xcprojformatter leaves as it is; a project file appearing in a package checkout, or the workspace
 * project's own file saved atomically, changes nothing; a second definition file in the bundle is reported once, in
 * Xcode's words, after a re-check; and the switch to the JSON file refreshes once. These need Xcode 27.2 or later.
 *
 * The Swift extension is optional. Without it (not installed, or disabled: VS Code gives the same for both) package
 * mode still generates Package.swift, writes none of the settings that are the Swift extension's own, and says once
 * per window that the editor's language support comes from that extension, with its page to install or enable it
 * from; "Don't Show Again" is remembered across activations; when the extension appears while the window is open the
 * settings are written, once, and not at all in a workspace kept as a SwiftPM package.
 *
 * In package mode a Package.swift without VSXcode's marker line is kept: what would generate or configure unasked (the
 * folder opening, a project-file or model change, a device pick, the wizard, the Swift extension appearing) leaves
 * the manifest byte for byte and writes no settings; the log says so once per window and a notice once per
 * workspace, whose button runs the Generate command; declined at the difference that command writes nothing, accepted
 * it writes the settings after the question and before the manifest. A SwiftPM-generated project used fully is not
 * kept: its own dialog named the manifest and backed it up.
 *
 * The generated manifest holds only settings SwiftPM accepts: for a project with a definition that has a value,
 * references among its conditions and flags (a nested one among them) and header search paths in quotes, under
 * `$(SRCROOT)`, under the SDK and under a setting defined nowhere, `swift package dump-package` must accept what
 * package mode generates.
 *
 * A local package the project lists as a plain folder is declared by its path and its products are tied to it, a
 * local package is named by its folder whatever path its reference spells, and a product no listed folder offers is
 * left out: `swift package describe` must accept what package mode generates for each.
 *
 * Package mode also undoes what the in-memory mode wrote: the entries with which VSXcode kept the Swift extension off
 * the workspace's packages (`swift.excludePathsFromActivation`, remembered in workspace state) go after the
 * destination's arguments, and the restart follows the arguments alone; an entry VSXcode did not write is left; one
 * the user changed is theirs and is forgotten; a removal VS Code refuses keeps the memory; over a Package.swift of the
 * user's own, where no settings pass runs, the entries go at activation.
 *
 * A stored simulator that the selected Xcode no longer lists as available (an Xcode upgrade takes old systems'
 * simulators along) is replaced when the workspace opens, in both modes: by one of the same name, else an iPhone;
 * the project, target and scheme stay, the log says so once, and a stored My Mac or physical device is left alone.
 *
 * The Testing view in package mode, on the storyboard fixture's two test targets: resolved as the window opens, it
 * lists the scan's tree under each target, and the log says the tests come from a scan. On a copy of the background-build
 * fixture, whose tests the scan doesn't find, a run of the target answered with a recorded run's console lines and
 * result stream creates every test the stream reports under the target, its suites and classes, with their states.
 *
 * Usage: npm run test:swiftpm-project [-- <part of a scenario's name> …]
 */
// What this check covers, in full (moved from CLAUDE.md):
// `npm run test:swiftpm-project` — Run the compiled extension's `activate()` in plain Node against a stubbed `vscode`
// (the harness in `scripts/lib/extension-harness.js`, one child process per activation, shared with
// `test:language-support`), on temp workspaces, to check the SwiftPM-generated project prompt and the mode a workspace
// gets. The harness always puts its stand-in in place of the client library, so no scenario starts a real
// SourceKit-LSP. The scenarios about package mode run with `scripts/lib/xcrun-shim.js` first on the child's `PATH`, an
// `xcrun` that finds no `sourcekit-lsp`, so the rule gives package mode by the toolchain, as on an older Xcode; the
// others run in the mode the rule gives their folder. A project with SwiftPM's `OBJ_n` ids gets a modal choice before
// VSXcode changes anything: **Use VSXcode fully** backs up the files VSXcode would change and turns everything on;
// **Keep it a SwiftPM package** leaves the workspace untouched and is remembered; dismissing asks again on the next
// open. The Generate command offers the same choice, and an ordinary project behaves as before, including one created
// deeper in the tree after the folder opens; a SwiftPM-generated project in the JSON format lists and backs up
// `project.xcproj`. The same harness checks the extension's handling of the project file: a setting command writes only
// a changed text, which `xcprojformatter` leaves as it is; a bundle id formula (as Xcode 27's untitled app projects
// have) opens in the edit box as written, with the resolved id noted in its prompt; the selection's product name is the
// one Xcode builds by (a target whose `productName` field says `MyApp` and whose `PRODUCT_NAME` is `$(TARGET_NAME)`
// gets the target's name), a name stored by an earlier version is corrected when the workspace opens, and it follows a
// `PRODUCT_NAME` edited in the project file; the device picker opened while the sidebar's data is dropped (a
// project-file change with the view not drawn) still lists My Mac; picking a device keeps the sidebar's data in place;
// a project file appearing in a package checkout, or the workspace project's own file saved atomically, changes
// nothing; a second definition file in the bundle is reported once, in Xcode's words, after a 1 s re-check; and the
// switch to the JSON file refreshes once. And the Swift extension being optional: with `vscode.extensions.getExtension`
// giving nothing for it (the harness's `missingExtensions`), package mode generates `Package.swift`, writes none of the
// settings that are the Swift extension's (a block an earlier version left in its server arguments stays where it is),
// shows no warning and one notice with **Show Extension** and **Don't Show Again**, also after a second configuration
// in the window; Show Extension runs `extension.open` with its id; Don't Show Again holds in a later activation (the
// harness keeps global state in a file for that scenario); when the harness reports the extension as newly there the
// settings block is written, once, and in a workspace kept as a SwiftPM package nothing is; a device picked there, or
// the build-task wizard run there, with the Swift extension or without, stores the selection and writes no settings.
// And package mode undoing what the in-memory mode wrote: the `swift.excludePathsFromActivation` entries VSXcode
// remembers to have written go after the destination's arguments, beside an entry of the user's own, which stays, and
// the pass restarts the Swift extension's server because the arguments changed; entries VSXcode did not write are left,
// and the pass is as before; an entry the user set to false is left and forgotten; a removal VS Code refuses keeps the
// memory; over a `Package.swift` of the user's own, where no settings pass runs, the entries go at activation. The
// in-memory dialog for a SwiftPM-generated project lists the settings file too, the Swift extension being there. And a
// manifest VSXcode did not write, in package mode: on the ordinary project with a `Package.swift` of the user's own
// (given the Mac as a second platform, so that My Mac can be picked) and a block of VSXcode's already in the settings,
// the opening, a project-file change, a model-contents change, a simulator pick, a pick of My Mac and the wizard leave
// the manifest byte for byte, write no setting and restart nothing; the log says so once per window and a notice once
// per workspace, whose button runs the Generate command; declined at the difference that command writes nothing;
// accepted, it writes the block once, after the question and while the root's manifest is not yet VSXcode's, after
// which the same events regenerate, write the block and, for the Mac, remove it; the Swift extension appearing writes
// nothing there; and a SwiftPM-generated project used fully is not kept (the harness records with each setting whether
// the root's manifest carried VSXcode's marker). And the manifest's settings: for the ordinary project with a
// definition that has a value, references among its conditions and flags, and header search paths in quotes under
// `$(SRCROOT)`, under the SDK and under a setting defined nowhere, the generated manifest holds the definition among C
// settings written before the Swift ones, the evaluated conditions and flag, the path relative to the target's folder
// and no `$(`, the log names the two paths left out and the entry a nested reference left, and `swift package
// dump-package` accepts it. And local packages: for the ordinary project with folder references to packages (one a
// target links, one nothing links, two that offer the same product) and a product no folder offers, the manifest
// declares the linked folder and the first of the two by their paths, ties each product to its folder's name, leaves
// the unoffered product out with a log line, and `swift package describe` accepts it; a package both referenced and
// listed is declared once and named by its folder, not by the reference's path; and a product named like a declared
// package keeps its entry. And the mode itself (`src/utils/languageMode.ts`): the rule for every combination of
// manifest (none, the user's own, VSXcode's, by its marker line) and toolchain; a project with no `Package.swift` gets
// none, no settings and VSXcode's own language support; with VSXcode's manifest in the folder everything is as before
// and the client library is never asked; a manifest of the user's own stays byte for byte, also when the start fails,
// which brings one warning with **Try Again** and **Generate Package.swift** and generates nothing, after which a
// project-file change, a device pick and the wizard start nothing and the restart command starts; with nothing selected
// (a target that builds for no listed destination) nothing starts or warns, and the selection the wizard stores starts
// the support and with it the entries that keep the Swift extension off the workspace's packages, none of which was
// written before; a project-file change delivered at the moment auto-configure stores its pick is read by activation's
// own start, the only one; a Generate command in an in-memory window stops the support and writes the settings before
// the manifest (the harness records with each setting whether the root held a `Package.swift`), after which the window
// and the next one are in package mode, and declined at the diff prompt it changes nothing; a SwiftPM-generated project
// used fully from memory is asked with two files, backs up those, leaves `Package.swift` and the settings, and keeps
// the choice under a key of its own, so that a window in package mode asks again with the four files before it replaces
// the manifest; Generate there asks with the four files and ends the mode, with "fully" as with "keep", each taking out
// the entry the window wrote for a package folder; a workspace kept as a SwiftPM package, or dismissed, starts nothing,
// and kept it does not look `sourcekit-lsp` up (the shim writes the lookups down); and the restart command in each
// mode. And a stored simulator that is gone, in in-memory mode and in package mode: with the stored identifier replaced
// by one no simulator has, the next window stores an identifier `simctl` lists as available, of a simulator of the same
// name, keeps the project, target and scheme, writes no Swift setting and logs one line; a further window changes and
// logs nothing; with the name gone too an iPhone is stored; a stored My Mac and a stored physical device stay as they
// are. Requires a full Xcode, since activation runs `xcodebuild -list` and lists simulators (the last scenario needs
// one available iOS simulator), and Xcode 27.2 or later for the JSON cases. And each target's files in package mode
// (`src/generators/targetFiles.ts`): the keeper of a file several targets hold (the most files, then the project's
// order), the folder that holds a target's files, what SwiftPM takes from a folder (a bundle's Swift files included, a
// dot-folder's not), today's rule followed only where it gives exactly the target's files, a changed entry's sources (a
// synchronized folder it owns as a folder, not one inside it or one holding none of its files, its other files one by
// one) and exclusions (everything else, as high as it goes, inside the listed folder too), a hidden folder's file left
// out, the escaping; and on the build-graph fixture SwiftPM loads the generated package (`swift package describe`),
// every declared target holds exactly the build graph's files it keeps, less those in hidden folders, at a path that
// exists, and a Swift file created afterwards in a folder one target owns and another draws a file from is the owner's
// alone, the package still loading. And an existing workspace in package mode by VSXcode's manifest on a fit toolchain
// (`generatedPackageRemovalBlocked`, `src/utils/languageMode.ts`, with the harness's `notices`, `dirtyDocuments` and
// `userSettings`): the offer to remove the generated package; Remove and Reload deletes the manifest and VSXcode's
// settings block (an emptied settings file too) and reloads, the next window removes `.build` and `Package.resolved` at
// its start and is served from memory; Keep is remembered and the command still removes; a dismissed offer comes again;
// with two files unsaved nothing changes and one warning says so; the user-level arguments VSXcode carried into the
// workspace and a pre-3.12.1 block in `swift.sourcekit-lsp.serverArguments` go with the block; the command run while a
// project-file change's generation is under way leaves nothing written after the removal; on an unfit toolchain no
// offer comes and the command says why and removes nothing; after a Generate command the offer does not come; in a
// window served from memory the command removes a leftover block alone and reloads nothing; a SwiftPM-generated project
// managed fully gets no offer and the command removes nothing; and the rule itself for every manifest, with the
// projects a Swift package owns (by their ids in either format, or a stored choice) read only beside VSXcode's
// manifest, and the deletion once asked again (`deleteGeneratedManifest`: deleted, gone, kept, an immutable file kept
// with its error). Only VSXcode's goes: beside a project a Swift package owns, with no choice stored, alone or beside an
// ordinary project, the command removes nothing and names it; a manifest the deletion fails on (immutable) is kept with
// one warning and no reload, and writes go on in that window (a Generate command then finds it up to date); a
// `Package.swift` written before the next window keeps `.build` and `Package.resolved`, and the mark is cleared; a
// second removal while one is under way does nothing, so one reload.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { pathToFileURL } = require('url');
const { runSteps, hashFiles, changedFiles, SYNC_WATCHERS } = require('./lib/extension-harness.js');
const { writeXcrunShim, shimEnvironment } = require('./lib/xcrun-shim.js');

const OUT = path.join(__dirname, '..', 'out');
const { derivedDataWorkspacePath, indexPathForWorkspace } = require(path.join(OUT, 'utils', 'destination.js'));
const { bundleIdsInEveryConfiguration } = require(path.join(OUT, 'utils', 'bundleId.js'));
const { derivedSourcesPathForWorkspace } = require(path.join(OUT, 'utils', 'coreDataCodegen.js'));
const { runsPathForWorkspace } = require(path.join(OUT, 'utils', 'runRecords.js'));

const FIXTURES = path.join(__dirname, 'fixtures');

const FULLY = 'Use VSXcode fully';
const KEEP = 'Keep it a SwiftPM package';
/** The Swift extension, and the two buttons of the notice VSXcode shows in package mode when it isn't there. */
const SWIFT_EXTENSION = 'swiftlang.swift-vscode';
const SHOW_EXTENSION = 'Show Extension';
const NOT_AGAIN = "Don't Show Again";
/** The notices about the Swift extension, and the updates of settings that are its own. */
const swiftNotices = (result) => of(result, 'info').filter((event) => event.message.includes('Swift extension'));
const swiftSettings = (result) => of(result, 'setting').map((event) => event.key).filter((key) => key.startsWith('swift.'));
/** What VSXcode's log and notices call the two language modes. */
const OWN_SERVER = "language support from VSXcode's own server";
const FILE_BASED = 'file-based language support';
/** The Swift extension's switch for its language server, and the workspace state that says VSXcode wrote it (in in-memory mode). */
const EXCLUDE = 'swift.excludePathsFromActivation';
const EXCLUSIONS_KEY = 'swiftExtensionExclusions';
/** VSXcode's log line once it has written the entries that keep the Swift extension off the workspace's packages. */
const KEPT_OFF = "the Swift extension is kept off the workspace's packages";
/** A package's manifest, for a package folder inside the workspace. */
const KIT_MANIFEST = '// swift-tools-version: 5.9\nimport PackageDescription\n\nlet package = Package(name: "Kit")\n';
/** What the stand-in for the client library was told (starting, started, start failed, stop), as the harness records it. */
const language = (result, what) => of(result, 'language').filter((event) => event.what === what);
/** VSXcode's warning about its own language support, and its two buttons. */
const warnings = (result) => of(result, 'notice').filter((event) => event.message.includes("VSXcode's language support"));
const TRY_AGAIN = 'Try Again';
const GENERATE = 'Generate Package.swift';
/** The notice beside the Swift extension, once that extension holds a folder. */
/** A manifest VSXcode generated some time ago: its marker line is what makes a workspace an existing one. */
const OUTDATED_MANIFEST = '// swift-tools-version: 5.9\n// The swift-tools-version declares the minimum version of Swift required to build this package.\n'
    + '// Managed by VSXcode — changes will be overwritten\n\nimport PackageDescription\n\nlet package = Package(name: "SyncApp")\n';
const OWN_MANIFEST = '// swift-tools-version:5.9\nimport PackageDescription\n\nlet package = Package(name: "SyncApp")\n';
const PROJECT_JSON = 'SyncApp.xcodeproj/project.xcproj';
/** Where a SwiftPM-generated project's choices are kept: the released one, and "fully" given for the in-memory mode's files. */
const CHOICES_KEY = 'swiftPMProjectChoices';
const FROM_MEMORY_KEY = 'swiftPMProjectsFromMemory';

// ── Parent: fixtures and assertions ──────────────────────────────────────────────────

// Package mode by the toolchain: an `xcrun` that finds no sourcekit-lsp, as on an Xcode older than the in-memory mode
// needs. The scenarios that check package mode run under it; the rule's other way into that mode, VSXcode's own
// manifest in the folder, has scenarios of its own.
const SHIM = writeXcrunShim(path.join(fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vsxcode-swiftpm-project-shim-'))), 'bin'));
const runPackage = (workspace, steps, options = {}) => runSteps(workspace, steps, {
    ...options, environment: { ...(options.environment || {}), ...shimEnvironment(SHIM, 'missing') }
});
/**
 * An activation in package mode that ends once its settings pass has: with the restart its changed arguments bring, after
 * the selection is stored and the entries and their memory are written. A bare activation ends on two seconds of quiet,
 * which a slow `xcodebuild -list` outlasts.
 */
const PASSED = { kind: 'activate', untilLog: 'destination arguments changed; restarting the language server', timeoutMs: 120000 };

// SyncApp in the JSON format: Xcode's conversion of pbxproj/synchronized.txt.
const SYNC_APP_JSON = fs.readFileSync(path.join(FIXTURES, 'xcproj', 'synchronized.xcproj.txt'), 'utf8');
const SYNC_APP_PBXPROJ = fs.readFileSync(path.join(FIXTURES, 'pbxproj', 'synchronized.txt'), 'utf8');

/** `text` with `from` replaced by `to`, which must occur exactly once. */
function replaceOnce(text, from, to) {
    const count = text.split(from).length - 1;
    if (count !== 1) { throw new Error(`the fixture holds ${count} of ${JSON.stringify(from)}, not one`); }
    return text.replace(from, () => to);
}

/** `text` with `from` replaced by `to` inside the pbxproj object whose id is `id`, which must hold it once. */
function replaceInObject(text, id, from, to) {
    const start = text.indexOf(`\t\t${id} `);
    const end = start === -1 ? -1 : text.indexOf('\n\t\t};', start);
    if (end === -1) { throw new Error(`the fixture has no object ${id}`); }
    return text.slice(0, start) + replaceOnce(text.slice(start, end), from, to) + text.slice(end);
}
/**
 * SyncApp's pbxproj with an aggregate target, Lint, that SyncApp depends on, as Xcode writes one: a configuration list of
 * its own, a container item proxy and a target dependency. plutil takes it and `xcodebuild -list` lists both targets.
 */
function withAggregateLint(text) {
    let edited = replaceOnce(text, '/* Begin PBXBuildFile section */', `/* Begin PBXAggregateTarget section */
\t\tF10000000000000000000A01 /* Lint */ = {
\t\t\tisa = PBXAggregateTarget;
\t\t\tbuildConfigurationList = F10000000000000000000A04 /* Build configuration list for PBXAggregateTarget "Lint" */;
\t\t\tbuildPhases = (
\t\t\t);
\t\t\tdependencies = (
\t\t\t);
\t\t\tname = Lint;
\t\t\tproductName = Lint;
\t\t};
/* End PBXAggregateTarget section */

/* Begin PBXBuildFile section */`);
    edited = replaceOnce(edited, '/* End PBXBuildFile section */\n', `/* End PBXBuildFile section */

/* Begin PBXContainerItemProxy section */
\t\tF10000000000000000000A03 /* PBXContainerItemProxy */ = {
\t\t\tisa = PBXContainerItemProxy;
\t\t\tcontainerPortal = A10000000000000000000001 /* Project object */;
\t\t\tproxyType = 1;
\t\t\tremoteGlobalIDString = F10000000000000000000A01;
\t\t\tremoteInfo = Lint;
\t\t};
/* End PBXContainerItemProxy section */
`);
    edited = replaceOnce(edited, '/* End PBXSourcesBuildPhase section */\n', `/* End PBXSourcesBuildPhase section */

/* Begin PBXTargetDependency section */
\t\tF10000000000000000000A02 /* PBXTargetDependency */ = {
\t\t\tisa = PBXTargetDependency;
\t\t\ttarget = F10000000000000000000A01 /* Lint */;
\t\t\ttargetProxy = F10000000000000000000A03 /* PBXContainerItemProxy */;
\t\t};
/* End PBXTargetDependency section */
`);
    edited = replaceOnce(edited, '/* End XCBuildConfiguration section */', `\t\tF10000000000000000000A05 /* Debug */ = {
\t\t\tisa = XCBuildConfiguration;
\t\t\tbuildSettings = {
\t\t\t};
\t\t\tname = Debug;
\t\t};
\t\tF10000000000000000000A06 /* Release */ = {
\t\t\tisa = XCBuildConfiguration;
\t\t\tbuildSettings = {
\t\t\t};
\t\t\tname = Release;
\t\t};
/* End XCBuildConfiguration section */`);
    edited = replaceOnce(edited, '/* End XCConfigurationList section */', `\t\tF10000000000000000000A04 /* Build configuration list for PBXAggregateTarget "Lint" */ = {
\t\t\tisa = XCConfigurationList;
\t\t\tbuildConfigurations = (
\t\t\t\tF10000000000000000000A05 /* Debug */,
\t\t\t\tF10000000000000000000A06 /* Release */,
\t\t\t);
\t\t\tdefaultConfigurationIsVisible = 0;
\t\t\tdefaultConfigurationName = Release;
\t\t};
/* End XCConfigurationList section */`);
    edited = replaceInObject(edited, 'A10000000000000000000601', 'dependencies = (\n\t\t\t);', 'dependencies = (\n\t\t\t\tF10000000000000000000A02 /* PBXTargetDependency */,\n\t\t\t);');
    return replaceOnce(edited, 'targets = (\n\t\t\t\tA10000000000000000000601 /* SyncApp */,\n\t\t\t);',
        'targets = (\n\t\t\t\tA10000000000000000000601 /* SyncApp */,\n\t\t\t\tF10000000000000000000A01 /* Lint */,\n\t\t\t);');
}

/** SyncApp's Release configurations in pbxproj/synchronized.txt: the project's and the target's. */
const RELEASE_OF_PROJECT = 'A10000000000000000000A03';
const RELEASE_OF_TARGET = 'E70000000000000000000A06';

/** xcprojformatter's canonical form of a bundle's project.xcproj, or undefined when it rejects the file. */
function xcprojCanonical(bundle) {
    const result = spawnSync('/usr/bin/xcrun', ['xcprojformatter', bundle], { encoding: 'utf8' });
    return result.status === 0 ? result.stdout : undefined;
}

const logLines = (result, text) => (result.log || []).filter((line) => line.includes(text));

/** An available iOS simulator's name, to pick in the device picker. Never printed: simulators can carry custom names. */
function availableSimulatorName() {
    const result = spawnSync('/usr/bin/xcrun', ['simctl', 'list', 'devices', 'available', '-j'], { encoding: 'utf8' });
    if (result.status !== 0) { return undefined; }
    for (const [runtime, devices] of Object.entries(JSON.parse(result.stdout).devices)) {
        if (/iOS/.test(runtime) && devices.length > 0) { return devices[0].name; }
    }
    return undefined;
}

/** The available iOS simulators as simctl lists them, by identifier: the names are never printed. */
function availableSimulators() {
    const result = spawnSync('/usr/bin/xcrun', ['simctl', 'list', 'devices', 'available', '-j'], { encoding: 'utf8' });
    const found = new Map();
    if (result.status !== 0) { return found; }
    for (const [runtime, devices] of Object.entries(JSON.parse(result.stdout).devices)) {
        if (!/iOS/.test(runtime)) { continue; }
        for (const device of devices) {
            if (device.isAvailable) { found.set(device.udid, device.name); }
        }
    }
    return found;
}

/** Every workspace a scenario made, until it is cleaned up: the folder, its state file, and what an in-memory activation keeps outside it. */
const MADE = [];
function cleanUp(workspace) {
    fs.rmSync(workspace.root, { recursive: true, force: true });
    fs.rmSync(workspace.statePath, { force: true });
    fs.rmSync(indexPathForWorkspace(workspace.root), { recursive: true, force: true });
    fs.rmSync(derivedSourcesPathForWorkspace(workspace.root), { recursive: true, force: true });
    fs.rmSync(derivedDataWorkspacePath(workspace.root), { recursive: true, force: true });
    fs.rmSync(runsPathForWorkspace(workspace.root), { recursive: true, force: true });
}

function makeWorkspace(kind) {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vsxcode-swiftpm-project-')));
    const write = (relative, contents) => {
        fs.mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
        fs.writeFileSync(path.join(root, relative), contents);
    };
    if (kind === 'swiftpm') {
        write('SampleKit.xcodeproj/project.pbxproj', fs.readFileSync(path.join(FIXTURES, 'pbxproj', 'generated-ids.txt'), 'utf8'));
        write('Sources/SampleKit/SampleKit.swift', 'public struct SampleKit {}\n');
        write('Package.swift', '// swift-tools-version:5.9\nimport PackageDescription\n\nlet package = Package(name: "SampleKit", targets: [.target(name: "SampleKit")])\n');
        write('.vscode/settings.json', '{\n    "editor.tabSize": 4\n}\n');
        write('.vscode/.swift-format', '{\n    "version": 1,\n    "lineLength": 120\n}\n');
    } else if (kind === 'swiftpm-json') {
        write('SampleKit.xcodeproj/project.xcproj', fs.readFileSync(path.join(FIXTURES, 'xcproj', 'generated-ids.xcproj.txt'), 'utf8'));
        write('Sources/SampleKit/SampleKit.swift', 'public struct SampleKit {}\n');
        write('Package.swift', '// swift-tools-version:5.9\nimport PackageDescription\n\nlet package = Package(name: "SampleKit", targets: [.target(name: "SampleKit")])\n');
        write('.vscode/settings.json', '{\n    "editor.tabSize": 4\n}\n');
        write('.vscode/.swift-format', '{\n    "version": 1,\n    "lineLength": 120\n}\n');
    } else if (kind === 'ordinary-json') {
        write('SyncApp.xcodeproj/project.xcproj', SYNC_APP_JSON);
        write('SyncApp/ContentView.swift', 'struct ContentView {}\n');
        write('Extras/Helper.swift', 'enum Helper {}\n');
        write('Package.swift', '// swift-tools-version:5.9\nimport PackageDescription\n\nlet package = Package(name: "SyncApp")\n');
        write('.vscode/.swift-format', '{\n    "version": 1,\n    "lineLength": 120\n}\n');
    } else if (kind === 'ordinary' || kind === 'ordinary-fresh') {
        // The ordinary project beside a Package.swift of the user's own (ordinary), which package mode keeps and
        // in-memory mode leaves alone, and with no Package.swift at all (ordinary-fresh), which package mode generates.
        write('SyncApp.xcodeproj/project.pbxproj', SYNC_APP_PBXPROJ);
        write('SyncApp/ContentView.swift', 'struct ContentView {}\n');
        write('Extras/Helper.swift', 'enum Helper {}\n');
        if (kind === 'ordinary') { write('Package.swift', OWN_MANIFEST); }
        // With a config file the profile is set to local, a state update the check can see; the default, global, is a no-op.
        write('.vscode/.swift-format', '{\n    "version": 1,\n    "lineLength": 120\n}\n');
    } else if (kind === 'fresh' || kind === 'unselectable' || kind === 'managed') {
        // No Package.swift at all (fresh), one VSXcode generated (managed), and a project whose target builds for
        // neither a simulator VSXcode lists nor the Mac, so that nothing gets selected by itself (unselectable).
        write(PROJECT_JSON, kind === 'unselectable'
            ? replaceOnce(SYNC_APP_JSON, '    "SDKROOT": "iphoneos",\n', '    "SDKROOT": "iphoneos",\n    "SUPPORTED_PLATFORMS": "watchos watchsimulator",\n')
            : SYNC_APP_JSON);
        write('SyncApp/ContentView.swift', 'struct ContentView {}\n');
        write('Extras/Helper.swift', 'enum Helper {}\n');
        if (kind === 'managed') { write('Package.swift', OUTDATED_MANIFEST); }
        write('.vscode/.swift-format', '{\n    "version": 1,\n    "lineLength": 120\n}\n');
    } else if (kind === 'storyboard') {
        // A unit-test and a UI-test target in folders named after them, where the scan of package mode looks.
        write('StoryboardSample.xcodeproj/project.pbxproj', fs.readFileSync(path.join(FIXTURES, 'pbxproj', 'xcode27-storyboard.txt'), 'utf8'));
        write('StoryboardSample/AppDelegate.swift', 'import UIKit\n\n@main\nclass AppDelegate: UIResponder, UIApplicationDelegate {}\n');
        write('StoryboardSampleTests/HostedTests.swift', 'import XCTest\n\nfinal class HostedTests: XCTestCase {\n    func testHosted() {}\n}\n');
        write('StoryboardSampleUITests/UITests.swift', 'import XCTest\n\nfinal class UITests: XCTestCase {\n    func testUI() {}\n}\n');
        write('.vscode/.swift-format', '{\n    "version": 1,\n    "lineLength": 120\n}\n');
    } else if (kind === 'background-build') {
        // The check projects' fixture, its build's waits pointed at paths that are never there, with the Testing view's
        // two test files: its tests are in `Tests/`, where package mode's scan never looks for `VSXcodeCheckTests`.
        const fixture = path.join(FIXTURES, 'background-build');
        write('VSXcodeCheck.xcodeproj/project.xcproj', fs.readFileSync(path.join(fixture, 'VSXcodeCheck.xcproj.txt'), 'utf8')
            .split('__WAIT_MARKER__').join(path.join(root, 'no-wait')).split('__WAIT_AFTER_MARKER__').join(path.join(root, 'no-wait-after')));
        const sources = {
            ...JSON.parse(fs.readFileSync(path.join(FIXTURES, 'build-server', 'sources.json'), 'utf8')).files,
            ...JSON.parse(fs.readFileSync(path.join(fixture, 'sources.json'), 'utf8')).files
        };
        for (const [relative, text] of Object.entries(sources)) { write(relative, text); }
        write('Tests/Discovery.swift', fs.readFileSync(path.join(FIXTURES, 'testing-view', 'Discovery.swift'), 'utf8'));
        write('Tests/Results.swift', fs.readFileSync(path.join(FIXTURES, 'testing-view', 'Results.swift'), 'utf8'));
        write('.vscode/.swift-format', '{\n    "version": 1,\n    "lineLength": 120\n}\n');
    } else if (kind === 'file-sync') {
        // test:file-sync's project, with a Swift file and a Core Data model in its target folders that it doesn't list.
        write('FixtureApp.xcodeproj/project.pbxproj', fs.readFileSync(path.join(FIXTURES, 'file-sync', 'FixtureApp.pbxproj.txt'), 'utf8'));
        const sources = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'file-sync', 'sources.json'), 'utf8')).files;
        for (const [relative, text] of Object.entries(sources)) { write(relative, text); }
        write('MyKit/Unregistered.swift', 'struct Unregistered {}\n');
        write('MyApp/Models/Archive.xcdatamodeld/.xccurrentversion',
            sources['MyApp/Models/Store.xcdatamodeld/.xccurrentversion'].replace('Store.xcdatamodel', 'Archive.xcdatamodel'));
        write('MyApp/Models/Archive.xcdatamodeld/Archive.xcdatamodel/contents', sources['MyApp/Models/Store.xcdatamodeld/Store.xcdatamodel/contents']);
    } else {
        // No project yet; the scenario creates one. The config file makes the profile step visible, as above.
        write('.vscode/.swift-format', '{\n    "version": 1,\n    "lineLength": 120\n}\n');
    }
    const workspace = { root, statePath: path.join(root, '..', `${path.basename(root)}-state.json`) };
    MADE.push(workspace);
    return workspace;
}

const of = (result, type) => (result.events || []).filter((event) => event.type === type);
const syncWatchers = (result) => of(result, 'watcher').filter((event) => SYNC_WATCHERS.includes(event.glob)).map((event) => event.glob);

function expectations(label) {
    const problems = [];
    return {
        problems,
        that(condition, message) { if (!condition) { problems.push(`${label}: ${message}`); } }
    };
}

function checkNoCrash(result, expect) {
    for (const event of [...of(result, 'threw'), ...of(result, 'rejection')]) {
        expect.that(false, `threw: ${(event.error || event.reason).split('\n')[0]}`);
    }
}

const SCENARIOS = [
    {
        name: "package mode: each target from the project's real files (src/generators/targetFiles.ts), the rules",
        run() {
            const expect = expectations('target files');
            const files = require(path.join(OUT, 'generators', 'targetFiles.js'));
            // A file two targets hold goes to the one with the most files, the earlier in the project on a tie.
            const { kept, shared } = files.keptSources([
                { name: 'Small', sources: ['/w/Shared.swift', '/w/S.swift'] },
                { name: 'Big', sources: ['/w/Shared.swift', '/w/B1.swift', '/w/B2.swift'] },
                { name: 'Tie', sources: ['/w/T.swift', '/w/Both.swift'] },
                { name: 'Later', sources: ['/w/L.swift', '/w/Both.swift'] },
                { name: 'Empty', sources: [] }
            ]);
            expect.that(JSON.stringify(kept.get('Big')) === JSON.stringify(['/w/B1.swift', '/w/B2.swift', '/w/Shared.swift']) && JSON.stringify(kept.get('Small')) === JSON.stringify(['/w/S.swift'])
                && kept.get('Tie').includes('/w/Both.swift') && !kept.get('Later').includes('/w/Both.swift') && kept.get('Empty').length === 0,
                `the keepers: ${JSON.stringify([...kept])}`);
            expect.that(shared.map((entry) => `${entry.file} ${entry.holders.join('+')} ${entry.keeper}`).join(', ') === '/w/Both.swift Tie+Later Tie, /w/Shared.swift Small+Big Big',
                `the shared files: ${JSON.stringify(shared)}`);
            expect.that(files.commonFolder('/w', ['/w/App/X/a.swift', '/w/App/Y/Z/b.swift']) === 'App' && files.commonFolder('/w', ['/w/a.swift', '/w/A/b.swift']) === '.',
                'the folder that holds the files');
            expect.that(files.swiftStringContents('a"b\\c') === 'a\\"b\\\\c', 'a path is written as a Swift string literal');

            // On disk: what SwiftPM takes from a folder, today's rule, and the entry of a target it misses.
            const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vsxcode-swiftpm-project-files-')));
            const write = (relative, text = '') => { fs.mkdirSync(path.dirname(path.join(root, relative)), { recursive: true }); fs.writeFileSync(path.join(root, relative), text); };
            try {
                for (const relative of ['App/A.swift', 'App/Sub/B.swift', 'App/.hidden/H.swift', 'App/Info.plist', 'App/Assets.xcassets/Contents.json', 'App/Thing.bundle/Inner.swift',
                    'App/Model.xcdatamodeld/Model.xcdatamodel/contents', 'App/Empty/notes.md', 'Extras/E.swift', 'Extras/Other.swift', 'Other/O.swift', 'Package.swift']) {
                    write(relative, relative.endsWith('.swift') ? 'struct X {}\n' : '');
                }
                const manifest = path.join(root, 'Package.swift');
                const at = (relative) => path.join(root, relative);
                const taken = files.swiftFilesUnder(at('App'), ['Sub'], manifest).map((file) => path.relative(root, file));
                expect.that(taken.join(' ') === 'App/A.swift App/Thing.bundle/Inner.swift', `SwiftPM takes every Swift file but those in a dot-folder or excluded, a bundle's included: ${taken}`);
                expect.that(files.followsFolderRule(at('App'), ['Sub', 'Thing.bundle'], [at('App/A.swift')], manifest) && !files.followsFolderRule(at('App'), ['Thing.bundle'], [at('App/A.swift')], manifest)
                    && !files.followsFolderRule(at('App'), ['Sub', 'Thing.bundle'], [at('Extras/E.swift')], manifest),
                    "today's rule is followed only where it gives SwiftPM exactly the target's files, the same number of other files not");
                const keptFiles = ['App/A.swift', 'App/Sub/B.swift', 'App/.hidden/H.swift', 'Extras/E.swift'].map(at);
                const layout = files.targetLayout(root, keptFiles, [at('App'), at('App/Sub'), at('Other')], manifest);
                expect.that(layout.path === '.' && layout.sources.join(' ') === 'App Extras/E.swift'
                    && layout.exclude.join(' ') === 'App/Assets.xcassets App/Empty App/Info.plist App/Model.xcdatamodeld App/Thing.bundle Extras/Other.swift Other'
                    && layout.hidden.map((file) => path.relative(root, file)).join(' ') === 'App/.hidden/H.swift',
                    `a target's entry: the folder that holds its files, a synchronized folder it owns as a folder (not one inside it, not one with none of its files), its other files one by one, everything else excluded as high up as it goes, inside the listed folder too, its file in a hidden folder left out: ${JSON.stringify(layout)}`);
                const nested = files.targetLayout(root, ['App/Sub/B.swift'].map(at), [at('App')], manifest);
                expect.that(nested.path === 'App/Sub' && nested.sources.join(' ') === 'B.swift', `a synchronized folder above the target's folder gives no entry: ${JSON.stringify(nested)}`);
                // What SwiftPM can't take is set apart: a file in a hidden folder, and one outside the package's root.
                const usable = files.usableFiles(at('App'), [at('App/A.swift'), at('App/.hidden/H.swift'), at('App/.Dot.swift'), at('Extras/E.swift')]);
                expect.that(usable.files.join(' ') === at('App/A.swift') && usable.hidden.join(' ') === `${at('App/.hidden/H.swift')} ${at('App/.Dot.swift')}` && usable.outside.join(' ') === at('Extras/E.swift'),
                    `a hidden file, a file in a hidden folder and one outside the package's root are set apart: ${JSON.stringify(usable)}`);
                // A folder that holds the target's files through a link is never excluded; the folder it links to is.
                fs.mkdirSync(at('Real'));
                fs.writeFileSync(at('Real/K.swift'), 'struct K {}\n');
                fs.symlinkSync(at('Real'), at('Linked'));
                const linked = files.targetLayout(root, [at('Linked/K.swift'), at('Extras/E.swift')], [], manifest);
                expect.that(linked.sources.includes('Linked/K.swift') && !linked.exclude.includes('Linked') && linked.exclude.includes('Real'),
                    `a linked folder that holds the target's file is kept: ${JSON.stringify(linked)}`);
            } finally {
                fs.rmSync(root, { recursive: true, force: true });
            }
            // No product and no target left: empty lists, which SwiftPM accepts, where it refused the placeholders.
            const { buildPackageSwift } = require(path.join(OUT, 'generators', 'packageSwift.js'));
            const empty = buildPackageSwift({ packageName: 'App', swiftVersion: '6.4', platforms: [{ platform: 'iOS', version: '17.0' }], products: [], dependencies: [], targets: [] });
            expect.that(/\n    products: \[\],\n    targets: \[\]\n\)\n$/.test(empty) && !/Library|Placeholder/.test(empty),
                `no product and no target are written as empty lists: ${JSON.stringify(empty.slice(empty.indexOf('products:')))}`);
            const emptyRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vsxcode-swiftpm-empty-')));
            try {
                fs.writeFileSync(path.join(emptyRoot, 'Package.swift'), empty);
                const run = spawnSync('xcrun', ['swift', 'package', '--package-path', emptyRoot, '--scratch-path', path.join(emptyRoot, '.scratch'), 'describe', '--type', 'json'], { encoding: 'utf8', timeout: 300000 });
                expect.that(run.status === 0, `SwiftPM refuses the manifest with no product and no target: ${(run.stderr || '').split('\n').find((line) => /error/.test(line))}`);
            } finally {
                fs.rmSync(emptyRoot, { recursive: true, force: true });
            }
            return { problems: expect.problems, logs: [] };
        }
    },
    {
        name: "package mode: each target from the project's real files, on the build-graph fixture, as SwiftPM reads the manifest",
        run() {
            const expect = expectations('target files, SwiftPM');
            const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vsxcode-swiftpm-project-graph-')));
            const work = path.join(root, 'work');
            const workspace = { root: work, statePath: path.join(root, 'state.json') };
            const sources = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'build-graph', 'sources.json'), 'utf8')).files;
            const layoutFiles = { 'Graph.xcodeproj/project.xcproj': fs.readFileSync(path.join(FIXTURES, 'build-graph', 'Graph.xcproj.txt'), 'utf8'), ...sources };
            for (const [relative, text] of Object.entries(layoutFiles)) {
                fs.mkdirSync(path.dirname(path.join(work, relative)), { recursive: true });
                fs.writeFileSync(path.join(work, relative), text);
            }
            let open;
            try {
                [open] = runPackage(workspace, [{ kind: 'activate' }]);
                checkNoCrash(open, expect);
                // The fixture's Classic.xcdatamodeld lies at the project root, outside every folder named after a target.
                expect.that(!open.changed.includes('Graph.xcodeproj/project.xcproj'), 'the open changed the project file');
                const manifest = fs.readFileSync(path.join(work, 'Package.swift'), 'utf8');
                const { buildGraph } = require(path.join(OUT, 'buildServer', 'buildGraph.js'));
                const { keptSources, hiddenToSwiftPM } = require(path.join(OUT, 'generators', 'targetFiles.js'));
                const developerDir = execFileSync('xcode-select', ['-p'], { encoding: 'utf8' }).trim();
                const graph = buildGraph({ contents: layoutFiles['Graph.xcodeproj/project.xcproj'], projectDir: work, configurationName: 'Debug', destination: 'simulator', developerDir,
                    productsRoot: path.join(root, 'Products'), moduleCachePath: path.join(root, 'ModuleCache'), toolchainSwiftVersion: '6.4', hostArchitecture: os.arch() === 'x64' ? 'x86_64' : 'arm64' });
                const { kept } = keptSources(graph);
                const describe = () => {
                    const run = spawnSync('xcrun', ['swift', 'package', '--package-path', work, '--scratch-path', path.join(root, 'build'), 'describe', '--type', 'json'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 600000 });
                    let json;
                    try { json = JSON.parse(run.stdout.slice(run.stdout.indexOf('{'))); } catch { json = undefined; }
                    return { status: run.status, json, error: (run.stderr || '').split('\n').find((line) => /error/.test(line)) };
                };
                const described = describe();
                expect.that(described.status === 0 && described.json !== undefined, `SwiftPM does not load the generated package: ${described.error}`);
                const wrong = [];
                for (const target of (described.json || { targets: [] }).targets) {
                    if (!kept.has(target.name)) { continue; }
                    const base = path.isAbsolute(target.path) ? target.path : path.join(work, target.path);
                    const taken = (target.sources || []).map((source) => path.join(base, source)).sort();
                    const wanted = kept.get(target.name).filter((file) => !hiddenToSwiftPM(work, file)).sort();
                    if (JSON.stringify(taken) !== JSON.stringify(wanted) || !fs.existsSync(base)) { wrong.push(`${target.name}: ${taken.length} taken, ${wanted.length} wanted`); }
                }
                expect.that(described.json !== undefined && wrong.length === 0, `a declared target does not hold exactly the build graph's files it keeps, less those in hidden folders, at a path that exists: ${wrong.join('; ')}`);
                expect.that(/name: "Kit",[\s\S]*?sources:/.test(manifest) || /name: "App",[\s\S]*?sources: \[/.test(manifest), 'no target entry names its files');
                // A Swift file created afterwards in Kit, which Kit owns and App gets a file from: Kit's alone, and the package still loads.
                fs.writeFileSync(path.join(work, 'Kit', 'AddedLater.swift'), 'public struct AddedLater {}\n');
                const again = describe();
                const holders = again.json ? again.json.targets.filter((target) => (target.sources || []).some((source) => source.endsWith('AddedLater.swift'))).map((target) => target.name) : [];
                expect.that(again.status === 0 && holders.join(',') === 'Kit', `a Swift file created afterwards in Kit went to ${holders.join(', ') || 'no target'} (exit ${again.status}: ${again.error})`);
            } finally {
                fs.rmSync(root, { recursive: true, force: true });
                // The classes the generation's momc made for the fixture's models live under the home folder.
                fs.rmSync(derivedSourcesPathForWorkspace(work), { recursive: true, force: true });
            }
            return { problems: expect.problems, logs: open ? [open] : [] };
        }
    },
    {
        name: 'package mode: a manifest SwiftPM accepts with no product left (a main.swift target) and with a dependency on an aggregate target',
        run() {
            const expect = expectations('manifests SwiftPM accepts');
            const logs = [];
            const made = [];
            // With a scratch folder of its own, so SwiftPM writes nothing into the workspace.
            const describe = (workspace) => {
                const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'vsxcode-swiftpm-describe-'));
                try {
                    const run = spawnSync('xcrun', ['swift', 'package', '--package-path', workspace.root, '--scratch-path', scratch, 'describe', '--type', 'json'], { encoding: 'utf8', timeout: 300000 });
                    return { status: run.status, error: (run.stderr || '').split('\n').find((line) => /error/.test(line)) };
                } finally {
                    fs.rmSync(scratch, { recursive: true, force: true });
                }
            };
            const manifestOf = (workspace) => { try { return fs.readFileSync(path.join(workspace.root, 'Package.swift'), 'utf8'); } catch { return ''; } };
            try {
                // (a) The only target holds a main.swift, which SwiftPM makes an executable: no library product is left.
                const tool = makeWorkspace('ordinary-fresh');
                made.push(tool);
                fs.writeFileSync(path.join(tool.root, 'SyncApp', 'main.swift'), 'print("hi")\n');
                const [toolOpen] = runPackage(tool, [{ kind: 'activate', untilLog: 'SyncApp holds a main\\.swift', timeoutMs: 120000 }]);
                checkNoCrash(toolOpen, expect);
                logs.push(toolOpen);
                const toolManifest = manifestOf(tool);
                const toolDescribed = describe(tool);
                expect.that(/\n    products: \[\],\n/.test(toolManifest) && !/name: "Library"/.test(toolManifest) && toolDescribed.status === 0,
                    `no product left: ${JSON.stringify({ products: (/\n    products: [^\n]*/.exec(toolManifest) || [''])[0].trim(), describe: toolDescribed.status, error: toolDescribed.error })}`);
                // (b) SyncApp depends on an aggregate target, which the manifest does not declare.
                const aggregate = makeWorkspace('ordinary-fresh');
                made.push(aggregate);
                fs.writeFileSync(path.join(aggregate.root, 'SyncApp.xcodeproj', 'project.pbxproj'), withAggregateLint(SYNC_APP_PBXPROJ));
                const [aggregateOpen] = runPackage(aggregate, [{ kind: 'activate', untilLog: 'SyncApp depends on Lint, which is no target of Package\\.swift', timeoutMs: 120000 }]);
                checkNoCrash(aggregateOpen, expect);
                logs.push(aggregateOpen);
                const aggregateManifest = manifestOf(aggregate);
                const aggregateDescribed = describe(aggregate);
                expect.that(aggregateManifest.length > 0 && !/\.target\(name: "Lint"\)/.test(aggregateManifest)
                    && logLines(aggregateOpen, '[package] SyncApp depends on Lint, which is no target of Package.swift: left out').length === 1 && aggregateDescribed.status === 0,
                    `a dependency on an aggregate target: ${JSON.stringify({ manifest: aggregateManifest.length > 0, lint: /\.target\(name: "Lint"\)/.test(aggregateManifest), said: logLines(aggregateOpen, 'depends on Lint').length, describe: aggregateDescribed.status, error: aggregateDescribed.error })}`);
            } finally {
                for (const workspace of made.slice(1)) {
                    fs.rmSync(workspace.root, { recursive: true, force: true });
                    fs.rmSync(workspace.statePath, { force: true });
                }
            }
            return { workspace: made[0], problems: expect.problems, logs };
        }
    },
    {
        name: 'where the generated package may be removed (src/utils/languageMode.ts), the rule',
        run() {
            const expect = expectations('removal rule');
            const { generatedPackageRemovalBlocked, deleteGeneratedManifest } = require(path.join(OUT, 'utils', 'languageMode.js'));
            const { swiftPMOwnedProjects } = require(path.join(OUT, 'utils', 'swiftPMProject.js'));
            // The manifest first: the projects are read only for VSXcode's own.
            const cases = [['managed', [], false], ['own', [], true], ['none', [], true], ['managed', ['SampleKit.xcodeproj'], true], ['own', ['SampleKit.xcodeproj'], true]];
            for (const [manifest, projects, blocked] of cases) {
                let read = 0;
                const reason = generatedPackageRemovalBlocked(manifest, () => { read += 1; return projects; });
                expect.that((reason !== undefined) === blocked && read === (manifest === 'managed' ? 1 : 0),
                    `${manifest} manifest${projects.length > 0 ? `, ${projects.join(', ')} a Swift package's` : ''}: ${reason === undefined ? 'removable' : `blocked (${reason})`}, the projects read ${read} time(s)`);
            }
            const roots = [];
            const rootWith = (files) => {
                const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vsxcode-swiftpm-owned-')));
                roots.push(root);
                for (const [relative, text] of Object.entries(files)) {
                    fs.mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
                    fs.writeFileSync(path.join(root, relative), text);
                }
                return root;
            };
            try {
                // The projects in a root that a Swift package owns: by their ids in either format, or by a stored choice.
                const generated = fs.readFileSync(path.join(FIXTURES, 'pbxproj', 'generated-ids.txt'), 'utf8');
                const generatedJson = fs.readFileSync(path.join(FIXTURES, 'xcproj', 'generated-ids.xcproj.txt'), 'utf8');
                const owned = {
                    alone: swiftPMOwnedProjects(rootWith({ 'SampleKit.xcodeproj/project.pbxproj': generated }), {}),
                    beside: swiftPMOwnedProjects(rootWith({ 'SampleKit.xcodeproj/project.pbxproj': generated, 'SyncApp.xcodeproj/project.pbxproj': SYNC_APP_PBXPROJ }), {}),
                    json: swiftPMOwnedProjects(rootWith({ 'SampleKit.xcodeproj/project.xcproj': generatedJson }), {}),
                    kept: swiftPMOwnedProjects(rootWith({ 'SyncApp.xcodeproj/project.pbxproj': SYNC_APP_PBXPROJ }), { 'SyncApp.xcodeproj': 'keep' }),
                    ordinary: swiftPMOwnedProjects(rootWith({ 'SyncApp.xcodeproj/project.pbxproj': SYNC_APP_PBXPROJ }), {})
                };
                expect.that(JSON.stringify(owned) === JSON.stringify({ alone: ['SampleKit.xcodeproj'], beside: ['SampleKit.xcodeproj'], json: ['SampleKit.xcodeproj'], kept: ['SyncApp.xcodeproj'], ordinary: [] }),
                    `the projects a Swift package owns: ${JSON.stringify(owned)}`);
                // VSXcode's manifest deleted once asked again; none there is gone; the user's own and a package's are kept.
                const none = () => [];
                const managed = rootWith({ 'Package.swift': OUTDATED_MANIFEST });
                const own = rootWith({ 'Package.swift': OWN_MANIFEST });
                const ownedRoot = rootWith({ 'Package.swift': OUTDATED_MANIFEST });
                const outcomes = {
                    managed: deleteGeneratedManifest(managed, none),
                    own: deleteGeneratedManifest(own, none),
                    none: deleteGeneratedManifest(rootWith({}), none),
                    owned: deleteGeneratedManifest(ownedRoot, () => ['SampleKit.xcodeproj'])
                };
                expect.that(outcomes.managed.outcome === 'deleted' && !fs.existsSync(path.join(managed, 'Package.swift'))
                    && outcomes.own.outcome === 'kept' && fs.readFileSync(path.join(own, 'Package.swift'), 'utf8') === OWN_MANIFEST
                    && outcomes.none.outcome === 'gone'
                    && outcomes.owned.outcome === 'kept' && /^SampleKit\.xcodeproj was generated from a Swift package/.test(outcomes.owned.reason)
                    && fs.readFileSync(path.join(ownedRoot, 'Package.swift'), 'utf8') === OUTDATED_MANIFEST,
                    `deleting the manifest: ${JSON.stringify(outcomes)}`);
                // A deletion that fails keeps the manifest and says why.
                const immutable = path.join(rootWith({ 'Package.swift': OUTDATED_MANIFEST }), 'Package.swift');
                execFileSync('chflags', ['uchg', immutable]);
                try {
                    const failed = deleteGeneratedManifest(path.dirname(immutable), none);
                    expect.that(failed.outcome === 'kept' && /^it could not be deleted \(EPERM/.test(failed.reason) && fs.existsSync(immutable),
                        `an immutable manifest: ${JSON.stringify(failed)}`);
                } finally {
                    execFileSync('chflags', ['nouchg', immutable]);
                }
            } finally {
                for (const root of roots) { fs.rmSync(root, { recursive: true, force: true }); }
            }
            return { problems: expect.problems, logs: [] };
        }
    },
    {
        name: "a workspace still in package mode by VSXcode's manifest, on a fit toolchain: the offer to remove the generated package, and the command",
        run() {
            const expect = expectations('remove generated');
            const { sourceKitLSPArguments } = require(path.join(OUT, 'utils', 'sourceKitLSP.js'));
            const developerDir = execFileSync('xcode-select', ['-p'], { encoding: 'utf8' }).trim();
            const BLOCK = sourceKitLSPArguments('simulator', developerDir, '18.0');
            const OFFER = 'Package.swift that VSXcode generated';
            const REMOVE = { answer: 'Remove and Reload', when: OFFER };
            // Each step waits for what it starts: the offer asks the toolchain first, and the steps end at a quiet moment.
            const OFFERED = 'offering to remove the generated package';
            const PERSIST = { persistSettings: true };
            // The offer is a notice, answered from `notices`; a modal dialog's answers are `answers`.
            const removing = (notices = [REMOVE]) => ({ kind: 'activate', notices, untilLog: 'removed the generated Package\\.swift', timeoutMs: 120000 });
            const offered = (notices) => ({ kind: 'activate', notices, untilLog: OFFERED, timeoutMs: 120000 });
            const settled = [{ kind: 'activate', untilLog: `\\[language\\] (${FILE_BASED}|${OWN_SERVER}): `, timeoutMs: 120000 }, { kind: 'wait', ms: 3000 }];
            const KEPT = 'generatedPackageKept';
            const MARK = 'generatedPackageRemoved';
            const made = [];
            // A workspace as 3.13.0 left it: VSXcode's manifest, its Package.resolved and .build, the block in the settings.
            const thirteen = (settings = { 'swift.buildArguments': BLOCK }, kind = 'managed') => {
                const workspace = makeWorkspace(kind);
                fs.mkdirSync(path.join(workspace.root, '.vscode'), { recursive: true });
                fs.writeFileSync(path.join(workspace.root, '.vscode', 'settings.json'), JSON.stringify(settings, null, 4));
                fs.writeFileSync(path.join(workspace.root, 'Package.resolved'), '{ "pins" : [ ], "version" : 3 }\n');
                fs.mkdirSync(path.join(workspace.root, '.build', 'debug'), { recursive: true });
                fs.writeFileSync(path.join(workspace.root, '.build', 'debug', 'built.o'), 'object');
                made.push(workspace);
                return workspace;
            };
            const there = (workspace, relative) => fs.existsSync(path.join(workspace.root, relative));
            const state = (workspace) => { try { return JSON.parse(fs.readFileSync(workspace.statePath, 'utf8')); } catch { return {}; } };
            const settingsOf = (workspace) => { try { return JSON.parse(fs.readFileSync(path.join(workspace.root, '.vscode', 'settings.json'), 'utf8')); } catch { return undefined; } };
            const offers = (result) => of(result, 'info').filter((event) => event.message.includes(OFFER));
            const reloads = (result) => of(result, 'command').filter((event) => event.id === 'workbench.action.reloadWindow');
            const writesAfterRemoval = (result) => {
                const events = result.events || [];
                const at = events.findIndex((event) => event.type === 'log' && /\[package\] removed the generated Package\.swift/.test(event.line));
                return at < 0 ? [] : events.slice(at + 1).filter((event) => event.type === 'setting' || (event.type === 'log' && /Package\.swift (?:written|generated)/.test(event.line)));
            };

            // Remove: the manifest and the block go at once, the reload follows; .build and Package.resolved at the next start.
            const removed = thirteen();
            const [answered] = runSteps(removed, [removing()], PERSIST);
            checkNoCrash(answered, expect);
            // The emptied settings file goes; the folder stays, holding the fixture's .swift-format.
            expect.that(offers(answered).length === 1 && !there(removed, 'Package.swift') && settingsOf(removed) === undefined && !there(removed, '.vscode/settings.json') && there(removed, '.vscode/.swift-format')
                && reloads(answered).length === 1 && there(removed, '.build') && there(removed, 'Package.resolved') && state(removed)[MARK] === true,
                `Remove and Reload: ${JSON.stringify({ offers: offers(answered).length, manifest: there(removed, 'Package.swift'), settings: settingsOf(removed), reloads: reloads(answered).length, build: there(removed, '.build'), resolved: there(removed, 'Package.resolved'), mark: state(removed)[MARK] })}`);
            expect.that(writesAfterRemoval(answered).length === 0, `something was written after the removal: ${JSON.stringify(writesAfterRemoval(answered)).slice(0, 300)}`);
            const [next] = runSteps(removed, [{ kind: 'activate', untilLog: 'what the removed Package\\.swift left is gone', timeoutMs: 120000 }, { kind: 'wait', ms: 2000 }], PERSIST);
            checkNoCrash(next, expect);
            expect.that(!there(removed, '.build') && !there(removed, 'Package.resolved') && state(removed)[MARK] === undefined && !there(removed, 'Package.swift')
                && language(next, 'started').length === 1 && logLines(next, "[package] what the removed Package.swift left is gone: .build, Package.resolved").length === 1,
                `the next window: ${JSON.stringify({ build: there(removed, '.build'), resolved: there(removed, 'Package.resolved'), mark: state(removed)[MARK], started: language(next, 'started').length })}`);

            // Keep: nothing changes, and the offer does not come again; the command still removes.
            const kept = thirteen();
            const [keep] = runSteps(kept, [{ kind: 'activate', notices: [{ answer: 'Keep', when: OFFER }], untilLog: 'the generated package is kept', timeoutMs: 120000 }], PERSIST);
            checkNoCrash(keep, expect);
            const [afterKeep] = runSteps(kept, settled, PERSIST);
            expect.that(state(kept)[KEPT] === true && there(kept, 'Package.swift') && offers(afterKeep).length === 0, 'Keep: the offer came again, or something changed');
            const [, , byCommand] = runSteps(kept, [...settled, { kind: 'command', id: 'vsxcode.removeGeneratedPackageFiles' }], PERSIST);
            expect.that(!there(kept, 'Package.swift') && reloads(byCommand).length === 1, 'the command did not remove the generated package after Keep');

            // Dismissed: nothing changes, and the offer comes again.
            const dismissed = thirteen();
            const [closed] = runSteps(dismissed, [offered([null]), { kind: 'wait', ms: 1000 }], PERSIST);
            const [again] = runSteps(dismissed, [offered([null]), { kind: 'wait', ms: 1000 }], PERSIST);
            expect.that(offers(closed).length === 1 && offers(again).length === 1 && there(dismissed, 'Package.swift') && state(dismissed)[KEPT] === undefined,
                'a dismissed offer changed something, or did not come again');

            // Unsaved files: nothing changes, one warning, no reload.
            const unsaved = thirteen();
            const [guarded] = runSteps(unsaved, [{ kind: 'activate', notices: [REMOVE], untilLog: 'file\\(s\\) unsaved', timeoutMs: 120000 }], { ...PERSIST, dirtyDocuments: 2 });
            expect.that(there(unsaved, 'Package.swift') && settingsOf(unsaved) !== undefined && reloads(guarded).length === 0
                && of(guarded, 'notice').filter((event) => event.message.startsWith('2 file(s) have unsaved changes')).length === 1,
                'with two files unsaved, Remove changed something or did not warn once');

            // The user-level arguments VSXcode carried into the workspace go with the block; a legacy block too.
            const carried = thirteen({ 'swift.buildArguments': [...BLOCK, '-Xswiftc', '-DUSER_FLAG'], 'swift.sourcekit-lsp.serverArguments': [...BLOCK, '--log-level', 'debug'] });
            runSteps(carried, [removing()], { ...PERSIST, userSettings: { 'swift.buildArguments': ['-Xswiftc', '-DUSER_FLAG'] } });
            expect.that(JSON.stringify(settingsOf(carried)) === JSON.stringify({ 'swift.sourcekit-lsp.serverArguments': ['--log-level', 'debug'] }),
                `the carried user arguments or the legacy block were left: ${JSON.stringify(settingsOf(carried))}`);

            // A generation in flight when the command runs: nothing is written back after the deletion.
            const flight = thirteen();
            const [, , , inFlight] = runSteps(flight, [
                offered([null]),
                { kind: 'fire', glob: '**/*.pbxproj', event: 'change', relative: 'SyncApp.xcodeproj/project.pbxproj' },
                { kind: 'wait', ms: 50 },
                { kind: 'command', id: 'vsxcode.removeGeneratedPackageFiles' },
                { kind: 'wait', ms: 3000 }
            ], PERSIST);
            expect.that(!there(flight, 'Package.swift') && settingsOf(flight) === undefined && writesAfterRemoval(inFlight).length === 0,
                `a generation under way wrote after the removal: ${JSON.stringify({ manifest: there(flight, 'Package.swift'), settings: settingsOf(flight) })}`);

            // No offer on an unfit toolchain, and the command there changes nothing and says why.
            const unfit = thirteen();
            const [old, , oldCommand] = runPackage(unfit, [...settled, { kind: 'command', id: 'vsxcode.removeGeneratedPackageFiles' }], PERSIST);
            expect.that(offers(old).length === 0 && there(unfit, 'Package.swift') && reloads(oldCommand).length === 0
                && of(oldCommand, 'info').some((event) => event.message.startsWith(`Nothing was removed: ${OWN_SERVER} needs`)),
                'on an unfit toolchain the offer came, or the command removed something or did not say why');

            // A Generate command counts as Keep.
            const generated = thirteen();
            runSteps(generated, [offered([null]), { kind: 'command', id: 'vsxcode.createFromXcodeproj' }, { kind: 'wait', ms: 1000 }], PERSIST);
            const [afterGenerate] = runSteps(generated, settled, PERSIST);
            expect.that(state(generated)[KEPT] === true && offers(afterGenerate).length === 0, 'after a Generate command the offer came again');

            // In a window served from memory the command removes a leftover block alone and reloads nothing.
            const leftover = makeWorkspace('fresh');
            made.push(leftover);
            fs.mkdirSync(path.join(leftover.root, '.vscode'), { recursive: true });
            fs.writeFileSync(path.join(leftover.root, '.vscode', 'settings.json'), JSON.stringify({ 'swift.buildArguments': BLOCK, 'editor.tabSize': 4 }, null, 4));
            fs.writeFileSync(path.join(leftover.root, 'Package.resolved'), '{ "pins" : [ ], "version" : 3 }\n');
            const [, , memory] = runSteps(leftover, [...settled, { kind: 'command', id: 'vsxcode.removeGeneratedPackageFiles' }], PERSIST);
            expect.that(JSON.stringify(settingsOf(leftover)) === JSON.stringify({ 'editor.tabSize': 4 }) && there(leftover, 'Package.resolved') && reloads(memory).length === 0,
                `in an in-memory window: ${JSON.stringify({ settings: settingsOf(leftover), resolved: there(leftover, 'Package.resolved'), reloads: reloads(memory).length })}`);

            // A SwiftPM-generated project managed fully: no offer, and the command changes nothing.
            const sample = makeWorkspace('swiftpm');
            made.push(sample);
            runSteps(sample, [{ kind: 'activate', answers: [FULLY] }]);
            runPackage(sample, [{ kind: 'activate', answers: [FULLY] }]);
            const [full, , fullCommand] = runSteps(sample, [...settled, { kind: 'command', id: 'vsxcode.removeGeneratedPackageFiles' }], PERSIST);
            expect.that(offers(full).length === 0 && offers(fullCommand).length === 0 && there(sample, 'Package.swift') && reloads(fullCommand).length === 0,
                'a SwiftPM-generated project got the offer, or the command removed its manifest');

            for (const workspace of made.slice(1)) {
                fs.rmSync(workspace.root, { recursive: true, force: true });
                fs.rmSync(workspace.statePath, { force: true });
            }
            return { workspace: made[0], problems: expect.problems, logs: [answered, next] };
        }
    },
    {
        name: "the generated package is removed only while it is VSXcode's: a Swift package's project beside it, a deletion that fails, a manifest written since, two removals at once",
        run() {
            const expect = expectations('remove only VSXcode\'s');
            const { MANAGED_MANIFEST_MARKER } = require(path.join(OUT, 'generators', 'packageSwift.js'));
            const OFFER = 'Package.swift that VSXcode generated';
            const PERSIST = { persistSettings: true };
            const MARK = 'generatedPackageRemoved';
            const settled = [{ kind: 'activate', untilLog: `\\[language\\] (${FILE_BASED}|${OWN_SERVER}): `, timeoutMs: 120000 }, { kind: 'wait', ms: 3000 }];
            const REMOVE = { kind: 'command', id: 'vsxcode.removeGeneratedPackageFiles' };
            const made = [];
            const there = (workspace, relative) => fs.existsSync(path.join(workspace.root, relative));
            const manifestOf = (workspace) => { try { return fs.readFileSync(path.join(workspace.root, 'Package.swift'), 'utf8'); } catch { return ''; } };
            const isVSXcodes = (workspace) => manifestOf(workspace).split('\n').includes(MANAGED_MANIFEST_MARKER);
            const state = (workspace) => { try { return JSON.parse(fs.readFileSync(workspace.statePath, 'utf8')); } catch { return {}; } };
            const all = (results, pick) => results.flatMap((result) => pick(result || {}));
            const reloads = (results) => all(results, (result) => of(result, 'command').filter((event) => event.id === 'workbench.action.reloadWindow'));
            const infos = (results, text) => all(results, (result) => of(result, 'info').filter((event) => event.message.startsWith(text)));
            const warnings = (results, text) => all(results, (result) => of(result, 'notice').filter((event) => event.message.startsWith(text)));
            const lines = (results, text) => all(results, (result) => logLines(result, text));
            // What a package build left in the root.
            const withLeftovers = (workspace) => {
                fs.writeFileSync(path.join(workspace.root, 'Package.resolved'), '{ "pins" : [ ], "version" : 3 }\n');
                fs.mkdirSync(path.join(workspace.root, '.build', 'debug'), { recursive: true });
                fs.writeFileSync(path.join(workspace.root, '.build', 'debug', 'built.o'), 'object');
                made.push(workspace);
                return workspace;
            };
            const leftoversStay = (workspace) => there(workspace, '.build/debug/built.o') && there(workspace, 'Package.resolved');
            const PACKAGE_OWNED = 'Nothing was removed: SampleKit.xcodeproj was generated from a Swift package';

            // 1. A SwiftPM-generated project, VSXcode's manifest written over the package's, the dialog dismissed: no choice.
            const swiftpm = withLeftovers(makeWorkspace('swiftpm'));
            fs.writeFileSync(path.join(swiftpm.root, 'Package.swift'), OUTDATED_MANIFEST);
            const alone = runSteps(swiftpm, [{ kind: 'activate', answers: [null] }, { kind: 'wait', ms: 2000 }, REMOVE], PERSIST);
            alone.forEach((result) => checkNoCrash(result, expect));
            expect.that(manifestOf(swiftpm) === OUTDATED_MANIFEST && leftoversStay(swiftpm) && reloads(alone).length === 0 && state(swiftpm)[MARK] === undefined
                && infos(alone, PACKAGE_OWNED).length === 1,
                `a Swift package's project, no choice stored: ${JSON.stringify({ manifest: isVSXcodes(swiftpm), leftovers: leftoversStay(swiftpm), reloads: reloads(alone).length, mark: state(swiftpm)[MARK], said: infos(alone, 'Nothing was removed').map((event) => event.message) })}`);

            // 2. The same with an ordinary project beside it, whichever of the two the folder lists first.
            const beside = withLeftovers(makeWorkspace('swiftpm'));
            fs.writeFileSync(path.join(beside.root, 'Package.swift'), OUTDATED_MANIFEST);
            fs.mkdirSync(path.join(beside.root, 'SyncApp.xcodeproj'), { recursive: true });
            fs.writeFileSync(path.join(beside.root, 'SyncApp.xcodeproj', 'project.pbxproj'), SYNC_APP_PBXPROJ);
            fs.mkdirSync(path.join(beside.root, 'SyncApp'), { recursive: true });
            fs.writeFileSync(path.join(beside.root, 'SyncApp', 'ContentView.swift'), 'struct ContentView {}\n');
            const two = runSteps(beside, [{ kind: 'activate', answers: [null] }, { kind: 'wait', ms: 3000 }, REMOVE], PERSIST);
            two.forEach((result) => checkNoCrash(result, expect));
            expect.that(isVSXcodes(beside) && leftoversStay(beside) && reloads(two).length === 0 && state(beside)[MARK] === undefined
                && infos(two, PACKAGE_OWNED).length === 1 && infos(two, 'This workspace uses file-based language support').length === 0,
                `beside an ordinary project: ${JSON.stringify({ manifest: isVSXcodes(beside), leftovers: leftoversStay(beside), reloads: reloads(two).length, mark: state(beside)[MARK], said: infos(two, '').map((event) => event.message.slice(0, 90)) })}`);

            // 3. A manifest the deletion fails on (immutable): nothing goes, one warning, and writes go on in that window.
            const locked = withLeftovers(makeWorkspace('managed'));
            runSteps(locked, settled, PERSIST);
            const current = manifestOf(locked);
            expect.that(isVSXcodes(locked) && current !== OUTDATED_MANIFEST, 'the first window did not write the current manifest, which the case needs');
            execFileSync('chflags', ['uchg', path.join(locked.root, 'Package.swift')]);
            let failing;
            try {
                failing = runSteps(locked, [...settled, REMOVE, { kind: 'command', id: 'vsxcode.createFromXcodeproj' }, { kind: 'wait', ms: 1000 }], PERSIST);
            } finally {
                execFileSync('chflags', ['nouchg', path.join(locked.root, 'Package.swift')]);
            }
            failing.forEach((result) => checkNoCrash(result, expect));
            expect.that(manifestOf(locked) === current && leftoversStay(locked) && reloads(failing).length === 0 && state(locked)[MARK] === undefined
                && warnings(failing, 'The generated package was not removed: it could not be deleted (EPERM').length === 1
                && infos(failing, 'Package.swift is already up to date.').length === 1,
                `a deletion that fails: ${JSON.stringify({ manifest: manifestOf(locked) === current, leftovers: leftoversStay(locked), reloads: reloads(failing).length, mark: state(locked)[MARK], warned: warnings(failing, 'The generated package').map((event) => event.message.slice(0, 120)), upToDate: infos(failing, 'Package.swift is already up to date.').length })}`);

            // 4. Removed, then a Package.swift of the user's own written before the next window: what lies beside it stays.
            const rewritten = withLeftovers(makeWorkspace('managed'));
            runSteps(rewritten, [{ kind: 'activate', notices: [{ answer: 'Remove and Reload', when: OFFER }], untilLog: 'removed the generated Package\\.swift', timeoutMs: 120000 }], PERSIST);
            const removedFirst = !there(rewritten, 'Package.swift') && state(rewritten)[MARK] === true;
            fs.writeFileSync(path.join(rewritten.root, 'Package.swift'), OWN_MANIFEST);
            const next = runSteps(rewritten, [{ kind: 'activate', untilLog: 'are kept: the workspace root holds a Package\\.swift again', timeoutMs: 120000 }, { kind: 'wait', ms: 2000 }], PERSIST);
            next.forEach((result) => checkNoCrash(result, expect));
            expect.that(removedFirst && leftoversStay(rewritten) && state(rewritten)[MARK] === undefined && manifestOf(rewritten) === OWN_MANIFEST
                && lines(next, '[package] .build and Package.resolved are kept: the workspace root holds a Package.swift again (not one VSXcode generated)').length === 1,
                `a manifest written after the removal: ${JSON.stringify({ removedFirst, leftovers: leftoversStay(rewritten), mark: state(rewritten)[MARK] })}`);

            // 5. Two removals at once: the second says that one is under way and does nothing.
            const twice = withLeftovers(makeWorkspace('managed'));
            // The first one's step ends at once (no quiet wait), so the second starts while the first waits for its probe.
            const both = runSteps(twice, [...settled, { ...REMOVE, noWait: true, quietMs: 0 }, REMOVE, { kind: 'wait', ms: 1000 }], PERSIST);
            both.forEach((result) => checkNoCrash(result, expect));
            expect.that(!there(twice, 'Package.swift') && state(twice)[MARK] === true && reloads(both).length === 1
                && lines(both, '[package] remove generated package files: a removal is already under way').length === 1 && warnings(both, 'The generated package was not removed').length === 0,
                `two removals at once: ${JSON.stringify({ manifest: there(twice, 'Package.swift'), mark: state(twice)[MARK], reloads: reloads(both).length, underWay: lines(both, 'a removal is already under way').length })}`);

            for (const workspace of made.slice(1)) {
                fs.rmSync(workspace.root, { recursive: true, force: true });
                fs.rmSync(workspace.statePath, { force: true });
            }
            return { workspace: made[0], problems: expect.problems, logs: [...alone, ...two, ...failing, ...next, ...both] };
        }
    },
    {
        name: 'ordinary project: no dialog, everything as before',
        run() {
            const workspace = makeWorkspace('ordinary-fresh');
            const [open] = runPackage(workspace, [{ kind: 'activate' }]);
            const expect = expectations('open');
            checkNoCrash(open, expect);
            expect.that(of(open, 'dialog').length === 0, 'showed the SwiftPM dialog');
            expect.that(SYNC_WATCHERS.every((glob) => syncWatchers(open).includes(glob)), `sync watchers not started (${syncWatchers(open)})`);
            expect.that(of(open, 'setting').some((event) => event.key === 'terminal.integrated.commandsToSkipShell'), 'terminal skip list not updated');
            expect.that(of(open, 'state').some((event) => event.key === 'buildTaskConfig'), 'build tasks not configured');
            expect.that(of(open, 'state').some((event) => event.key === 'swiftFormatProfileMode'), 'swift-format profile not set');
            expect.that(open.changed.includes('Package.swift'), 'Package.swift not generated');
            return { workspace, problems: expect.problems, logs: [open] };
        }
    },
    {
        name: 'an open adds no file to the project, Sync Project Files adds them',
        run() {
            const workspace = makeWorkspace('file-sync');
            const [open, synced] = runPackage(workspace, [{ kind: 'activate' }, { kind: 'command', id: 'vsxcode.syncProjectFiles' }]);
            const expect = expectations('open and Sync Files');
            for (const result of [open, synced]) { checkNoCrash(result, expect); }
            const project = 'FixtureApp.xcodeproj/project.pbxproj';
            const openAdds = [...logLines(open, 'reconcile: added'), ...logLines(open, 'Registered Archive')];
            expect.that(!open.changed.includes(project) && openAdds.length === 0, `the open wrote the project file: ${openAdds.join('; ')}`);
            expect.that(synced.changed.includes(project), 'Sync Files did not write the project file');
            expect.that(logLines(synced, 'reconcile: added Unregistered.swift to MyKit').length === 1, 'Sync Files did not add MyKit/Unregistered.swift');
            expect.that(logLines(synced, 'Registered Archive.xcdatamodeld in MyApp').length === 1, 'Sync Files did not register Archive.xcdatamodeld');
            const notices = of(synced, 'info').map((event) => event.message);
            expect.that(notices.some((message) => message.includes('added 1 Swift file(s)') && message.includes('added 1 Core Data model(s)')),
                `Sync Files' notice: ${notices.join(' | ')}`);
            return { workspace, problems: expect.problems, logs: [open, synced] };
        }
    },
    {
        name: 'project created deeper in the tree after the folder opens: set up as before',
        run() {
            const workspace = makeWorkspace('no-project');
            const [open, created] = runSteps(workspace, [
                { kind: 'activate' },
                {
                    kind: 'fire', glob: '**/*.xcodeproj', event: 'create', relative: 'ios/SyncApp.xcodeproj',
                    write: { relative: 'ios/SyncApp.xcodeproj/project.pbxproj', contents: fs.readFileSync(path.join(FIXTURES, 'pbxproj', 'synchronized.txt'), 'utf8') }
                }
            ]);
            const expect = expectations('nested');
            for (const result of [open, created]) { checkNoCrash(result, expect); }
            expect.that(of(created, 'dialog').length === 0, 'showed the SwiftPM dialog');
            expect.that(of(created, 'setting').some((event) => event.key === 'terminal.integrated.commandsToSkipShell'), 'terminal skip list not updated');
            expect.that(of(created, 'state').some((event) => event.key === 'swiftFormatProfileMode'), 'swift-format profile not set');
            // With no project at the root only the model-contents watcher starts; the Swift and Core Data watchers skip.
            expect.that(syncWatchers(created).includes('**/*.xcdatamodeld/**'), `file sync not started (${syncWatchers(created)})`);
            return { workspace, problems: expect.problems, logs: [open, created] };
        }
    },
    {
        name: 'SwiftPM project, dismissed: nothing changes, asked again',
        run() {
            const workspace = makeWorkspace('swiftpm');
            const initial = hashFiles(workspace.root);
            const [open] = runPackage(workspace, [{ kind: 'activate', answers: [null] }]);
            const [reopen] = runPackage(workspace, [{ kind: 'activate', answers: [null] }]);
            const problems = [];
            for (const [label, result] of [['open', open], ['reopen', reopen]]) {
                const expect = expectations(label);
                checkNoCrash(result, expect);
                const dialogs = of(result, 'dialog');
                expect.that(dialogs.length === 1, `expected one dialog, saw ${dialogs.length}`);
                if (dialogs[0]) {
                    const { detail, items, changedBeforeAnswer, effectsBeforeAnswer } = dialogs[0];
                    expect.that(JSON.stringify(items) === JSON.stringify([FULLY, KEEP]), `options were ${JSON.stringify(items)}`);
                    for (const [relative, backup] of [
                        ['Package.swift', 'Package.swift_backup'],
                        ['.vscode/settings.json', 'settings.json_backup'],
                        ['.vscode/.swift-format', '.swift-format_backup'],
                        ['SampleKit.xcodeproj/project.pbxproj', 'project.pbxproj_backup']
                    ]) {
                        expect.that(detail.includes(path.join(workspace.root, relative)), `detail doesn't list ${relative}`);
                        expect.that(detail.includes(backup), `detail doesn't name ${backup}`);
                    }
                    expect.that(changedBeforeAnswer.length === 0, `files changed before the answer: ${changedBeforeAnswer}`);
                    expect.that(effectsBeforeAnswer === 0, 'settings, state or sync watchers changed before the answer');
                }
                expect.that(of(result, 'setting').length === 0, `setting updates: ${of(result, 'setting').map((event) => event.key)}`);
                expect.that(of(result, 'state').length === 0, `state updates: ${of(result, 'state').map((event) => event.key)}`);
                expect.that(syncWatchers(result).length === 0, `sync watchers started: ${syncWatchers(result)}`);
                problems.push(...expect.problems);
            }
            const after = changedFiles(initial, hashFiles(workspace.root));
            if (after.length > 0) { problems.push(`files changed: ${after}`); }
            return { workspace, problems, logs: [open, reopen] };
        }
    },
    {
        name: 'SwiftPM project, kept: nothing changes, remembered',
        run() {
            const workspace = makeWorkspace('swiftpm');
            const initial = hashFiles(workspace.root);
            const [open, pbxprojEdit, newSwiftFile] = runSteps(workspace, [
                { kind: 'activate', answers: [KEEP] },
                { kind: 'fire', glob: '**/*.pbxproj', event: 'change', relative: 'SampleKit.xcodeproj/project.pbxproj' },
                { kind: 'fire', glob: '**/*.swift', event: 'create', relative: 'Sources/SampleKit/Added.swift', write: { relative: 'Sources/SampleKit/Added.swift', contents: 'struct Added {}\n' } }
            ]);
            const [reopen] = runSteps(workspace, [{ kind: 'activate' }]);
            const expect = expectations('kept');
            for (const result of [open, pbxprojEdit, newSwiftFile, reopen]) { checkNoCrash(result, expect); }
            expect.that(of(open, 'dialog').length === 1, `expected one dialog, saw ${of(open, 'dialog').length}`);
            expect.that(JSON.stringify(JSON.parse(fs.readFileSync(workspace.statePath, 'utf8')).swiftPMProjectChoices) ===
                JSON.stringify({ 'SampleKit.xcodeproj': 'keep' }), 'choice not stored as keep');
            expect.that(syncWatchers(open).length === 0 && syncWatchers(reopen).length === 0, 'sync watchers started');
            expect.that(of(open, 'setting').length === 0 && of(reopen, 'setting').length === 0, 'settings were updated');
            expect.that(pbxprojEdit.changed.length === 0, `a project-file change changed ${pbxprojEdit.changed}`);
            expect.that(newSwiftFile.changed.join() === 'Sources/SampleKit/Added.swift', `a new Swift file changed ${newSwiftFile.changed}`);
            expect.that(of(reopen, 'dialog').length === 0, 'asked again after keep');
            const after = changedFiles(initial, hashFiles(workspace.root)).filter((file) => file !== 'Sources/SampleKit/Added.swift');
            expect.that(after.length === 0, `files changed: ${after}`);
            return { workspace, problems: expect.problems, logs: [open, pbxprojEdit, newSwiftFile, reopen] };
        }
    },
    {
        name: 'SwiftPM project, used fully: backups first, then everything on',
        run() {
            const workspace = makeWorkspace('swiftpm');
            const initial = hashFiles(workspace.root);
            const [open, added] = runPackage(workspace, [
                { kind: 'activate', answers: [FULLY] },
                // File sync handles SwiftPM's ids: a new file in the target folder is registered, once.
                {
                    kind: 'fire', glob: '**/*.swift', event: 'create', relative: 'Sources/SampleKit/Added.swift',
                    write: { relative: 'Sources/SampleKit/Added.swift', contents: 'struct Added {}\n' }
                }
            ]);
            const registered = fs.readFileSync(path.join(workspace.root, 'SampleKit.xcodeproj', 'project.pbxproj'), 'utf8');
            const firstBackups = hashFiles(workspace.root);
            const handWritten = fs.readFileSync(path.join(workspace.root, 'Package.swift_backup'), 'utf8');
            const [reopen, generateFully, restore, generateKeep] = runPackage(workspace, [
                { kind: 'activate' },
                { kind: 'command', id: 'vsxcode.createFromXcodeproj', answers: [FULLY] },
                // The user puts their own manifest back, then switches to keep while a project change arrives during the dialog.
                { kind: 'fire', write: { relative: 'Package.swift', contents: handWritten } },
                {
                    kind: 'command', id: 'vsxcode.createFromXcodeproj',
                    answers: [{ answer: KEEP, during: { glob: '**/*.pbxproj', event: 'change', relative: 'SampleKit.xcodeproj/project.pbxproj' } }]
                }
            ]);
            const expect = expectations('fully');
            for (const result of [open, added, reopen, generateFully, restore, generateKeep]) { checkNoCrash(result, expect); }

            const pairs = [
                ['Package.swift', 'Package.swift_backup'],
                ['.vscode/settings.json', '.vscode/settings.json_backup'],
                ['.vscode/.swift-format', '.vscode/.swift-format_backup'],
                ['SampleKit.xcodeproj/project.pbxproj', 'SampleKit.xcodeproj/project.pbxproj_backup']
            ];
            expect.that(of(open, 'dialog').length === 1, `expected one dialog on open, saw ${of(open, 'dialog').length}`);
            for (const [original, backup] of pairs) {
                expect.that(firstBackups[backup] === initial[original], `${backup} doesn't hold the original ${original}`);
                expect.that(fs.existsSync(path.join(workspace.root, original)), `${original} is gone`);
            }
            expect.that(open.changed.includes('Package.swift'), 'Package.swift not regenerated');
            // File sync must never register the project's files a second time; the backup is a separate file.
            expect.that(!open.changed.includes('SampleKit.xcodeproj/project.pbxproj'), 'opening the folder changed project.pbxproj');
            const occurrences = (pattern) => (registered.match(pattern) || []).length;
            expect.that(added.changed.includes('SampleKit.xcodeproj/project.pbxproj'), 'the new Swift file was not registered');
            expect.that(occurrences(/path = Added\.swift;/g) === 1 && occurrences(/Added\.swift in Sources \*\/ = \{isa = PBXBuildFile;/g) === 1,
                `Added.swift has ${occurrences(/path = Added\.swift;/g)} reference(s) and ${occurrences(/Added\.swift in Sources \*\/ = \{isa = PBXBuildFile;/g)} build file(s)`);
            expect.that(occurrences(/path = SampleKit\.swift;/g) === 1, 'SampleKit.swift is no longer registered exactly once');
            expect.that(of(open, 'quickPick').length === 0, 'asked to overwrite after backing up');
            expect.that(SYNC_WATCHERS.every((glob) => syncWatchers(open).includes(glob)), `sync watchers not started (${syncWatchers(open)})`);
            expect.that(of(open, 'state').some((event) => event.key === 'buildTaskConfig'), 'build tasks not configured');
            expect.that(of(open, 'setting').some((event) => event.key === 'terminal.integrated.commandsToSkipShell'), 'terminal skip list not updated');
            expect.that(of(open, 'state').some((event) => event.key === 'swiftFormatProfileMode'), 'swift-format profile not set');

            expect.that(of(reopen, 'dialog').length === 0, 'asked again after choosing fully');
            expect.that(SYNC_WATCHERS.every((glob) => syncWatchers(reopen).includes(glob)), 'sync watchers not started on reopen');

            expect.that(of(generateFully, 'dialog').length === 1, 'the Generate command did not ask');
            expect.that(of(generateFully, 'quickPick').length === 0, 'the Generate command asked to overwrite after backing up');
            for (const [original, backup] of pairs) {
                expect.that(generateFully.hashes[`${backup}-2`] !== undefined, `no ${backup}-2`);
                expect.that(generateFully.hashes[backup] === firstBackups[backup], `${backup} changed`);
            }

            expect.that(of(generateKeep, 'dialog').length === 1, 'the Generate command did not ask again');
            const disposed = of(generateKeep, 'watcherDisposed').map((event) => event.glob);
            expect.that(SYNC_WATCHERS.every((glob) => disposed.includes(glob)), `sync watchers not stopped (${disposed})`);
            // The regeneration the project change queued during the dialog must not write once keep is chosen.
            expect.that(generateKeep.changed.length === 0, `keep changed ${generateKeep.changed}`);
            expect.that(JSON.parse(fs.readFileSync(workspace.statePath, 'utf8')).swiftPMProjectChoices['SampleKit.xcodeproj'] === 'keep',
                'switching to keep was not stored');
            return { workspace, problems: expect.problems, logs: [open, added, reopen, generateFully, restore, generateKeep] };
        }
    },
    {
        name: 'SwiftPM project, used fully from Generate while the project changes: Package.swift follows the change',
        run() {
            const workspace = makeWorkspace('swiftpm');
            const original = fs.readFileSync(path.join(workspace.root, 'SampleKit.xcodeproj', 'project.pbxproj'), 'utf8');
            // An iOS deployment target, which Package.swift lists as a platform. Build settings don't reach Package.swift for
            // this project's ids yet, and generation replaces the macOS version with the host's.
            const edited = original.replace('MACOSX_DEPLOYMENT_TARGET = 10.13;', 'MACOSX_DEPLOYMENT_TARGET = 10.13;\n\t\t\t\tIPHONEOS_DEPLOYMENT_TARGET = 15.0;');
            const projectChange = { glob: '**/*.pbxproj', event: 'change', relative: 'SampleKit.xcodeproj/project.pbxproj' };
            const [open, generate] = runSteps(workspace, [
                { kind: 'activate', answers: [null] },
                // Xcode saves the edit while the Generate dialog is open.
                {
                    kind: 'command', id: 'vsxcode.createFromXcodeproj',
                    answers: [{ answer: FULLY, during: { ...projectChange, write: { relative: projectChange.relative, contents: edited } } }]
                }
            ]);
            const expect = expectations('fully from Generate');
            for (const result of [open, generate]) { checkNoCrash(result, expect); }
            expect.that(edited !== original, 'the project edit matched nothing');
            expect.that(of(generate, 'dialog').length === 1, `expected one dialog, saw ${of(generate, 'dialog').length}`);
            expect.that(fs.readFileSync(path.join(workspace.root, 'Package.swift'), 'utf8').includes('.iOS('),
                'Package.swift misses the project edit saved while the dialog was open');
            return { workspace, problems: expect.problems, logs: [open, generate] };
        }
    },
    {
        name: 'SwiftPM project in the JSON format, used fully: project.xcproj listed and backed up',
        run() {
            const workspace = makeWorkspace('swiftpm-json');
            const initial = hashFiles(workspace.root);
            const [open] = runPackage(workspace, [{ kind: 'activate', answers: [FULLY] }]);
            const expect = expectations('JSON fully');
            checkNoCrash(open, expect);
            const dialogs = of(open, 'dialog');
            expect.that(dialogs.length === 1, `expected one dialog, saw ${dialogs.length}`);
            if (dialogs[0]) {
                expect.that(dialogs[0].detail.includes(path.join(workspace.root, 'SampleKit.xcodeproj', 'project.xcproj')), "the dialog doesn't list project.xcproj");
                expect.that(dialogs[0].detail.includes('project.xcproj_backup'), "the dialog doesn't name project.xcproj_backup");
                expect.that(!dialogs[0].detail.includes('project.pbxproj'), 'the dialog lists a project.pbxproj the bundle lacks');
            }
            expect.that(open.hashes['SampleKit.xcodeproj/project.xcproj_backup'] === initial['SampleKit.xcodeproj/project.xcproj'],
                "project.xcproj_backup doesn't hold the original project.xcproj");
            expect.that(open.changed.includes('Package.swift'), 'Package.swift not regenerated');
            expect.that(SYNC_WATCHERS.every((glob) => syncWatchers(open).includes(glob)), `sync watchers not started (${syncWatchers(open)})`);
            return { workspace, problems: expect.problems, logs: [open] };
        }
    },
    {
        name: 'JSON project: a setting command writes only a changed text, which xcprojformatter leaves as it is',
        run() {
            const workspace = makeWorkspace('ordinary-json');
            const projectFile = 'SyncApp.xcodeproj/project.xcproj';
            // The file gets a bundle id the sidebar hasn't seen, so the command's own early return can't hide a write.
            const renamed = replaceOnce(SYNC_APP_JSON, '"com.example.SyncApp"', '"com.example.Renamed"');
            const [open, edited, unchanged, changed] = runSteps(workspace, [
                { kind: 'activate' },
                { kind: 'fire', write: { relative: projectFile, contents: renamed } },
                { kind: 'command', id: 'vsxcode.sidebar.changeBundleId', inputs: ['com.example.Renamed'] },
                { kind: 'command', id: 'vsxcode.sidebar.changeBundleId', inputs: ['com.example.BrandNew'] }
            ]);
            const expect = expectations('setting');
            for (const result of [open, edited, unchanged, changed]) { checkNoCrash(result, expect); }
            expect.that(of(unchanged, 'inputBox').length === 1 && of(changed, 'inputBox').length === 1, 'the command asked for no bundle id');
            expect.that(!unchanged.changed.includes(projectFile), 'the unchanged value rewrote project.xcproj');
            expect.that(unchanged.times[projectFile] === edited.times[projectFile], 'the unchanged value touched project.xcproj');
            // With nothing written there's no watcher event, so the command reloads the sidebar's data itself.
            expect.that(logLines(unchanged, 'already holds that value').length === 1 && logLines(unchanged, '[sidebar] project data loaded').length === 1,
                "the unchanged value didn't reload the sidebar");
            expect.that(changed.changed.includes(projectFile), 'the new value was not written');
            const text = fs.readFileSync(path.join(workspace.root, projectFile), 'utf8');
            expect.that(text.includes('"com.example.BrandNew"') && !text.includes('"com.example.Renamed"'), 'project.xcproj misses the new bundle id');
            expect.that(xcprojCanonical(path.join(workspace.root, 'SyncApp.xcodeproj')) === text, 'xcprojformatter changes the written project.xcproj');
            for (const result of [unchanged, changed]) {
                expect.that(of(result, 'notice').length === 0 && of(result, 'error').length === 0,
                    `the command warned: ${[...of(result, 'notice'), ...of(result, 'error')].map((event) => event.message)}`);
            }
            return { workspace, problems: expect.problems, logs: [open, edited, unchanged, changed] };
        }
    },
    {
        name: "a bundle id formula, as in Xcode 27's untitled app projects: the box edits the formula and notes the resolved id",
        run() {
            const workspace = makeWorkspace('ordinary-json');
            const projectFile = 'SyncApp.xcodeproj/project.xcproj';
            const formula = 'devplaceholder.$(PROJECT_UNIQUE_VALUE:identifier).$(PRODUCT_NAME:rfc1034identifier)';
            // Recorded from xcodebuild -showBuildSettings on Xcode 27.2: :identifier turns a leading digit and punctuation into `_`.
            const resolved = 'devplaceholder._F3c_41e2_Sample.SyncApp';
            const text = replaceOnce(replaceOnce(SYNC_APP_JSON, '"com.example.SyncApp"', JSON.stringify(formula)),
                '    "IPHONEOS_DEPLOYMENT_TARGET": "18.0",\n', '    "IPHONEOS_DEPLOYMENT_TARGET": "18.0",\n    "PROJECT_UNIQUE_VALUE": "9F3c-41e2.Sample",\n');
            fs.writeFileSync(path.join(workspace.root, projectFile), text);
            const [open, ask] = runSteps(workspace, [
                { kind: 'activate' },
                // Escape: the box's contents are the check, and nothing may be written.
                { kind: 'command', id: 'vsxcode.sidebar.changeBundleId', inputs: [] }
            ]);
            const expect = expectations('formula');
            for (const result of [open, ask]) { checkNoCrash(result, expect); }
            const box = of(ask, 'inputBox')[0];
            expect.that(box !== undefined, 'the command showed no input box');
            if (box) {
                expect.that(box.value === formula, `the box opened with ${JSON.stringify(box.value)}, not the formula`);
                expect.that(box.prompt === `Bundle Identifier · Resolved: ${resolved}`, `the box's prompt was ${JSON.stringify(box.prompt)}`);
            }
            expect.that(logLines(open, `bundle id resolved: ${resolved}`).length === 1, 'the sidebar logged no resolved bundle id');
            expect.that(!ask.changed.includes(projectFile), 'escaping the box changed project.xcproj');
            return { workspace, problems: expect.problems, logs: [open, ask] };
        }
    },
    {
        name: "the product is named as Xcode names it, not by the target's productName field, and a stored name follows the project",
        run() {
            const expect = expectations('product name');
            const projectPath = 'SyncApp.xcodeproj/project.pbxproj';
            // As Xcode 27's app template leaves it: the field says MyApp, the target is SyncApp and PRODUCT_NAME is $(TARGET_NAME).
            const project = replaceOnce(SYNC_APP_PBXPROJ, 'productName = SyncApp;', 'productName = MyApp;');
            const workspace = makeWorkspace('ordinary');
            fs.writeFileSync(path.join(workspace.root, projectPath), project);
            const state = () => JSON.parse(fs.readFileSync(workspace.statePath, 'utf8'));
            const [open] = runSteps(workspace, [{ kind: 'activate' }]);
            checkNoCrash(open, expect);
            expect.that((state().buildTaskConfig || {}).productName === 'SyncApp',
                `the selection stored for a new workspace names the product ${JSON.stringify((state().buildTaskConfig || {}).productName)}`);

            // The selection as an earlier version stored it, by the field; then the setting itself changes in the project file.
            fs.writeFileSync(workspace.statePath, JSON.stringify({ ...state(), buildTaskConfig: { ...state().buildTaskConfig, productName: 'MyApp' } }));
            const literal = 'PRODUCT_NAME = "$(TARGET_NAME)";';
            expect.that(project.split(literal).length === 3, "the fixture's target does not set PRODUCT_NAME in two configurations");
            const [reopen, edited] = runSteps(workspace, [
                { kind: 'activate' },
                { kind: 'fire', glob: '**/*.pbxproj', event: 'change', relative: projectPath, write: { relative: projectPath, contents: project.split(literal).join('PRODUCT_NAME = Renamed;') } }
            ]);
            for (const result of [reopen, edited]) { checkNoCrash(result, expect); }
            expect.that(logLines(reopen, 'SyncApp builds SyncApp, not MyApp: the stored selection follows').length === 1 && of(reopen, 'state').some((event) => event.key === 'buildTaskConfig'),
                'a selection stored with the field\'s name was not corrected when the workspace opened');
            expect.that(logLines(edited, 'SyncApp builds Renamed, not SyncApp: the stored selection follows').length === 1 && state().buildTaskConfig.productName === 'Renamed',
                `after PRODUCT_NAME changed in the project file the stored product is ${JSON.stringify(state().buildTaskConfig.productName)}`);
            return { workspace, problems: expect.problems, logs: [open, reopen, edited] };
        }
    },
    {
        name: "the build configuration: picked among the project's own, stored with the product name it builds, and kept by the build-task wizard, in both formats",
        run() {
            const expect = expectations('build configuration');
            const simulator = availableSimulatorName();
            const logs = [];
            for (const [kind, projectPath, project] of [
                ['ordinary', 'SyncApp.xcodeproj/project.pbxproj',
                    replaceInObject(SYNC_APP_PBXPROJ, RELEASE_OF_TARGET, 'PRODUCT_NAME = "$(TARGET_NAME)";', 'PRODUCT_NAME = SyncAppRelease;')],
                // A plain key wins over a [config=…] one in Xcode's lowering, so both configurations get one of their own.
                ['ordinary-json', 'SyncApp.xcodeproj/project.xcproj',
                    replaceOnce(SYNC_APP_JSON, '"PRODUCT_NAME": "$(TARGET_NAME)",', '"PRODUCT_NAME[config=Debug]": "$(TARGET_NAME)",\n        "PRODUCT_NAME[config=Release]": "SyncAppRelease",')]
            ]) {
                const workspace = makeWorkspace(kind);
                fs.writeFileSync(path.join(workspace.root, projectPath), project);
                const stored = () => JSON.parse(fs.readFileSync(workspace.statePath, 'utf8')).buildTaskConfig || {};
                const [open] = runSteps(workspace, [{ kind: 'activate' }]);
                checkNoCrash(open, expect);
                expect.that(stored().buildConfiguration === undefined && stored().productName === 'SyncApp',
                    `${kind}: a new workspace stored the configuration ${JSON.stringify(stored().buildConfiguration)} and the product ${JSON.stringify(stored().productName)}`);
                const [reopen, picked] = runSteps(workspace, [
                    { kind: 'activate' },
                    { kind: 'command', id: 'vsxcode.sidebar.changeBuildConfiguration', inputs: ['Release'] }
                ]);
                for (const result of [reopen, picked]) { checkNoCrash(result, expect); }
                const offered = of(picked, 'createQuickPick')[0];
                expect.that(offered !== undefined && JSON.stringify(offered.labels) === '["Debug","Release"]',
                    `${kind}: the picker offered ${JSON.stringify(offered && offered.labels)}`);
                expect.that(logLines(picked, '[build-configuration] Build and Build & Run build Release').length === 1
                    && stored().buildConfiguration === 'Release' && stored().productName === 'SyncAppRelease',
                    `${kind}: after picking Release the selection holds ${JSON.stringify(stored().buildConfiguration)} and ${JSON.stringify(stored().productName)}`);
                const [, configured] = runSteps(workspace, [
                    { kind: 'activate' },
                    { kind: 'command', id: 'vsxcode.generateBuildTasks', inputs: simulator ? [simulator] : [] }
                ]);
                checkNoCrash(configured, expect);
                expect.that(of(configured, 'state').some((event) => event.key === 'buildTaskConfig'), `${kind}: the build-task wizard stored nothing`);
                expect.that(stored().buildConfiguration === 'Release' && stored().productName === 'SyncAppRelease',
                    `${kind}: after the wizard the selection holds ${JSON.stringify(stored().buildConfiguration)} and ${JSON.stringify(stored().productName)}`);
                logs.push(open, reopen, picked, configured);
            }
            return { problems: expect.problems, logs };
        }
    },
    {
        name: 'a Mac-only project without a configuration named Debug: auto-configure and the build-task wizard read its platforms in its own configuration',
        run() {
            const expect = expectations('Mac-only, no Debug');
            // SyncApp for the Mac alone: its configurations Dev and Prod at both levels, Prod the default, SDKROOT macosx.
            const project = SYNC_APP_PBXPROJ.split('name = Debug;').join('name = Dev;').split('name = Release;').join('name = Prod;')
                .split('defaultConfigurationName = Release;').join('defaultConfigurationName = Prod;').split('SDKROOT = iphoneos;').join('SDKROOT = macosx;');
            const count = (text) => project.split(text).length - 1;
            expect.that(count('name = Dev;') === 2 && count('name = Prod;') === 2 && count('defaultConfigurationName = Prod;') === 2 && count('SDKROOT = macosx;') === 2
                && !/name = (?:Debug|Release);|SDKROOT = iphoneos;/.test(project), "the fixture's replacements did not land as planned");
            const workspace = makeWorkspace('ordinary-fresh');
            fs.writeFileSync(path.join(workspace.root, 'SyncApp.xcodeproj', 'project.pbxproj'), project);
            const stored = () => { try { return JSON.parse(fs.readFileSync(workspace.statePath, 'utf8')).buildTaskConfig || {}; } catch { return {}; } };
            const [open] = runSteps(workspace, [{ kind: 'activate', untilLog: 'defines no configuration Debug: Dev is selected in its place', timeoutMs: 120000 }]);
            checkNoCrash(open, expect);
            const first = stored();
            expect.that(first.destinationType === 'mac' && first.simulatorDevice === 'My Mac' && first.buildConfiguration === 'Dev'
                && logLines(open, '[build-configuration] SyncApp.xcodeproj defines no configuration Debug: Dev is selected in its place').length === 1,
                `auto-configure stored ${JSON.stringify({ destinationType: first.destinationType, device: first.simulatorDevice, configuration: first.buildConfiguration })}`);
            const [, configured] = runSteps(workspace, [{ kind: 'activate' }, { kind: 'command', id: 'vsxcode.generateBuildTasks', inputs: ['My Mac'] }]);
            checkNoCrash(configured, expect);
            const devicePick = of(configured, 'quickPick').find((event) => (event.labels || []).includes('My Mac'));
            expect.that(devicePick !== undefined && of(configured, 'state').some((event) => event.key === 'buildTaskConfig') && stored().destinationType === 'mac',
                // Counts only: the device pick lists this Mac's own devices by name.
                `the build-task wizard ${devicePick ? 'offered' : 'did not offer'} My Mac among ${of(configured, 'quickPick').map((event) => (event.labels || []).length).join(', ') || 'no'} item(s) and stored ${JSON.stringify(stored().destinationType)}`);
            return { workspace, problems: expect.problems, logs: [open, configured] };
        }
    },
    {
        name: "a stored build configuration the project doesn't define is replaced when the workspace opens, and when a project-file change removes the selected one, in both formats",
        run() {
            const expect = expectations('configuration gone');
            const logs = [];
            for (const [kind, projectPath, glob, project, renamed] of [
                ['ordinary', 'SyncApp.xcodeproj/project.pbxproj', '**/*.pbxproj', SYNC_APP_PBXPROJ,
                    replaceInObject(replaceInObject(SYNC_APP_PBXPROJ, RELEASE_OF_PROJECT, 'name = Release;', 'name = Production;'),
                        RELEASE_OF_TARGET, 'name = Release;', 'name = Production;').split('defaultConfigurationName = Release;').join('defaultConfigurationName = Production;')],
                ['ordinary-json', 'SyncApp.xcodeproj/project.xcproj', '**/*.xcproj', SYNC_APP_JSON,
                    replaceOnce(replaceOnce(SYNC_APP_JSON, '"default-configuration": "Release",', '"default-configuration": "Production",'),
                        '    "Debug",\n    "Release",\n', '    "Debug",\n    "Production",\n')]
            ]) {
                const workspace = makeWorkspace(kind);
                const state = () => JSON.parse(fs.readFileSync(workspace.statePath, 'utf8'));
                const [open] = runSteps(workspace, [{ kind: 'activate' }]);
                checkNoCrash(open, expect);
                // A selection stored for a configuration this project lacks (another project's, or one since deleted).
                fs.writeFileSync(workspace.statePath, JSON.stringify({ ...state(), buildTaskConfig: { ...state().buildTaskConfig, buildConfiguration: 'Staging' } }));
                const [reopen, picked, removed] = runSteps(workspace, [
                    { kind: 'activate' },
                    { kind: 'command', id: 'vsxcode.sidebar.changeBuildConfiguration', inputs: ['Release'] },
                    { kind: 'fire', glob, event: 'change', relative: projectPath, write: { relative: projectPath, contents: renamed } }
                ]);
                for (const result of [reopen, picked, removed]) { checkNoCrash(result, expect); }
                expect.that(logLines(reopen, 'defines no configuration Staging: Debug is selected in its place').length === 1
                    && of(reopen, 'state').some((event) => event.key === 'buildTaskConfig'),
                    `${kind}: a stored configuration the project lacks was not replaced when the workspace opened`);
                expect.that(logLines(picked, 'Build and Build & Run build Release').length === 1, `${kind}: Release could not be picked`);
                expect.that(logLines(removed, 'defines no configuration Release: Debug is selected in its place').length === 1
                    && state().buildTaskConfig.buildConfiguration === 'Debug',
                    `${kind}: after the project dropped Release the selection holds ${JSON.stringify(state().buildTaskConfig.buildConfiguration)}`);
                expect.that(project !== renamed, `${kind}: the renamed project is the fixture itself`);
                logs.push(open, reopen, picked, removed);
            }
            return { problems: expect.problems, logs };
        }
    },
    {
        name: "bundle ids that differ per configuration: a pick is no rename, a rename of the selected configuration's id is, in both formats",
        run() {
            const expect = expectations('rename per configuration');
            const logs = [];
            const RELEASE_ID = 'com.example.SyncApp.release';
            const RENAMED_ID = 'com.example.SyncApp.release2';
            for (const [kind, projectPath, glob, project] of [
                ['ordinary', 'SyncApp.xcodeproj/project.pbxproj', '**/*.pbxproj',
                    replaceInObject(SYNC_APP_PBXPROJ, RELEASE_OF_TARGET, 'PRODUCT_BUNDLE_IDENTIFIER = com.example.SyncApp;', `PRODUCT_BUNDLE_IDENTIFIER = ${RELEASE_ID};`)],
                ['ordinary-json', 'SyncApp.xcodeproj/project.xcproj', '**/*.xcproj',
                    replaceOnce(SYNC_APP_JSON, '"PRODUCT_BUNDLE_IDENTIFIER": "com.example.SyncApp",',
                        `"PRODUCT_BUNDLE_IDENTIFIER[config=Debug]": "com.example.SyncApp",\n        "PRODUCT_BUNDLE_IDENTIFIER[config=Release]": "${RELEASE_ID}",`)]
            ]) {
                expect.that(JSON.stringify(bundleIdsInEveryConfiguration(project, 'SyncApp')) === JSON.stringify(['com.example.SyncApp', RELEASE_ID]),
                    `${kind}: the ids in every configuration are ${JSON.stringify(bundleIdsInEveryConfiguration(project, 'SyncApp'))}`);
                const workspace = makeWorkspace(kind);
                fs.writeFileSync(path.join(workspace.root, projectPath), project);
                const renamed = project.split(RELEASE_ID).join(RENAMED_ID);
                const [open, picked, rename, same] = runSteps(workspace, [
                    { kind: 'activate' },
                    { kind: 'command', id: 'vsxcode.sidebar.changeBuildConfiguration', inputs: ['Release'] },
                    // The first save after the pick renames the Release id: told apart from the pick, which changed no file.
                    { kind: 'fire', glob, event: 'change', relative: projectPath, write: { relative: projectPath, contents: renamed } },
                    // Saved again as it is: no rename.
                    { kind: 'fire', glob, event: 'change', relative: projectPath, write: { relative: projectPath, contents: renamed } }
                ]);
                for (const result of [open, picked, rename, same]) { checkNoCrash(result, expect); }
                const prompts = (result) => of(result, 'notice').filter((event) => event.message.startsWith('Bundle id changed'));
                expect.that(logLines(picked, 'Build and Build & Run build Release').length === 1, `${kind}: Release could not be picked`);
                expect.that([open, picked, same].every((result) => prompts(result).length === 0),
                    `${kind}: a bundle-id prompt came without a rename: ${[open, picked, same].flatMap(prompts).map((event) => event.message).join(' | ')}`);
                expect.that(prompts(rename).length === 1 && prompts(rename)[0].message.startsWith(`Bundle id changed: ${RELEASE_ID} → ${RENAMED_ID}.`),
                    `${kind}: renaming the Release id brought ${JSON.stringify(prompts(rename).map((event) => event.message))}`);
                logs.push(open, picked, rename, same);
            }
            return { problems: expect.problems, logs };
        }
    },
    {
        name: 'a stored simulator that is no longer there is replaced when the workspace opens',
        run() {
            const expect = expectations('stored simulator');
            const REPLACED = 'is not among the available ones';
            // An identifier no simulator has, in the form simctl gives them.
            const GONE = '00000000-0000-4000-8000-00000000DEAD';
            const listed = availableSimulators();
            const logs = [];
            // In in-memory mode (the rule's own answer for this folder) and in package mode (no sourcekit-lsp to find).
            for (const [mode, runIn] of [['in-memory', runSteps], ['package', runPackage]]) {
                const workspace = makeWorkspace('ordinary');
                const state = () => JSON.parse(fs.readFileSync(workspace.statePath, 'utf8'));
                const selection = () => state().buildTaskConfig || {};
                const store = (patch) => fs.writeFileSync(workspace.statePath, JSON.stringify({ ...state(), buildTaskConfig: { ...selection(), ...patch } }));
                const open = (label) => {
                    const [result] = runIn(workspace, [{ kind: 'activate' }]);
                    checkNoCrash(result, expect);
                    logs.push(result);
                    expect.that(swiftSettings(result).length === 0, `${mode}, ${label}: a Swift setting was written: ${swiftSettings(result).join(', ')}`);
                    return result;
                };
                const stored = (result) => of(result, 'state').some((event) => event.key === 'buildTaskConfig');

                const first = open('a new workspace');
                const chosen = selection();
                expect.that(chosen.destinationType === 'simulator' && listed.has(chosen.simulatorUdid) && listed.get(chosen.simulatorUdid) === chosen.simulatorDevice,
                    `${mode}: the first window did not select an available simulator, which this scenario needs (${listed.size} listed)`);
                expect.that(logLines(first, REPLACED).length === 0, `${mode}: a selection just made was replaced`);

                // The simulator is gone, as after an Xcode upgrade that took its system along: its name is still one a simulator has.
                store({ simulatorUdid: GONE });
                const reopen = open('the stored simulator gone');
                const replaced = selection();
                expect.that(replaced.simulatorUdid !== GONE && listed.has(replaced.simulatorUdid), `${mode}: the identifier stored after the window is not one simctl lists as available`);
                expect.that(replaced.simulatorDevice === chosen.simulatorDevice && listed.get(replaced.simulatorUdid) === chosen.simulatorDevice, `${mode}: the simulator selected in its place is not one of the same name`);
                expect.that(['projectFile', 'targetName', 'schemeName', 'productName', 'destinationType'].every((field) => replaced[field] === chosen[field]),
                    `${mode}: the project, target, scheme, product or kind of destination changed with the simulator`);
                expect.that(logLines(reopen, REPLACED).length === 1 && stored(reopen), `${mode}: ${logLines(reopen, REPLACED).length} log line(s) about the replaced simulator, not one`);

                // A window after that finds nothing to do.
                const before = JSON.stringify(selection());
                const again = open('a further window');
                expect.that(logLines(again, REPLACED).length === 0 && !stored(again) && JSON.stringify(selection()) === before, `${mode}: a further window changed or logged something`);

                if (mode === 'package') { continue; }

                // No simulator has its name either: an iPhone, as a workspace without a selection gets.
                store({ simulatorUdid: GONE, simulatorDevice: 'A simulator nobody has' });
                const renamed = open('the stored simulator and its name gone');
                const other = selection();
                const anyPhone = [...listed.values()].some((name) => name.startsWith('iPhone'));
                expect.that(listed.has(other.simulatorUdid) && listed.get(other.simulatorUdid) === other.simulatorDevice && (!anyPhone || other.simulatorDevice.startsWith('iPhone'))
                    && logLines(renamed, REPLACED).length === 1,
                    `${mode}: with its name gone too, the stored simulator was not replaced by an available one${anyPhone ? ' whose name begins with iPhone' : ''}`);

                // My Mac and a physical device are no simulators: left as they are.
                for (const [label, patch] of [
                    ['My Mac', { destinationType: 'mac', isPhysicalDevice: false, simulatorDevice: 'My Mac', simulatorUdid: '' }],
                    ['a physical device', { destinationType: 'device', isPhysicalDevice: true, simulatorDevice: 'My iPhone', simulatorUdid: '00000000-0000000000000002', deviceIdentifier: 'A0000000-0000-0000-0000-000000000002' }]
                ]) {
                    store(patch);
                    const kept = JSON.stringify(selection());
                    const result = open(label);
                    expect.that(logLines(result, REPLACED).length === 0 && !stored(result) && JSON.stringify(selection()) === kept, `${mode}: a stored selection of ${label} was changed or logged about`);
                }
            }
            return { workspace: undefined, problems: expect.problems, logs };
        }
    },
    {
        name: 'the device picker opened while the sidebar reloads still lists My Mac',
        run() {
            const workspace = makeWorkspace('ordinary-json');
            const projectFile = 'SyncApp.xcodeproj/project.xcproj';
            // A project that builds for macOS too, so the picker owes it a My Mac entry.
            fs.writeFileSync(path.join(workspace.root, projectFile), replaceOnce(SYNC_APP_JSON, '    "SDKROOT": "iphoneos",\n',
                '    "SDKROOT": "iphoneos",\n    "SUPPORTED_PLATFORMS": "iphoneos iphonesimulator macosx",\n'));
            const [open, changed, picker] = runSteps(workspace, [
                { kind: 'activate' },
                // Drops the sidebar's data, and with no tree drawn nothing reloads it, as with the view hidden.
                { kind: 'fire', glob: '**/*.xcproj', event: 'change', relative: projectFile },
                { kind: 'command', id: 'vsxcode.sidebar.selectSimulator', inputs: [] }
            ]);
            const expect = expectations('device picker');
            for (const result of [open, changed, picker]) { checkNoCrash(result, expect); }
            const pickers = of(picker, 'createQuickPick');
            expect.that(pickers.length === 1, `expected one picker, saw ${pickers.length}`);
            if (pickers[0]) {
                // A count, not labels: the other entries are this Mac's paired devices, whose names are private.
                expect.that(pickers[0].labels.includes('My Mac'), `the picker lists no My Mac among its ${pickers[0].labels.length} entries`);
            }
            return { workspace, problems: expect.problems, logs: [open, changed, picker] };
        }
    },
    {
        name: 'package mode without the Swift extension: one notice, none of its settings written, Package.swift generated',
        run() {
            const workspace = makeWorkspace('ordinary-fresh');
            // A block an earlier version wrote into the Swift extension's server arguments, which VSXcode moves out when it can.
            const developerDir = spawnSync('/usr/bin/xcode-select', ['-p'], { encoding: 'utf8' }).stdout.trim();
            const { sourceKitLSPArguments } = require(path.join(__dirname, '..', 'out', 'utils', 'sourceKitLSP.js'));
            fs.writeFileSync(path.join(workspace.root, '.vscode', 'settings.json'),
                JSON.stringify({ 'swift.sourcekit-lsp.serverArguments': [...sourceKitLSPArguments('simulator', developerDir, '17.0'), '--the-user-own'] }, null, 4));
            const simulator = availableSimulatorName();
            const expect = expectations('without');
            const [open, picked] = runPackage(workspace, [
                { kind: 'activate' },
                { kind: 'command', id: 'vsxcode.sidebar.selectSimulator', inputs: simulator ? [simulator] : [] }
            ], { missingExtensions: [SWIFT_EXTENSION] });
            for (const result of [open, picked]) { checkNoCrash(result, expect); }
            const notices = swiftNotices(open);
            expect.that(notices.length === 1, `expected one notice about the Swift extension, saw ${notices.length}`);
            expect.that(notices[0] && JSON.stringify(notices[0].items) === JSON.stringify([SHOW_EXTENSION, NOT_AGAIN]), `its buttons were ${JSON.stringify(notices[0] && notices[0].items)}`);
            expect.that(swiftSettings(open).length === 0 && swiftSettings(picked).length === 0, `settings of the Swift extension's were written: ${[...swiftSettings(open), ...swiftSettings(picked)]}`);
            expect.that(of(open, 'notice').every((event) => !event.message.includes('SourceKit-LSP')), `a warning was shown: ${of(open, 'notice').map((event) => event.message)}`);
            expect.that(open.changed.includes('Package.swift'), 'Package.swift not generated');
            expect.that(of(open, 'command').length === 0, `ran ${of(open, 'command').map((event) => event.id)} unasked`);
            expect.that(simulator !== undefined && swiftNotices(picked).length === 0, 'a second configuration in the same window showed the notice again');
            expect.that(logLines(open, 'the Swift extension is not installed or not enabled').length === 1, 'the log does not say once why nothing is configured');

            // With the extension there, the same workspace gets the block and the old one moved, and no notice.
            const withIt = makeWorkspace('ordinary-fresh');
            fs.copyFileSync(path.join(workspace.root, '.vscode', 'settings.json'), path.join(withIt.root, '.vscode', 'settings.json'));
            const [there] = runPackage(withIt, [{ kind: 'activate' }]);
            checkNoCrash(there, expect);
            expect.that(swiftNotices(there).length === 0, 'the notice was shown although the Swift extension is there');
            expect.that(swiftSettings(there).includes('swift.buildArguments') && swiftSettings(there).includes('swift.sourcekit-lsp.serverArguments'),
                `with the extension there the settings written were ${swiftSettings(there)}`);
            fs.rmSync(withIt.root, { recursive: true, force: true });
            fs.rmSync(withIt.statePath, { force: true });
            return { workspace, problems: expect.problems, logs: [open, picked, there] };
        }
    },
    {
        name: "the notice's buttons: the extension's page is opened, and Don't Show Again holds in a later window",
        run() {
            const workspace = makeWorkspace('ordinary-fresh');
            const globalStatePath = `${workspace.statePath}.global.json`;
            const expect = expectations('buttons');
            const options = { missingExtensions: [SWIFT_EXTENSION], globalStatePath };
            const [shown] = runPackage(workspace, [{ kind: 'activate', notices: [{ answer: SHOW_EXTENSION, when: 'Swift extension' }] }], options);
            const [dismissed] = runPackage(workspace, [{ kind: 'activate', notices: [{ answer: NOT_AGAIN, when: 'Swift extension' }] }], options);
            const [later] = runPackage(workspace, [{ kind: 'activate' }], options);
            for (const result of [shown, dismissed, later]) { checkNoCrash(result, expect); }
            const opened = of(shown, 'command');
            expect.that(opened.length === 1 && opened[0].id === 'extension.open' && JSON.stringify(opened[0].args) === JSON.stringify([SWIFT_EXTENSION]),
                `Show Extension ran ${JSON.stringify(opened.map((event) => [event.id, event.args]))}`);
            expect.that(swiftNotices(dismissed).length === 1, 'a new window after Show Extension did not show the notice again');
            expect.that(of(dismissed, 'command').length === 0, "Don't Show Again ran a command");
            expect.that(swiftNotices(later).length === 0, "the notice came back in a later window after Don't Show Again");
            expect.that(logLines(later, 'the Swift extension is not installed or not enabled').length === 1, 'the later window does not log why nothing is configured');
            fs.rmSync(globalStatePath, { force: true });
            return { workspace, problems: expect.problems, logs: [shown, dismissed, later] };
        }
    },
    {
        name: 'the Swift extension appears while the window is open: its settings are written once',
        run() {
            const workspace = makeWorkspace('ordinary-fresh');
            const expect = expectations('appears');
            const [open, appeared, again] = runPackage(workspace, [
                { kind: 'activate' },
                { kind: 'extensions', appear: [SWIFT_EXTENSION] },
                { kind: 'extensions' }
            ], { missingExtensions: [SWIFT_EXTENSION] });
            for (const result of [open, appeared, again]) { checkNoCrash(result, expect); }
            expect.that(swiftSettings(open).length === 0, `settings written before it appeared: ${swiftSettings(open)}`);
            expect.that(JSON.stringify(swiftSettings(appeared)) === JSON.stringify(['swift.buildArguments']), `when it appeared the settings written were ${JSON.stringify(swiftSettings(appeared))}`);
            expect.that(swiftNotices(appeared).length === 0, 'the notice was shown when the extension appeared');
            expect.that(swiftSettings(again).length === 0 && logLines(again, 'the Swift extension is there now').length === 0,
                `a report with nothing changed wrote ${swiftSettings(again)}`);
            return { workspace, problems: expect.problems, logs: [open, appeared, again] };
        }
    },
    {
        name: 'SwiftPM project, kept: a device pick, the build-task wizard and the Swift extension appearing write nothing',
        run() {
            const expect = expectations('kept');
            const simulator = availableSimulatorName();
            // A selection stored while the project was used fully: with one, a device pick configures in a kept workspace
            // too, which without the Swift extension must stay silent there.
            const managed = makeWorkspace('swiftpm');
            runSteps(managed, [{ kind: 'activate', answers: [FULLY] }]);
            const stored = JSON.parse(fs.readFileSync(managed.statePath, 'utf8')).buildTaskConfig;
            fs.rmSync(managed.root, { recursive: true, force: true });
            fs.rmSync(managed.statePath, { force: true });
            const workspace = makeWorkspace('swiftpm');
            fs.writeFileSync(workspace.statePath, JSON.stringify({ buildTaskConfig: stored }));
            const initial = hashFiles(workspace.root);
            const [open, picked, appeared] = runSteps(workspace, [
                { kind: 'activate', answers: [KEEP] },
                { kind: 'command', id: 'vsxcode.sidebar.selectSimulator', inputs: simulator ? [simulator] : [] },
                { kind: 'extensions', appear: [SWIFT_EXTENSION] }
            ], { missingExtensions: [SWIFT_EXTENSION] });
            for (const result of [open, picked, appeared]) { checkNoCrash(result, expect); }
            expect.that(stored !== undefined && simulator !== undefined, 'no stored selection or no available iOS simulator: the pick was not made');
            expect.that(of(picked, 'state').some((event) => event.key === 'buildTaskConfig'), 'the device pick stored nothing, so it configured nothing');
            expect.that(swiftNotices(open).length === 0 && swiftNotices(picked).length === 0 && swiftNotices(appeared).length === 0,
                'a workspace kept as a SwiftPM package was shown the notice');
            expect.that(swiftSettings(picked).length === 0, `the device pick wrote ${swiftSettings(picked)}`);
            expect.that(of(appeared, 'setting').length === 0, `settings written: ${of(appeared, 'setting').map((event) => event.key)}`);
            const after = changedFiles(initial, hashFiles(workspace.root));
            expect.that(after.length === 0, `files changed: ${after}`);

            // The same pick with the Swift extension there, whose settings VSXcode could write.
            const withIt = makeWorkspace('swiftpm');
            fs.writeFileSync(withIt.statePath, JSON.stringify({ buildTaskConfig: stored }));
            // With an iOS deployment target, so that a simulator has arguments to be written: the fixture's project is for the Mac alone.
            const projectPath = path.join(withIt.root, 'SampleKit.xcodeproj', 'project.pbxproj');
            const forMac = 'MACOSX_DEPLOYMENT_TARGET = 10.13;';
            const project = fs.readFileSync(projectPath, 'utf8');
            expect.that(project.includes(forMac), "the fixture's project has no macOS deployment target to add an iOS one to");
            fs.writeFileSync(projectPath, project.split(forMac).join(`${forMac}\n\t\t\t\tIPHONEOS_DEPLOYMENT_TARGET = 15.0;`));
            const before = hashFiles(withIt.root);
            // The build-task wizard chooses a destination too; its scheme question comes only for a project with several.
            const [, pickedWithIt, configured] = runSteps(withIt, [
                { kind: 'activate', answers: [KEEP] },
                { kind: 'command', id: 'vsxcode.sidebar.selectSimulator', inputs: simulator ? [simulator] : [] },
                { kind: 'command', id: 'vsxcode.generateBuildTasks', inputs: simulator && stored ? [simulator, stored.schemeName] : [] }
            ]);
            for (const [what, result] of [['the device pick', pickedWithIt], ['the build-task wizard', configured]]) {
                checkNoCrash(result, expect);
                expect.that(of(result, 'state').some((event) => event.key === 'buildTaskConfig'), `with the Swift extension there, ${what} stored nothing`);
                expect.that(of(result, 'setting').length === 0, `with the Swift extension there, ${what} wrote ${of(result, 'setting').map((event) => event.key)}`);
                expect.that(of(result, 'command').length === 0, `and ran ${of(result, 'command').map((event) => event.id)}`);
            }
            const afterWithIt = changedFiles(before, hashFiles(withIt.root));
            expect.that(afterWithIt.length === 0, `files changed: ${afterWithIt}`);
            fs.rmSync(withIt.root, { recursive: true, force: true });
            fs.rmSync(withIt.statePath, { force: true });
            return { workspace, problems: expect.problems, logs: [open, picked, appeared, pickedWithIt, configured] };
        }
    },
    {
        name: "package mode after an in-memory window kept the Swift extension off the packages: VSXcode's entries go, after the arguments, and the restart follows the arguments",
        run() {
            const expect = expectations('entries back');
            const made = [];
            const prepared = (settings, state) => {
                const workspace = makeWorkspace('ordinary-fresh');
                if (settings) { fs.writeFileSync(path.join(workspace.root, '.vscode', 'settings.json'), JSON.stringify(settings, null, 4)); }
                if (state) { fs.writeFileSync(workspace.statePath, JSON.stringify(state)); }
                made.push(workspace);
                return workspace;
            };
            const stored = (workspace) => { try { return JSON.parse(fs.readFileSync(workspace.statePath, 'utf8')); } catch { return {}; } };
            const entryWrites = (result) => of(result, 'setting').filter((event) => event.key === EXCLUDE);
            const restarts = (result) => of(result, 'command').filter((event) => event.id === 'swift.restartLSPServer');
            const MINE = '**/Packages/Kit/**';

            // The entry and the memory of it, as an in-memory window left them; the arguments change in this pass.
            const marked = prepared({ [EXCLUDE]: { [MINE]: true, '**/Vendor/**': true } }, { [EXCLUSIONS_KEY]: [MINE] });
            const [back] = runPackage(marked, [PASSED]);
            checkNoCrash(back, expect);
            const keys = swiftSettings(back);
            expect.that(entryWrites(back).length === 1 && JSON.stringify(entryWrites(back)[0].value) === JSON.stringify({ '**/Vendor/**': true }),
                `the entries were updated ${entryWrites(back).length} time(s): ${JSON.stringify(entryWrites(back))}`);
            expect.that(keys.includes('swift.buildArguments') && keys.indexOf('swift.buildArguments') < keys.indexOf(EXCLUDE), `the settings were written in the order ${keys}`);
            expect.that(restarts(back).length === 1, `the language server was restarted ${restarts(back).length} time(s), where the arguments changed`);
            expect.that(!(EXCLUSIONS_KEY in stored(marked)), 'the memory of the entries was not cleared');
            expect.that(logLines(back, `${FILE_BASED}: removed the excludePathsFromActivation entries VSXcode wrote`).length === 1, 'the log does not say once that the entries were removed');

            // Nothing remembered: the user's own entries are left, and the pass is as before.
            const theirs = prepared({ [EXCLUDE]: { [MINE]: true } }, undefined);
            const [left] = runPackage(theirs, [PASSED]);
            checkNoCrash(left, expect);
            expect.that(entryWrites(left).length === 0 && restarts(left).length >= 1, `entries VSXcode did not write were updated, or the pass did not restart: ${JSON.stringify(entryWrites(left))}`);

            // An entry the user changed is theirs now: left, and no longer remembered.
            const changed = prepared({ [EXCLUDE]: { [MINE]: false } }, { [EXCLUSIONS_KEY]: [MINE] });
            const [forgot] = runPackage(changed, [PASSED]);
            checkNoCrash(forgot, expect);
            expect.that(entryWrites(forgot).length === 0 && !(EXCLUSIONS_KEY in stored(changed)), `an entry the user set to false was updated, or still remembered`);

            // A removal VS Code refuses: the memory stays, for the next pass.
            const refused = prepared({ [EXCLUDE]: { [MINE]: true } }, { [EXCLUSIONS_KEY]: [MINE] });
            const [kept] = runPackage(refused, [PASSED], { failingSettings: [EXCLUDE] });
            checkNoCrash(kept, expect);
            expect.that(JSON.stringify(stored(refused)[EXCLUSIONS_KEY]) === JSON.stringify([MINE]), 'a removal that was refused cleared the memory of the entries');
            expect.that(logLines(kept, `could not write ${EXCLUDE}`).length >= 1, 'the log does not say that the removal was refused');

            // Over a Package.swift of the user's own no settings pass runs: the entries go at activation.
            const own = prepared({ [EXCLUDE]: { [MINE]: true } }, { [EXCLUSIONS_KEY]: [MINE] });
            fs.writeFileSync(path.join(own.root, 'Package.swift'), '// swift-tools-version: 5.9\nimport PackageDescription\n\nlet package = Package(name: "Theirs")\n');
            const [ownResult] = runPackage(own, [{ kind: 'activate', untilLog: `${FILE_BASED} over a Package.swift VSXcode did not write: removed`, timeoutMs: 120000 }]);
            checkNoCrash(ownResult, expect);
            expect.that(entryWrites(ownResult).length === 1 && entryWrites(ownResult)[0].removed === true && !(EXCLUSIONS_KEY in stored(own))
                && !swiftSettings(ownResult).includes('swift.buildArguments'),
                `over a kept manifest the entries were not removed at activation, or the arguments were written: ${swiftSettings(ownResult)}`);

            for (const workspace of made.slice(1)) {
                fs.rmSync(workspace.root, { recursive: true, force: true });
                fs.rmSync(workspace.statePath, { force: true });
            }
            return { workspace: made[0], problems: expect.problems, logs: [back, left, forgot, kept, ownResult] };
        }
    },
    {
        name: 'picking a device redraws the sidebar with its data in place',
        run() {
            const workspace = makeWorkspace('ordinary-json');
            const simulator = availableSimulatorName();
            const expect = expectations('device pick');
            if (!simulator) {
                expect.that(false, 'no available iOS simulator to pick');
                return { workspace, problems: expect.problems, logs: [] };
            }
            const [open, picked, toggled] = runSteps(workspace, [
                { kind: 'activate' },
                { kind: 'command', id: 'vsxcode.sidebar.selectSimulator', inputs: [simulator] },
                // The dev toggle's log line reads the sidebar's data directly: had the pick dropped it, it would name no bundle id.
                { kind: 'command', id: 'vsxcode.sidebar.toggleDevBundleId' }
            ]);
            for (const result of [open, picked, toggled]) { checkNoCrash(result, expect); }
            const stored = JSON.parse(fs.readFileSync(workspace.statePath, 'utf8')).buildTaskConfig || {};
            expect.that(stored.simulatorDevice === simulator, 'the picked simulator was not stored');
            expect.that(logLines(toggled, 'builds install as com.example.SyncApp-dev').length === 1,
                `the sidebar's data was gone after the pick: ${JSON.stringify(logLines(toggled, '[dev-bundle-id]'))}`);
            return { workspace, problems: expect.problems, logs: [open, picked, toggled] };
        }
    },
    {
        name: 'project file events: checkouts and atomic saves change nothing, two definition files are reported once, a switch refreshes once',
        run() {
            const workspace = makeWorkspace('ordinary-fresh');
            // The JSON file names another deployment version, so the regeneration after the switch shows in Package.swift.
            const json = replaceOnce(SYNC_APP_JSON, '"IPHONEOS_DEPLOYMENT_TARGET": "18.0"', '"IPHONEOS_DEPLOYMENT_TARGET": "16.0"');
            const [open, checkout, save, second, again, removed] = runPackage(workspace, [
                { kind: 'activate' },
                {
                    kind: 'fire', glob: '**/*.pbxproj', event: 'create', relative: 'Packages/Kit/Kit.xcodeproj/project.pbxproj',
                    write: { relative: 'Packages/Kit/Kit.xcodeproj/project.pbxproj', contents: SYNC_APP_PBXPROJ }
                },
                {
                    kind: 'fire', glob: '**/*.pbxproj', event: 'create', relative: 'SyncApp.xcodeproj/project.pbxproj',
                    write: { relative: 'SyncApp.xcodeproj/project.pbxproj', contents: SYNC_APP_PBXPROJ }
                },
                {
                    kind: 'fire', glob: '**/*.xcproj', event: 'create', relative: 'SyncApp.xcodeproj/project.xcproj',
                    write: { relative: 'SyncApp.xcodeproj/project.xcproj', contents: json }
                },
                { kind: 'fire', glob: '**/*.xcproj', event: 'create', relative: 'SyncApp.xcodeproj/project.xcproj' },
                {
                    kind: 'fire', glob: '**/*.pbxproj', event: 'delete', relative: 'SyncApp.xcodeproj/project.pbxproj',
                    remove: 'SyncApp.xcodeproj/project.pbxproj'
                }
            ]);
            const expect = expectations('events');
            for (const result of [open, checkout, save, second, again, removed]) { checkNoCrash(result, expect); }
            expect.that(fs.readFileSync(path.join(workspace.root, 'Package.swift'), 'utf8') !== '' && open.changed.includes('Package.swift'), 'Package.swift not generated on open');
            for (const [label, result] of [['a package checkout\'s create', checkout], ['an atomic save', save]]) {
                expect.that(logLines(result, '[file-watcher]').length === 0, `${label} logged ${logLines(result, '[file-watcher]')}`);
                expect.that(!result.changed.includes('Package.swift'), `${label} regenerated Package.swift`);
            }
            const multiple = (result) => of(result, 'error').filter((event) => event.message.includes('has multiple project definition files'));
            expect.that(multiple(second).length === 1, `expected one "multiple project definition files" message, saw ${multiple(second).length}`);
            if (multiple(second)[0]) {
                const message = multiple(second)[0].message;
                expect.that(message.includes('SyncApp.xcodeproj/project.xcproj') && message.includes('SyncApp.xcodeproj/project.pbxproj'),
                    `the message names neither file: ${message}`);
            }
            expect.that(multiple(again).length === 0 && logLines(again, '[file-watcher]').length === 0, 'a second create reported again');
            expect.that(logLines(removed, '[file-watcher]').length === 1 && logLines(removed, 'now uses project.xcproj').length === 1,
                `the switch logged ${JSON.stringify(logLines(removed, '[file-watcher]'))}`);
            expect.that(removed.changed.includes('Package.swift') && fs.readFileSync(path.join(workspace.root, 'Package.swift'), 'utf8').includes('.iOS(.v16)'),
                'Package.swift not regenerated from project.xcproj after the switch');
            expect.that(of(removed, 'error').length === 0, `the switch showed ${of(removed, 'error').map((event) => event.message)}`);
            return { workspace, problems: expect.problems, logs: [open, checkout, save, second, again, removed] };
        }
    },
    {
        name: 'package mode: a Package.swift VSXcode did not write is kept until a Generate command replaces it',
        run() {
            const expect = expectations('kept manifest');
            const simulator = availableSimulatorName();
            const developerDir = spawnSync('/usr/bin/xcode-select', ['-p'], { encoding: 'utf8' }).stdout.trim();
            const { sourceKitLSPArguments } = require(path.join(OUT, 'utils', 'sourceKitLSP.js'));
            const { MANAGED_MANIFEST_MARKER } = require(path.join(OUT, 'generators', 'packageSwift.js'));
            // A block of VSXcode's for an iOS version no step names, as a window with VSXcode's manifest would have left
            // it: with it every settings pass that runs shows, since it has a block to rewrite or, for the Mac, to remove.
            const staleBlock = { 'swift.buildArguments': sourceKitLSPArguments('simulator', developerDir, '14.0') };
            const PROJECT = 'SyncApp.xcodeproj/project.pbxproj';
            // The fixture's project builds for iOS alone. Here it builds for the Mac too, so that the device picker lists My Mac.
            const forMacToo = (text) => text.split('SDKROOT = iphoneos;').join('SDKROOT = iphoneos;\n\t\t\t\tSUPPORTED_PLATFORMS = "iphoneos iphonesimulator macosx";');
            const edited = (version) => forMacToo(SYNC_APP_PBXPROJ).split('IPHONEOS_DEPLOYMENT_TARGET = 18.0;').join(`IPHONEOS_DEPLOYMENT_TARGET = ${version};`);
            const made = [];
            const prepared = (kind) => {
                const workspace = makeWorkspace(kind);
                fs.writeFileSync(path.join(workspace.root, '.vscode', 'settings.json'), JSON.stringify(staleBlock, null, 4));
                if (kind === 'ordinary') { fs.writeFileSync(path.join(workspace.root, PROJECT), edited('18.0')); }
                made.push(workspace);
                return workspace;
            };
            const manifestOf = (workspace) => fs.readFileSync(path.join(workspace.root, 'Package.swift'), 'utf8');
            const isVSXcodes = (workspace) => manifestOf(workspace).split('\n').includes(MANAGED_MANIFEST_MARKER);
            const stored = (workspace) => { try { return JSON.parse(fs.readFileSync(workspace.statePath, 'utf8')); } catch { return {}; } };
            const projectChange = (version) => ({ kind: 'fire', glob: '**/*.pbxproj', event: 'change', relative: PROJECT, write: { relative: PROJECT, contents: edited(version) } });
            // A model's contents change, which regenerates by itself; here after a project edit that no event told of.
            const modelChange = (version) => ({
                kind: 'fire', glob: '**/*.xcdatamodeld/**', event: 'change', relative: 'SyncApp/Model.xcdatamodeld/Model.xcdatamodel/contents',
                write: { relative: PROJECT, contents: edited(version) }
            });
            const pick = (label) => ({ kind: 'command', id: 'vsxcode.sidebar.selectSimulator', inputs: label ? [label] : [] });
            const KEPT = 'is not marked as generated by VSXcode';
            const keptNotices = (result) => of(result, 'info').filter((event) => event.message.includes(KEPT));
            const restarts = (result) => of(result, 'command').filter((event) => event.id === 'swift.restartLSPServer');
            const blockWrites = (result) => of(result, 'setting').filter((event) => event.key === 'swift.buildArguments');
            expect.that(simulator !== undefined, 'no available iOS simulator: the picks and the wizard were not made');
            expect.that(edited('16.0') !== edited('18.0') && edited('18.0') !== SYNC_APP_PBXPROJ, "the fixture's project names no iOS 18.0 deployment target or no SDK to edit");

            // Kept: what would generate or configure unasked leaves the manifest and the settings as they are.
            const kept = prepared('ordinary');
            const steps = [
                ['the opening', { kind: 'activate' }],
                ['a project-file change', projectChange('16.0')],
                ['a model-contents change', modelChange('15.0')],
                ['a simulator pick', pick(simulator)],
                ['a pick of My Mac', pick('My Mac')],
                ['the build-task wizard', { kind: 'command', id: 'vsxcode.generateBuildTasks', inputs: simulator ? [simulator] : [] }]
            ];
            const results = runPackage(kept, steps.map(([, step]) => step));
            results.forEach((result, index) => {
                const label = steps[index][0];
                checkNoCrash(result, expect);
                expect.that(!result.changed.includes('Package.swift'), `${label} changed Package.swift`);
                expect.that(swiftSettings(result).length === 0, `${label} wrote ${swiftSettings(result)}`);
                expect.that(restarts(result).length === 0, `${label} restarted the Swift extension's language server`);
            });
            expect.that(results.length === steps.length && manifestOf(kept) === OWN_MANIFEST, "the manifest is no longer byte for byte the user's own");
            const [open, , , picked, pickedMac, configured] = results;
            const said = results.flatMap((result) => logLines(result, KEPT));
            expect.that(said.length === 1 && logLines(open, KEPT).length === 1, `the log says ${said.length} time(s) that the manifest is kept, not once, at the opening`);
            expect.that(keptNotices(open).length === 1 && JSON.stringify(keptNotices(open)[0].items) === JSON.stringify([GENERATE]),
                `the opening showed ${keptNotices(open).length} notice(s) about the kept manifest, with ${JSON.stringify(keptNotices(open).map((event) => event.items))}`);
            expect.that(results.slice(1).every((result) => keptNotices(result).length === 0), 'the notice was shown again in the same window');
            expect.that(of(open, 'state').some((event) => event.key === 'keptManifestNoticeShown') && stored(kept).keptManifestNoticeShown === true, 'that the notice was shown is not stored');
            expect.that(of(open, 'state').some((event) => event.key === 'buildTaskConfig') && SYNC_WATCHERS.every((glob) => syncWatchers(open).includes(glob)),
                'build tasks were not configured or the file sync did not start');
            for (const [label, result] of [['the simulator pick', picked], ['the pick of My Mac', pickedMac], ['the wizard', configured]]) {
                expect.that(result !== undefined && of(result, 'state').some((event) => event.key === 'buildTaskConfig'), `${label} stored nothing, so it had nothing to configure`);
            }

            // Once per workspace: a later window logs it and shows nothing.
            const [reopen] = runPackage(kept, [{ kind: 'activate' }]);
            checkNoCrash(reopen, expect);
            expect.that(keptNotices(reopen).length === 0 && logLines(reopen, KEPT).length === 1 && manifestOf(kept) === OWN_MANIFEST,
                `a later window showed ${keptNotices(reopen).length} notice(s) and logged the line ${logLines(reopen, KEPT).length} time(s)`);

            // The Swift extension appearing regenerates in package mode: here it writes nothing, and its own notice stays away.
            const without = prepared('ordinary');
            const [alone, appeared] = runPackage(without, [{ kind: 'activate' }, { kind: 'extensions', appear: [SWIFT_EXTENSION] }], { missingExtensions: [SWIFT_EXTENSION] });
            for (const result of [alone, appeared]) { checkNoCrash(result, expect); }
            expect.that(logLines(appeared, 'the Swift extension is there now').length === 1, 'the extension appearing did not ask for a regeneration, so the case shows nothing');
            expect.that(swiftSettings(appeared).length === 0 && !appeared.changed.includes('Package.swift') && manifestOf(without) === OWN_MANIFEST,
                `the Swift extension appearing wrote ${swiftSettings(appeared)} or the manifest`);
            expect.that(swiftNotices(alone).length === 0 && swiftNotices(appeared).length === 0, 'the notice about a missing Swift extension was shown over a kept manifest');

            // The notice's button runs the Generate command, which shows the difference and asks; declined, nothing is
            // written. The command runs beside the activation, so a second step gives it time and takes its question too.
            const asked = prepared('ordinary');
            const viaButton = runPackage(asked, [
                { kind: 'activate', notices: [{ answer: GENERATE, when: KEPT }], inputs: ['Cancel'] },
                { kind: 'wait', ms: 3000, inputs: ['Cancel'] }
            ]);
            for (const result of viaButton) { checkNoCrash(result, expect); }
            const ran = viaButton.flatMap((result) => of(result, 'command')).filter((event) => event.id === 'vsxcode.createFromXcodeproj');
            const questions = viaButton.flatMap((result) => of(result, 'quickPick'));
            expect.that(ran.length === 1, `the notice's button ran the Generate command ${ran.length} time(s)`);
            expect.that(questions.length === 1 && JSON.stringify(questions[0].labels) === JSON.stringify(['Overwrite', 'Cancel']), `the overwrite was asked ${questions.length} time(s)`);
            expect.that(viaButton.every((result) => swiftSettings(result).length === 0 && restarts(result).length === 0 && !result.changed.includes('Package.swift'))
                && manifestOf(asked) === OWN_MANIFEST, 'the command declined at the difference wrote the settings or the manifest');

            // Accepted: the settings once, after the question and before the manifest is VSXcode's. From then on the
            // events that changed nothing above do their work, which is what shows that they reach a generation at all.
            const [, accepted, changed, model, pickedAfter, macAfter] = runPackage(asked, [
                { kind: 'activate' },
                { kind: 'command', id: 'vsxcode.createFromXcodeproj', inputs: ['Overwrite'] },
                projectChange('16.0'),
                modelChange('15.0'),
                pick(simulator),
                pick('My Mac')
            ]);
            for (const result of [accepted, changed, model, pickedAfter, macAfter]) { checkNoCrash(result, expect); }
            const written = blockWrites(accepted);
            const order = accepted.events.filter((event) => event.type === 'quickPick' || (event.type === 'setting' && event.key === 'swift.buildArguments')).map((event) => event.type);
            expect.that(of(accepted, 'quickPick').length === 1 && JSON.stringify(order) === JSON.stringify(['quickPick', 'setting']),
                `the question and the settings came in the order ${JSON.stringify(order)}`);
            expect.that(written.length === 1 && written[0].manifest === true && written[0].managed === false && written[0].removed !== true,
                `the settings were written ${written.length} time(s): ${JSON.stringify(written.map((event) => ({ manifest: event.manifest, managed: event.managed, removed: event.removed })))}`);
            expect.that(restarts(accepted).length === 1, `the language server was restarted ${restarts(accepted).length} time(s) by the one settings pass`);
            expect.that(accepted.changed.includes('Package.swift') && isVSXcodes(asked), 'the accepted command did not write the manifest with the marker');
            expect.that(changed.changed.includes('Package.swift') && manifestOf(asked).includes('.iOS(.v15)') && isVSXcodes(asked),
                'after the command the manifest does not follow the project');
            expect.that(changed.hashes['Package.swift'] !== model.hashes['Package.swift'] && model.changed.includes('Package.swift'),
                'after the command a model-contents change did not regenerate the manifest');
            expect.that(blockWrites(pickedAfter).some((event) => event.removed !== true), `after the command a simulator pick wrote ${JSON.stringify(blockWrites(pickedAfter).map((event) => event.removed === true))}`);
            expect.that(blockWrites(macAfter).some((event) => event.removed === true), 'after the command a pick of My Mac did not remove the block');

            // A SwiftPM-generated project used fully is not kept: its dialog named the manifest and backed it up.
            const generated = prepared('swiftpm');
            const handWritten = manifestOf(generated);
            const [fully, , macPick, projectEdit] = runPackage(generated, [
                { kind: 'activate', answers: [FULLY] },
                { kind: 'fire', write: { relative: 'Package.swift', contents: handWritten } },
                pick('My Mac'),
                { kind: 'fire', glob: '**/*.pbxproj', event: 'change', relative: 'SampleKit.xcodeproj/project.pbxproj' }
            ]);
            for (const result of [fully, macPick, projectEdit]) { checkNoCrash(result, expect); }
            expect.that(fully.changed.includes('Package.swift'), "the package's manifest was not replaced after \"fully\"");
            expect.that(of(macPick, 'state').some((event) => event.key === 'buildTaskConfig') && blockWrites(macPick).some((event) => event.removed === true),
                `over a SwiftPM-generated project's own manifest a pick of My Mac wrote ${JSON.stringify(blockWrites(macPick).map((event) => event.removed === true))}`);
            expect.that(projectEdit.changed.includes('Package.swift') && isVSXcodes(generated), "a project-file change did not replace the package's manifest put back by hand");
            expect.that([fully, macPick, projectEdit].every((result) => logLines(result, KEPT).length === 0 && keptNotices(result).length === 0),
                'a SwiftPM-generated project used fully was told that its manifest is kept');

            for (const workspace of made.slice(1)) {
                fs.rmSync(workspace.root, { recursive: true, force: true });
                fs.rmSync(workspace.statePath, { force: true });
            }
            return { workspace: made[0], problems: expect.problems, logs: [...results, reopen, alone, appeared, ...viaButton, accepted, changed, model, pickedAfter, macAfter, fully, macPick, projectEdit] };
        }
    },
    {
        name: 'package mode: the generated manifest holds only settings SwiftPM accepts',
        run() {
            const expect = expectations('accepted settings');
            const workspace = makeWorkspace('ordinary-fresh');
            // The target's Debug settings gain what SwiftPM refuses a manifest for when it is written as the project
            // spells it: a definition with a value, references, and header search paths of every kind.
            const debugSettings = '\t\t\t\tPRODUCT_BUNDLE_IDENTIFIER = com.example.SyncApp;\n\t\t\t\tPRODUCT_NAME = "$(TARGET_NAME)";\n\t\t\t\tSWIFT_DEFAULT_ACTOR_ISOLATION = MainActor;\n\t\t\t};\n\t\t\tname = Debug;';
            const more = [
                'GCC_PREPROCESSOR_DEFINITIONS = ("FEATURE_LEVEL=3", "$(inherited)");',
                'HEADER_SEARCH_PATHS = ("\\"$(SRCROOT)/Vendor/include\\"", "$(MISSING_ROOT)/include", "$(SDKROOT)/usr/include/libxml2");',
                'MY_CONDS = "ONE TWO";',
                'MY_MORE = THREE;',
                'MY_NAME = MY_MORE;',
                'OTHER_SWIFT_FLAGS = "$(inherited) -DFLAG_$(TARGET_NAME)";',
                // The last condition is a nested reference, followed as Xcode 27.2 follows it: MY_NAME names MY_MORE.
                'SWIFT_ACTIVE_COMPILATION_CONDITIONS = "$(inherited) $(MY_CONDS) $($(MY_NAME))";'
            ];
            fs.writeFileSync(path.join(workspace.root, 'SyncApp.xcodeproj', 'project.pbxproj'),
                replaceOnce(SYNC_APP_PBXPROJ, debugSettings, `${more.map((line) => `\t\t\t\t${line}\n`).join('')}${debugSettings}`));
            const [open] = runPackage(workspace, [{ kind: 'activate' }]);
            checkNoCrash(open, expect);
            let manifest = '';
            try { manifest = fs.readFileSync(path.join(workspace.root, 'Package.swift'), 'utf8'); } catch { /* reported below */ }
            expect.that(open.changed.includes('Package.swift') && manifest.length > 0, 'Package.swift was not generated');
            for (const [entry, what] of [
                ['.define("FEATURE_LEVEL", to: "3")', 'the definition with a value'],
                // From the target's folder, which is the project's root: its files are SyncApp/ and Extras/, so its entry names their common folder.
                ['.headerSearchPath("Vendor/include")', "the header search path under the project's folder, from the target's folder"],
                ['path: "."', "the target's folder: the one that holds all its files"],
                ['.define("ONE")', 'the first condition another setting names'],
                ['.define("TWO")', 'the second condition another setting names'],
                ['.define("THREE")', 'the condition a nested reference names'],
                ['.unsafeFlags(["-DFLAG_SyncApp"])', "the flag with the target's name"]
            ]) {
                expect.that(manifest.includes(entry), `the manifest lacks ${what}: ${entry}`);
            }
            expect.that(!manifest.includes('$('), `a reference reached the manifest: ${manifest.split('\n').filter((line) => line.includes('$(')).map((line) => line.trim()).join(' | ')}`);
            expect.that(!manifest.includes('libxml2') && !manifest.includes('MISSING_ROOT'), 'a header search path that SwiftPM refuses was written');
            const cAt = manifest.indexOf('cSettings: [');
            const swiftAt = manifest.indexOf('swiftSettings: [');
            expect.that(cAt >= 0 && swiftAt > cAt && manifest.indexOf('.define("FEATURE_LEVEL", to: "3")') < swiftAt, 'the definition is not among C settings written before the Swift settings');
            expect.that(logLines(open, 'header search path "$(MISSING_ROOT)/include" names a setting the project file doesn\'t define').length === 1,
                'the log does not name the path under a setting defined nowhere');
            expect.that(logLines(open, 'header search path "$(SDKROOT)/usr/include/libxml2" lies outside the project\'s folder').length === 1,
                'the log does not name the path under the SDK');
            expect.that(logLines(open, 'it still holds a build-setting reference').length === 0,
                `an entry was left out for a reference: ${logLines(open, 'it still holds a build-setting reference').join(' | ')}`);
            // SwiftPM's own verdict on the manifest, asked in the temp workspace.
            const dump = spawnSync('swift', ['package', 'dump-package'], { cwd: workspace.root, encoding: 'utf8', timeout: 300000, maxBuffer: 64 * 1024 * 1024 });
            const reason = `${dump.stdout || ''}\n${dump.stderr || ''}`.split('\n').filter((line) => /invalid component|error: /.test(line)).slice(0, 2)
                .map((line) => line.split(workspace.root).join('<workspace>').trim().slice(0, 160));
            expect.that(dump.status === 0, `SwiftPM refuses the manifest: ${JSON.stringify(reason)}`);
            return { workspace, problems: expect.problems, logs: [open] };
        }
    },
    {
        name: 'package mode: a local package the project lists as a folder is declared, and every local package is named by its folder',
        run() {
            const expect = expectations('folder packages');
            const folderReference = (id, name) => `\t\t${id} /* ${name} */ = {isa = PBXFileReference; lastKnownFileType = wrapper; name = ${name}; path = Packages/${name}; sourceTree = "<group>"; };\n`;
            // The ordinary project with folder references under Packages, product dependencies (each naming the given
            // package reference, or none) and, where asked for, a local package reference.
            const derive = ({ folders, dependencies, localReference }) => {
                let text = SYNC_APP_PBXPROJ;
                text = replaceOnce(text, '/* End PBXFileReference section */', `${folders.map(([id, name]) => folderReference(id, name)).join('')}/* End PBXFileReference section */`);
                text = replaceOnce(text, '\t\t\t\tE70000000000000000000003 /* Products */,\n\t\t\t);\n\t\t\tsourceTree = "<group>";',
                    `${folders.map(([id, name]) => `\t\t\t\t${id} /* ${name} */,\n`).join('')}\t\t\t\tE70000000000000000000003 /* Products */,\n\t\t\t);\n\t\t\tsourceTree = "<group>";`);
                text = replaceOnce(text, '\t\t\tpackageProductDependencies = (\n\t\t\t);',
                    `\t\t\tpackageProductDependencies = (\n${dependencies.map(([id, name]) => `\t\t\t\t${id} /* ${name} */,\n`).join('')}\t\t\t);`);
                const sections = [];
                if (localReference) {
                    sections.push(`/* Begin XCLocalSwiftPackageReference section */\n\t\t${localReference.id} /* XCLocalSwiftPackageReference "${localReference.path}" */ = {\n`
                        + `\t\t\tisa = XCLocalSwiftPackageReference;\n\t\t\trelativePath = ${localReference.path};\n\t\t};\n/* End XCLocalSwiftPackageReference section */\n\n`);
                }
                sections.push(`/* Begin XCSwiftPackageProductDependency section */\n${dependencies.map(([id, name, reference]) =>
                    `\t\t${id} /* ${name} */ = {\n\t\t\tisa = XCSwiftPackageProductDependency;\n${reference ? `\t\t\tpackage = ${reference};\n` : ''}\t\t\tproductName = ${name};\n\t\t};\n`).join('')}`
                    + '/* End XCSwiftPackageProductDependency section */\n\n');
                return replaceOnce(text, '/* Begin XCConfigurationList section */', `${sections.join('')}/* Begin XCConfigurationList section */`);
            };
            const made = [];
            // A workspace with that project and, under Packages, one package per entry: its folder, and the library it offers.
            const prepared = (project, packages) => {
                const workspace = makeWorkspace('ordinary-fresh');
                made.push(workspace);
                fs.writeFileSync(path.join(workspace.root, 'SyncApp.xcodeproj', 'project.pbxproj'), project);
                for (const [folder, library] of packages) {
                    const dir = path.join(workspace.root, 'Packages', folder);
                    fs.mkdirSync(path.join(dir, 'Sources', folder), { recursive: true });
                    fs.writeFileSync(path.join(dir, 'Package.swift'), '// swift-tools-version: 5.9\nimport PackageDescription\n\nlet package = Package(\n'
                        + `    name: "${folder}",\n    products: [.library(name: "${library}", targets: ["${folder}"])],\n    targets: [.target(name: "${folder}")]\n)\n`);
                    fs.writeFileSync(path.join(dir, 'Sources', folder, `${folder}.swift`), `public let from${folder} = 1\n`);
                }
                return workspace;
            };
            const generate = (workspace) => {
                const [open] = runPackage(workspace, [{ kind: 'activate' }]);
                checkNoCrash(open, expect);
                let manifest = '';
                try { manifest = fs.readFileSync(path.join(workspace.root, 'Package.swift'), 'utf8'); } catch { /* reported by the caller */ }
                // SwiftPM's own verdict on the manifest and the packages it names, asked in the temp workspace.
                const describe = spawnSync('swift', ['package', 'describe'], { cwd: workspace.root, encoding: 'utf8', timeout: 300000, maxBuffer: 64 * 1024 * 1024 });
                const reason = `${describe.stdout || ''}\n${describe.stderr || ''}`.split('\n').filter((line) => /error: /.test(line)).slice(0, 1)
                    .map((line) => line.split(workspace.root).join('<workspace>').trim().slice(0, 170));
                return { open, manifest, accepted: describe.status === 0, reason };
            };
            const count = (text, part) => text.split(part).length - 1;

            // Folders alone: one a target links, one nothing links, two that offer the same product, and a product none offers.
            const listed = generate(prepared(derive({
                folders: [['F00000000000000000000A01', 'Kit'], ['F00000000000000000000A02', 'Unused'], ['F00000000000000000000A03', 'TwinA'], ['F00000000000000000000A04', 'TwinB']],
                dependencies: [['F00000000000000000000B01', 'Kit'], ['F00000000000000000000B02', 'Missing'], ['F00000000000000000000B03', 'Twin']]
            }), [['Kit', 'Kit'], ['Unused', 'Unused'], ['TwinA', 'Twin'], ['TwinB', 'Twin']]));
            for (const entry of ['.package(path: "Packages/Kit")', '.product(name: "Kit", package: "Kit")', '.package(path: "Packages/TwinA")', '.product(name: "Twin", package: "TwinA")']) {
                expect.that(count(listed.manifest, entry) === 1, `the manifest holds ${entry} ${count(listed.manifest, entry)} time(s), not once`);
            }
            expect.that(!listed.manifest.includes('Unused') && !listed.manifest.includes('TwinB'), 'a folder no product is taken from was declared');
            expect.that(!listed.manifest.includes('Missing'), 'a product no listed folder offers was written');
            expect.that(logLines(listed.open, 'the product "Missing" is offered by no package the project lists; left out').length === 1, 'the log does not name the product left out, once');
            expect.that(logLines(listed.open, 'the product "Twin" is offered by several folders the project lists; taken from Packages/TwinA, not from Packages/TwinB').length === 1,
                'the log does not say which folder a product two folders offer is taken from');
            expect.that(listed.accepted, `SwiftPM refuses the manifest with folder packages: ${JSON.stringify(listed.reason)}`);

            // A package the project both references and lists: declared once, and named by its folder, not by the reference's path.
            const both = generate(prepared(derive({
                folders: [['F00000000000000000000A01', 'Kit']],
                dependencies: [['F00000000000000000000B01', 'Kit', 'F00000000000000000000C01']],
                localReference: { id: 'F00000000000000000000C01', path: 'Packages/Kit' }
            }), [['Kit', 'Kit']]));
            expect.that(count(both.manifest, '.package(path: "Packages/Kit")') === 1 && count(both.manifest, '.package(') === 1, 'a package referenced and listed is not declared exactly once');
            expect.that(count(both.manifest, '.product(name: "Kit", package: "Kit")') === 1 && !both.manifest.includes('package: "Packages/Kit"'),
                "a local package reference's product does not name the package by its folder");
            expect.that(both.accepted, `SwiftPM refuses the manifest with a local package reference at a nested path: ${JSON.stringify(both.reason)}`);

            // A reference alone, and a product that names no package: the package is known by the product's name, so the entry is as it was.
            const known = generate(prepared(derive({
                folders: [],
                dependencies: [['F00000000000000000000B01', 'Kit']],
                localReference: { id: 'F00000000000000000000C01', path: 'Packages/Kit' }
            }), [['Kit', 'Kit']]));
            expect.that(count(known.manifest, '.package(path: "Packages/Kit")') === 1 && count(known.manifest, '.product(name: "Kit", package: "Kit")') === 1,
                'a product named like a declared package lost its entry');
            expect.that(known.accepted, `SwiftPM refuses the manifest whose product is named like its package: ${JSON.stringify(known.reason)}`);

            // The same with the product's name in another letter case, which SwiftPM takes for the package's all the same: the entry stays, as written.
            const otherCase = generate(prepared(derive({
                folders: [],
                dependencies: [['F00000000000000000000B01', 'kit']],
                localReference: { id: 'F00000000000000000000C01', path: 'Packages/Kit' }
            }), [['Kit', 'Kit']]));
            expect.that(count(otherCase.manifest, '.product(name: "kit", package: "kit")') === 1 && logLines(otherCase.open, 'is offered by no package the project lists').length === 0,
                'a product named like a declared package but for its letter case lost its entry');

            for (const workspace of made.slice(1)) {
                fs.rmSync(workspace.root, { recursive: true, force: true });
                fs.rmSync(workspace.statePath, { force: true });
            }
            return { workspace: made[0], problems: expect.problems, logs: [listed.open, both.open, known.open, otherCase.open] };
        }
    },

    // ── The mode of a workspace: the rule, and what each mode does on a toolchain fit for the in-memory one ──
    {
        name: "the rule: VSXcode's own manifest or an unfit toolchain give package mode, anything else in-memory mode",
        run() {
            const expect = expectations('rule');
            const { rootManifest, decideLanguageMode } = require(path.join(OUT, 'utils', 'languageMode.js'));
            const { MANAGED_MANIFEST_MARKER } = require(path.join(OUT, 'generators', 'packageSwift.js'));
            const workspace = makeWorkspace('fresh');
            const manifest = path.join(workspace.root, 'Package.swift');
            const holds = (text) => { fs.writeFileSync(manifest, text); return rootManifest(workspace.root); };
            expect.that(rootManifest(workspace.root) === 'none', 'a root without a Package.swift is not read as none');
            expect.that(holds(OWN_MANIFEST) === 'own', "a manifest without the marker is not read as the user's own");
            expect.that(OUTDATED_MANIFEST.split('\n').includes(MANAGED_MANIFEST_MARKER) && holds(OUTDATED_MANIFEST) === 'managed',
                "a manifest with the marker line is not read as VSXcode's");
            expect.that(holds(OUTDATED_MANIFEST.replace(/\n/g, '\r\n')) === 'managed', 'the marker line is not found between CRLF line ends');
            expect.that(holds(`let note = "${MANAGED_MANIFEST_MARKER}"\n`) === 'own', 'the marker inside another line is taken for the marker line');

            const fit = { toolchain: { sourcekitLSP: '/toolchain/usr/bin/sourcekit-lsp', swiftVersion: '6.4' } };
            const tooOld = { unfit: `${OWN_SERVER} needs Swift 6.4 or later; the selected toolchain has Swift 6.2` };
            const noServer = { unfit: `${OWN_SERVER} needs sourcekit-lsp: not found` };
            for (const root of ['none', 'own', 'managed']) {
                for (const [name, probe] of [['not asked', undefined], ['too old', tooOld], ['without sourcekit-lsp', noServer], ['fit', fit]]) {
                    const decision = decideLanguageMode(root, probe);
                    const mode = root !== 'managed' && probe === fit ? 'in-memory' : 'package';
                    expect.that(decision.mode === mode, `manifest ${root}, toolchain ${name}: ${decision.mode} mode, not ${mode}`);
                    expect.that(decision.why.startsWith(`${mode === 'in-memory' ? OWN_SERVER : FILE_BASED}: `), `manifest ${root}, toolchain ${name}: the reason reads ${JSON.stringify(decision.why)}`);
                    expect.that((decision.toolchain !== undefined) === (mode === 'in-memory'), `manifest ${root}, toolchain ${name}: a toolchain to start is ${decision.toolchain ? 'given' : 'missing'}`);
                    if (root === 'managed') {
                        expect.that(decision.why.includes("VSXcode's Package.swift"), `manifest managed, toolchain ${name}: the reason does not name the manifest`);
                    } else if (probe && probe !== fit) {
                        expect.that(decision.why.includes(probe.unfit), `manifest ${root}, toolchain ${name}: the reason does not say what the toolchain lacks`);
                    }
                }
            }
            return { workspace, problems: expect.problems, logs: [] };
        }
    },
    {
        name: 'in-memory mode: a project with no Package.swift gets none, no settings, and VSXcode\'s own language support',
        run() {
            const workspace = makeWorkspace('fresh');
            const [open, changed] = runSteps(workspace, [
                { kind: 'activate' },
                { kind: 'fire', glob: '**/*.xcproj', event: 'change', relative: PROJECT_JSON }
            ]);
            const expect = expectations('fresh');
            for (const result of [open, changed]) { checkNoCrash(result, expect); }
            expect.that(of(open, 'dialog').length === 0, 'showed the SwiftPM dialog');
            expect.that(logLines(open, `[language] ${OWN_SERVER}: the workspace root holds no Package.swift`).length === 1, 'the log does not say the mode and its reason once');
            expect.that(language(open, 'started').length === 1, `VSXcode's language support started ${language(open, 'started').length} time(s)`);
            expect.that(SYNC_WATCHERS.every((glob) => syncWatchers(open).includes(glob)), `sync watchers not started (${syncWatchers(open)})`);
            expect.that(of(open, 'state').some((event) => event.key === 'buildTaskConfig'), 'build tasks not configured');
            expect.that(logLines(changed, '[file-watcher]: build graph refreshed').length === 1, 'a project-file change did not refresh the build graph');
            for (const [label, result] of [['the open', open], ['a project-file change', changed]]) {
                expect.that(swiftSettings(result).length === 0, `${label} wrote ${swiftSettings(result)}`);
                expect.that(!result.changed.includes('Package.swift'), `${label} generated Package.swift`);
                expect.that(warnings(result).length === 0, `${label} warned: ${warnings(result).map((event) => event.message)}`);
            }
            const left = fs.readdirSync(workspace.root).filter((name) => ['Package.swift', '.build', 'Package.resolved'].includes(name));
            expect.that(left.length === 0 && !fs.existsSync(path.join(workspace.root, '.vscode', 'settings.json')), `the folder holds ${left} and maybe a settings file`);
            return { workspace, problems: expect.problems, logs: [open, changed] };
        }
    },
    {
        name: "package mode by the manifest: with VSXcode's Package.swift in the folder everything is as before, on a fit toolchain too",
        run() {
            const workspace = makeWorkspace('managed');
            const [open] = runSteps(workspace, [{ kind: 'activate' }]);
            const expect = expectations('managed');
            checkNoCrash(open, expect);
            expect.that(logLines(open, `[language] ${FILE_BASED}: the workspace root holds VSXcode's Package.swift`).length === 1, 'the log does not say the mode and its reason once');
            expect.that(open.changed.includes('Package.swift') && fs.readFileSync(path.join(workspace.root, 'Package.swift'), 'utf8') !== OUTDATED_MANIFEST,
                'the outdated Package.swift was not regenerated');
            expect.that(swiftSettings(open).includes('swift.buildArguments'), `the settings written were ${swiftSettings(open)}`);
            expect.that(of(open, 'language').length === 0, `the client library was asked: ${of(open, 'language').map((event) => event.what)}`);
            expect.that(SYNC_WATCHERS.every((glob) => syncWatchers(open).includes(glob)), `sync watchers not started (${syncWatchers(open)})`);
            return { workspace, problems: expect.problems, logs: [open] };
        }
    },
    {
        name: "in-memory mode: a Package.swift of the user's own stays byte for byte, and a start that fails warns once and generates nothing",
        run() {
            const expect = expectations('own manifest');
            const simulator = availableSimulatorName();
            const workspace = makeWorkspace('ordinary-json');
            const manifest = () => hashFiles(workspace.root)['Package.swift'];
            const original = manifest();
            const projectChange = { kind: 'fire', glob: '**/*.xcproj', event: 'change', relative: PROJECT_JSON };
            const [open, changed] = runSteps(workspace, [{ kind: 'activate' }, projectChange]);
            for (const result of [open, changed]) { checkNoCrash(result, expect); }
            expect.that(logLines(open, `[language] ${OWN_SERVER}: the workspace root holds a Package.swift that is not VSXcode's`).length === 1, 'the log does not say the mode and its reason once');
            expect.that(language(open, 'started').length === 1, 'the language support did not start');
            expect.that(manifest() === original && swiftSettings(open).length === 0 && swiftSettings(changed).length === 0, 'the manifest or the settings were written');

            // The first start fails: one warning with the two ways on, and nothing written. What asks for a refresh
            // afterwards starts nothing and warns of nothing; the restart command starts.
            const [failed, afterChange, picked, configured, restarted] = runSteps(workspace, [
                { kind: 'activate' },
                projectChange,
                { kind: 'command', id: 'vsxcode.sidebar.selectSimulator', inputs: simulator ? [simulator] : [] },
                { kind: 'command', id: 'vsxcode.generateBuildTasks', inputs: simulator ? [simulator] : [] },
                { kind: 'command', id: 'vsxcode.restartLanguageServer' }
            ], { languageClient: { failStart: 1 } });
            for (const result of [failed, afterChange, picked, configured, restarted]) { checkNoCrash(result, expect); }
            expect.that(simulator !== undefined, 'no available iOS simulator: the pick and the wizard were not made');
            expect.that(language(failed, 'start failed').length === 1 && language(failed, 'started').length === 0, 'the first start did not fail');
            expect.that(warnings(failed).length === 1 && JSON.stringify(warnings(failed)[0].items) === JSON.stringify([TRY_AGAIN, GENERATE]) && warnings(failed)[0].message.includes('could not start: '),
                `expected one warning with the two buttons, saw ${JSON.stringify(warnings(failed))}`);
            expect.that(logLines(failed, "[language] VSXcode's language support could not start: ").length === 1, 'the log does not hold the reason once');
            for (const [label, result] of [['a project-file change', afterChange], ['a device pick', picked], ['the build-task wizard', configured]]) {
                expect.that(language(result, 'starting').length === 0 && warnings(result).length === 0,
                    `after the failed start, ${label} brought ${language(result, 'starting').length} start(s) and ${warnings(result).length} warning(s)`);
            }
            expect.that(of(picked, 'state').some((event) => event.key === 'buildTaskConfig') && of(configured, 'state').some((event) => event.key === 'buildTaskConfig'),
                'the pick or the wizard stored nothing, so they asked for no refresh');
            expect.that(language(restarted, 'started').length === 1 && warnings(restarted).length === 0, 'the restart command did not start the language support');
            const all = [failed, afterChange, picked, configured, restarted];
            expect.that(manifest() === original && all.every((result) => swiftSettings(result).length === 0 && !result.changed.includes('Package.swift')),
                'a failed start wrote the manifest or the settings');

            // The warning's first button is the restart command; a restart that fails warns once as well.
            const [answered] = runSteps(workspace, [{ kind: 'activate', notices: [{ answer: TRY_AGAIN, when: 'could not start' }] }], { languageClient: { failStart: 1 } });
            checkNoCrash(answered, expect);
            expect.that(warnings(answered).length === 1 && of(answered, 'command').some((event) => event.id === 'vsxcode.restartLanguageServer') && language(answered, 'started').length === 1,
                `Try Again brought ${language(answered, 'started').length} start(s) after ${warnings(answered).length} warning(s)`);
            const [fine, again] = runSteps(workspace, [{ kind: 'activate' }, { kind: 'command', id: 'vsxcode.restartLanguageServer' }], { languageClient: { failStart: 2 } });
            for (const result of [fine, again]) { checkNoCrash(result, expect); }
            expect.that(warnings(fine).length === 0 && language(again, 'stop').length === 1 && warnings(again).length === 1 && warnings(again)[0].message.includes('could not start again: '),
                `a restart that failed warned ${warnings(again).length} time(s): ${JSON.stringify(warnings(again).map((event) => event.message))}`);
            expect.that(manifest() === original, 'the manifest changed');
            // What package mode says of a manifest it keeps is not said here, where nothing is generated unasked anyway.
            const keptLine = 'is not marked as generated by VSXcode';
            expect.that([open, changed, failed, afterChange, picked, configured, restarted].every((result) =>
                logLines(result, keptLine).length === 0 && of(result, 'info').every((event) => !event.message.includes(keptLine))),
                'an in-memory window spoke of a kept manifest');
            return { workspace, problems: expect.problems, logs: [open, changed, failed, afterChange, picked, configured, restarted, answered, fine, again] };
        }
    },
    {
        name: 'in-memory mode with nothing selected: nothing starts and nothing warns, and the selection the wizard stores starts the language support',
        run() {
            const expect = expectations('nothing selected');
            const simulator = availableSimulatorName();
            const workspace = makeWorkspace('unselectable');
            // A package folder, for which VSXcode keeps the Swift extension off once its own client runs, and not before.
            fs.mkdirSync(path.join(workspace.root, 'Packages', 'Kit'), { recursive: true });
            fs.writeFileSync(path.join(workspace.root, 'Packages', 'Kit', 'Package.swift'), KIT_MANIFEST);
            const [open, changed, restart, configured] = runSteps(workspace, [
                { kind: 'activate' },
                { kind: 'fire', glob: '**/*.xcproj', event: 'change', relative: PROJECT_JSON },
                { kind: 'command', id: 'vsxcode.restartLanguageServer' },
                { kind: 'command', id: 'vsxcode.generateBuildTasks', inputs: simulator ? [simulator] : [], untilLog: KEPT_OFF, timeoutMs: 120000 }
            ]);
            for (const result of [open, changed, restart, configured]) { checkNoCrash(result, expect); }
            expect.that(simulator !== undefined, 'no available iOS simulator: the wizard was not run');
            expect.that(!of(open, 'state').some((event) => event.key === 'buildTaskConfig'), 'a selection was stored for a target that builds for no listed destination');
            expect.that(logLines(open, '[language] nothing is selected yet').length === 1, 'the log does not say once that nothing is selected');
            for (const [label, result] of [['the open', open], ['a project-file change', changed], ['the restart command', restart]]) {
                expect.that(language(result, 'starting').length === 0 && warnings(result).length === 0,
                    `with nothing selected, ${label} brought ${language(result, 'starting').length} start(s) and ${warnings(result).length} warning(s)`);
                expect.that(!result.changed.includes('Package.swift'), `with nothing selected, ${label} generated Package.swift`);
            }
            expect.that(of(restart, 'info').filter((event) => event.message.includes('no project, target and destination selected')).length === 1,
                'the restart command did not say that there is nothing to restart');
            expect.that(of(configured, 'state').some((event) => event.key === 'buildTaskConfig') && language(configured, 'started').length === 1,
                `the wizard's selection brought ${language(configured, 'started').length} start(s)`);
            // The entries that keep the Swift extension off the workspace's packages come with that start, and none before it.
            const entryWrites = (result) => of(result, 'setting').filter((event) => event.key === EXCLUDE);
            expect.that([open, changed, restart].every((result) => entryWrites(result).length === 0) && entryWrites(configured).length === 1
                && JSON.stringify(entryWrites(configured)[0].value) === JSON.stringify({ '**/Packages/Kit/**': true }),
                `the entries were written ${[open, changed, restart, configured].map((result) => entryWrites(result).length).join(', ')} time(s) in the four steps: ${JSON.stringify(entryWrites(configured))}`);
            return { workspace, problems: expect.problems, logs: [open, changed, restart, configured] };
        }
    },
    {
        name: "in-memory mode: a project-file change that arrives when auto-configure stores its pick is read by activation's own start, the only one",
        run() {
            const expect = expectations('during activation');
            const workspace = makeWorkspace('fresh');
            const edited = replaceOnce(SYNC_APP_JSON, '"IPHONEOS_DEPLOYMENT_TARGET": "18.0"', '"IPHONEOS_DEPLOYMENT_TARGET": "16.0"');
            const [open] = runSteps(workspace, [{
                kind: 'activate',
                onState: { key: 'buildTaskConfig', fire: { glob: '**/*.xcproj', event: 'change', relative: PROJECT_JSON, write: { relative: PROJECT_JSON, contents: edited } } }
            }]);
            checkNoCrash(open, expect);
            expect.that(fs.readFileSync(path.join(workspace.root, PROJECT_JSON), 'utf8') === edited, 'the event at the stored pick was not delivered');
            expect.that(language(open, 'starting').length === 1 && language(open, 'started').length === 1,
                `${language(open, 'starting').length} start(s) were begun and ${language(open, 'started').length} succeeded`);
            const views = language(open, 'view');
            const last = views.length > 0 ? views[views.length - 1].targets.find((target) => target.name === 'SyncApp') : undefined;
            expect.that(last !== undefined && /-ios16\.0-simulator$/.test(last.triple || ''), `the server's answer names ${last && last.triple}, not the edited deployment version`);
            return { workspace, problems: expect.problems, logs: [open] };
        }
    },
    {
        name: 'in-memory mode: a Generate command switches the window to package mode, the settings before the manifest; declined, it changes nothing',
        run() {
            const expect = expectations('generate');
            const workspace = makeWorkspace('fresh');
            const edited = replaceOnce(SYNC_APP_JSON, '"IPHONEOS_DEPLOYMENT_TARGET": "18.0"', '"IPHONEOS_DEPLOYMENT_TARGET": "16.0"');
            const [open, generated, changed] = runSteps(workspace, [
                { kind: 'activate' },
                { kind: 'command', id: 'vsxcode.createFromXcodeproj' },
                { kind: 'fire', glob: '**/*.xcproj', event: 'change', relative: PROJECT_JSON, write: { relative: PROJECT_JSON, contents: edited } }
            ]);
            for (const result of [open, generated, changed]) { checkNoCrash(result, expect); }
            const { MANAGED_MANIFEST_MARKER } = require(path.join(OUT, 'generators', 'packageSwift.js'));
            const manifest = () => { try { return fs.readFileSync(path.join(workspace.root, 'Package.swift'), 'utf8'); } catch { return ''; } };
            expect.that(language(open, 'started').length === 1, 'the language support did not start');
            expect.that(language(generated, 'stop').length === 1 && language(generated, 'starting').length === 0, `the command stopped the language support ${language(generated, 'stop').length} time(s)`);
            expect.that(logLines(generated, `[language] ${OWN_SERVER} ends: Package.swift is generated on request`).length === 1, 'the log does not say once that the mode ended');
            const block = of(generated, 'setting').filter((event) => event.key === 'swift.buildArguments');
            expect.that(block.length === 1 && block[0].manifest === false, `the settings were written ${block.length} time(s), ${block[0] && block[0].manifest ? 'after' : 'before'} the manifest`);
            expect.that(generated.changed.includes('Package.swift') && manifest().split('\n').includes(MANAGED_MANIFEST_MARKER), 'the manifest was not written with the marker');
            expect.that(changed.changed.includes('Package.swift') && manifest().includes('.iOS(.v16)') && language(changed, 'starting').length === 0,
                'after the command a project-file change did not regenerate the manifest, as package mode does');
            const [reopen] = runSteps(workspace, [{ kind: 'activate' }]);
            checkNoCrash(reopen, expect);
            expect.that(logLines(reopen, `[language] ${FILE_BASED}: the workspace root holds VSXcode's Package.swift`).length === 1 && of(reopen, 'language').length === 0,
                'the next window is not in package mode by the manifest');

            // Over a manifest of the user's own the command shows the diff and asks; declined, nothing changes and the support runs on.
            const own = makeWorkspace('ordinary-json');
            const original = hashFiles(own.root)['Package.swift'];
            const [, declined, after] = runSteps(own, [
                { kind: 'activate' },
                { kind: 'command', id: 'vsxcode.createFromXcodeproj', inputs: ['Cancel'] },
                { kind: 'fire', glob: '**/*.xcproj', event: 'change', relative: PROJECT_JSON }
            ]);
            for (const result of [declined, after]) { checkNoCrash(result, expect); }
            expect.that(of(declined, 'quickPick').length === 1, `the overwrite was asked ${of(declined, 'quickPick').length} time(s)`);
            expect.that(language(declined, 'stop').length === 0 && swiftSettings(declined).length === 0 && hashFiles(own.root)['Package.swift'] === original,
                'a declined overwrite stopped the language support, wrote settings or changed the manifest');
            expect.that(logLines(after, '[file-watcher]: build graph refreshed').length === 1, 'after a declined overwrite the language support no longer refreshes');

            // Accepted over such a manifest: the mode ends once, and the settings are written once, before the manifest is VSXcode's.
            const replaced = makeWorkspace('ordinary-json');
            const [, overwritten] = runSteps(replaced, [
                { kind: 'activate' },
                { kind: 'command', id: 'vsxcode.createFromXcodeproj', inputs: ['Overwrite'] }
            ]);
            checkNoCrash(overwritten, expect);
            const overBlock = of(overwritten, 'setting').filter((event) => event.key === 'swift.buildArguments');
            expect.that(language(overwritten, 'stop').length === 1 && logLines(overwritten, `[language] ${OWN_SERVER} ends`).length === 1,
                `over a manifest of the user's own the command ended the mode ${logLines(overwritten, `[language] ${OWN_SERVER} ends`).length} time(s)`);
            expect.that(overBlock.length === 1 && overBlock[0].manifest === true && overBlock[0].managed === false,
                `over a manifest of the user's own the settings were written ${overBlock.length} time(s): ${JSON.stringify(overBlock.map((event) => ({ manifest: event.manifest, managed: event.managed })))}`);
            expect.that(overwritten.changed.includes('Package.swift') && fs.readFileSync(path.join(replaced.root, 'Package.swift'), 'utf8').split('\n').includes(MANAGED_MANIFEST_MARKER),
                "over a manifest of the user's own the accepted command did not write the manifest with the marker");

            // A start still under way when the command ends the mode, which then fails: nobody is told of it, the
            // window being in package mode by then. The first activation stores the selection, so the second starts
            // at once; the stand-in holds that start for 8 s and then fails it, and the command runs meanwhile.
            const late = makeWorkspace('fresh');
            runSteps(late, [{ kind: 'activate' }]);
            const [slow, switched] = runSteps(late, [
                { kind: 'activate' },
                { kind: 'command', id: 'vsxcode.createFromXcodeproj' }
            ], { languageClient: { startDelayMs: 8000, failStart: 1 } });
            for (const result of [slow, switched]) { checkNoCrash(result, expect); }
            expect.that(language(slow, 'starting').length === 1 && language(slow, 'start failed').length === 0, 'the held start had ended before the command ran, so the case shows nothing');
            expect.that(language(switched, 'start failed').length === 1 && warnings(slow).length + warnings(switched).length === 0,
                `a start that failed after the command had ended the mode brought ${warnings(slow).length + warnings(switched).length} warning(s)`);
            expect.that(switched.changed.includes('Package.swift') && logLines(switched, `[language] ${OWN_SERVER} ends`).length === 1, 'the command did not end the mode and write the manifest');
            return { workspace, problems: expect.problems, logs: [open, generated, changed, reopen, declined, after, overwritten, slow, switched] };
        }
    },
    {
        name: 'in-memory mode, SwiftPM project used fully: three files listed and backed up (the settings file too, the Swift extension being there), Package.swift and the settings left, the choice kept for that mode',
        run() {
            const expect = expectations('fully from memory');
            const workspace = makeWorkspace('swiftpm');
            const initial = hashFiles(workspace.root);
            const state = () => JSON.parse(fs.readFileSync(workspace.statePath, 'utf8'));
            const [open] = runSteps(workspace, [{ kind: 'activate', answers: [FULLY] }]);
            checkNoCrash(open, expect);
            const [dialog] = of(open, 'dialog');
            expect.that(of(open, 'dialog').length === 1, `expected one dialog, saw ${of(open, 'dialog').length}`);
            if (dialog) {
                // The settings file: beside the Swift extension the in-memory mode writes its entries there.
                for (const [relative, backup] of [['.vscode/settings.json', 'settings.json_backup'], ['.vscode/.swift-format', '.swift-format_backup'], ['SampleKit.xcodeproj/project.pbxproj', 'project.pbxproj_backup']]) {
                    expect.that(dialog.detail.includes(path.join(workspace.root, relative)) && dialog.detail.includes(backup), `the dialog doesn't list ${relative} with ${backup}`);
                }
                expect.that(!dialog.detail.includes(path.join(workspace.root, 'Package.swift')), 'the dialog lists Package.swift, which this mode does not write');
                expect.that(dialog.detail.includes("VSXcode's own language support") && dialog.detail.includes('generates no Package.swift'), 'the dialog does not say what the mode turns on and leaves');
                expect.that(dialog.changedBeforeAnswer.length === 0 && dialog.effectsBeforeAnswer === 0, 'something changed before the answer');
            }
            const after = hashFiles(workspace.root);
            expect.that(after['.vscode/.swift-format_backup'] === initial['.vscode/.swift-format'] && after['SampleKit.xcodeproj/project.pbxproj_backup'] === initial['SampleKit.xcodeproj/project.pbxproj']
                && after['.vscode/settings.json_backup'] === initial['.vscode/settings.json'], "the three backups don't hold the originals");
            expect.that(after['Package.swift_backup'] === undefined, 'Package.swift was backed up');
            expect.that(after['Package.swift'] === initial['Package.swift'] && after['.vscode/settings.json'] === initial['.vscode/settings.json'] && swiftSettings(open).length === 0,
                'Package.swift or the settings were changed');
            expect.that(language(open, 'started').length === 1 && SYNC_WATCHERS.every((glob) => syncWatchers(open).includes(glob)), 'the language support or file sync did not start');
            expect.that(JSON.stringify(state()[FROM_MEMORY_KEY]) === JSON.stringify({ 'SampleKit.xcodeproj': true }) && (state()[CHOICES_KEY] || {})['SampleKit.xcodeproj'] === undefined,
                `the choice was stored as ${JSON.stringify({ [CHOICES_KEY]: state()[CHOICES_KEY], [FROM_MEMORY_KEY]: state()[FROM_MEMORY_KEY] })}`);

            const [reopen] = runSteps(workspace, [{ kind: 'activate' }]);
            checkNoCrash(reopen, expect);
            expect.that(of(reopen, 'dialog').length === 0 && language(reopen, 'started').length === 1, 'the next in-memory window asked again, or did not start');

            // The same workspace on a toolchain that gives package mode: "fully" was not given for that mode's files.
            const [older] = runPackage(workspace, [{ kind: 'activate', answers: [null] }]);
            checkNoCrash(older, expect);
            const [asked] = of(older, 'dialog');
            expect.that(asked !== undefined && asked.detail.includes(path.join(workspace.root, 'Package.swift')) && asked.detail.includes(path.join(workspace.root, '.vscode', 'settings.json')),
                'a window in package mode did not ask again with Package.swift and the settings file');
            expect.that(older.changed.length === 0 && of(older, 'setting').length === 0, `a dismissed dialog in package mode changed ${older.changed} and wrote ${of(older, 'setting').map((event) => event.key)}`);
            const [olderFully] = runPackage(workspace, [{ kind: 'activate', answers: [FULLY] }]);
            checkNoCrash(olderFully, expect);
            const then = hashFiles(workspace.root);
            expect.that(then['Package.swift_backup'] === initial['Package.swift'] && then['.vscode/settings.json_backup'] === initial['.vscode/settings.json'],
                "package mode replaced the package's own manifest without backing it and the settings up");
            expect.that(olderFully.changed.includes('Package.swift') && (state()[CHOICES_KEY] || {})['SampleKit.xcodeproj'] === 'full' && (state()[FROM_MEMORY_KEY] || {})['SampleKit.xcodeproj'] === undefined,
                `after "fully" in package mode the choice is stored as ${JSON.stringify({ [CHOICES_KEY]: state()[CHOICES_KEY], [FROM_MEMORY_KEY]: state()[FROM_MEMORY_KEY] })}`);
            return { workspace, problems: expect.problems, logs: [open, reopen, older, olderFully] };
        }
    },
    {
        name: 'in-memory mode, SwiftPM project used fully: a Generate command asks with the four files and ends the mode, with "fully" as with "keep"',
        run() {
            const expect = expectations('generate, SwiftPM');
            const made = [];
            for (const choice of [FULLY, KEEP]) {
                const workspace = makeWorkspace('swiftpm');
                // A package folder, for which the in-memory window keeps the Swift extension off; the end of the mode takes the entry out.
                fs.mkdirSync(path.join(workspace.root, 'Packages', 'Kit'), { recursive: true });
                fs.writeFileSync(path.join(workspace.root, 'Packages', 'Kit', 'Package.swift'), KIT_MANIFEST);
                const initial = hashFiles(workspace.root);
                const [open, generated, changed] = runSteps(workspace, [
                    { kind: 'activate', answers: [FULLY], untilLog: KEPT_OFF, timeoutMs: 120000 },
                    { kind: 'command', id: 'vsxcode.createFromXcodeproj', answers: [choice], untilLog: 'removed the excludePathsFromActivation entries VSXcode wrote', timeoutMs: 30000 },
                    { kind: 'fire', glob: '**/*.pbxproj', event: 'change', relative: 'SampleKit.xcodeproj/project.pbxproj' }
                ], { persistSettings: true });
                for (const result of [open, generated, changed]) { checkNoCrash(result, expect); }
                const entryWrites = (result) => of(result, 'setting').filter((event) => event.key === EXCLUDE);
                let settingsNow = {};
                try { settingsNow = JSON.parse(fs.readFileSync(path.join(workspace.root, '.vscode', 'settings.json'), 'utf8')); } catch { /* reported below */ }
                expect.that(entryWrites(open).length === 1 && entryWrites(generated).length === 1 && entryWrites(generated)[0].removed === true && !(EXCLUDE in settingsNow)
                    && !(EXCLUSIONS_KEY in JSON.parse(fs.readFileSync(workspace.statePath, 'utf8'))),
                    `${choice}: the entry written beside the Swift extension was not taken out when the mode ended (${entryWrites(open).length} write(s), then ${JSON.stringify(entryWrites(generated))})`);
                const [dialog] = of(generated, 'dialog');
                expect.that(dialog !== undefined && ['Package.swift', '.vscode/settings.json', '.vscode/.swift-format', 'SampleKit.xcodeproj/project.pbxproj']
                    .every((relative) => dialog.detail.includes(path.join(workspace.root, relative))) && dialog.detail.includes('a generated Package.swift'),
                    `${choice}: the Generate command did not ask with the four files and package mode's text`);
                expect.that(language(open, 'started').length === 1 && language(generated, 'stop').length === 1 && language(generated, 'starting').length === 0 && language(changed, 'starting').length === 0,
                    `${choice}: the language support stopped ${language(generated, 'stop').length} time(s) and started again ${language(generated, 'starting').length + language(changed, 'starting').length} time(s)`);
                const state = JSON.parse(fs.readFileSync(workspace.statePath, 'utf8'));
                const after = hashFiles(workspace.root);
                if (choice === FULLY) {
                    expect.that(after['Package.swift_backup'] === initial['Package.swift'] && generated.changed.includes('Package.swift'), 'fully: the manifest was not backed up and replaced');
                    expect.that((state[CHOICES_KEY] || {})['SampleKit.xcodeproj'] === 'full', 'fully: the choice was not stored as the released one');
                } else {
                    expect.that(after['Package.swift'] === initial['Package.swift'] && of(generated, 'setting').every((event) => event.key === EXCLUDE && event.removed === true)
                        && changed.changed.length === 0, 'keep: something was written beside the removal of the entry');
                    const disposed = of(generated, 'watcherDisposed').map((event) => event.glob);
                    expect.that(SYNC_WATCHERS.every((glob) => disposed.includes(glob)), `keep: sync watchers not stopped (${disposed})`);
                    expect.that((state[CHOICES_KEY] || {})['SampleKit.xcodeproj'] === 'keep' && (state[FROM_MEMORY_KEY] || {})['SampleKit.xcodeproj'] === undefined,
                        'keep: the choice was not stored as keep alone');
                }
                made.push(open, generated, changed);
            }
            return { problems: expect.problems, logs: made };
        }
    },
    {
        name: 'a workspace kept as a SwiftPM package, or dismissed, starts nothing on a fit toolchain; kept, it does not ask the toolchain',
        run() {
            const expect = expectations('kept, fit toolchain');
            const simulator = availableSimulatorName();
            // A selection stored while the project was used fully, as the scenario above this group makes one.
            const managed = makeWorkspace('swiftpm');
            runSteps(managed, [{ kind: 'activate', answers: [FULLY] }]);
            const stored = JSON.parse(fs.readFileSync(managed.statePath, 'utf8')).buildTaskConfig;
            expect.that(stored !== undefined && simulator !== undefined, 'no stored selection or no available iOS simulator: the pick and the wizard were not made');
            // The real lookup, written down by the shim.
            const lookups = path.join(path.dirname(SHIM), `lookups-${process.pid}.log`);
            const asked = () => { try { return fs.readFileSync(lookups, 'utf8').split('\n').filter(Boolean).length; } catch { return 0; } };
            const logged = { environment: shimEnvironment(SHIM, undefined, lookups) };
            const steps = (answers) => [
                { kind: 'activate', answers },
                { kind: 'command', id: 'vsxcode.sidebar.selectSimulator', inputs: simulator ? [simulator] : [] },
                { kind: 'command', id: 'vsxcode.generateBuildTasks', inputs: simulator && stored ? [simulator, stored.schemeName] : [] },
                { kind: 'fire', glob: '**/*.pbxproj', event: 'change', relative: 'SampleKit.xcodeproj/project.pbxproj' }
            ];
            const logs = [];
            for (const [label, state, answers, lookupsExpected] of [
                ['kept', { [CHOICES_KEY]: { 'SampleKit.xcodeproj': 'keep' }, buildTaskConfig: stored }, [], 0],
                // The dialog lists the files of the mode, so the toolchain is asked once before it is shown.
                ['dismissed', { buildTaskConfig: stored }, [null], 1]
            ]) {
                const workspace = makeWorkspace('swiftpm');
                fs.writeFileSync(workspace.statePath, JSON.stringify(state));
                fs.rmSync(lookups, { force: true });
                const initial = hashFiles(workspace.root);
                const results = runSteps(workspace, steps(answers), logged);
                for (const result of results) { checkNoCrash(result, expect); }
                logs.push(...results);
                expect.that(of(results[0], 'dialog').length === answers.length, `${label}: ${of(results[0], 'dialog').length} dialog(s)`);
                expect.that(results.every((result) => of(result, 'language').length === 0), `${label}: the client library was asked: ${results.flatMap((result) => of(result, 'language').map((event) => event.what))}`);
                expect.that(results.every((result) => !logLines(result, '[language] ').length), `${label}: the log names a mode: ${results.flatMap((result) => logLines(result, '[language] '))}`);
                expect.that(asked() === lookupsExpected, `${label}: sourcekit-lsp was looked up ${asked()} time(s), not ${lookupsExpected}`);
                expect.that(changedFiles(initial, hashFiles(workspace.root)).length === 0, `${label}: files changed: ${changedFiles(initial, hashFiles(workspace.root))}`);
            }
            // The control for the lookup: a window that enters in-memory mode asked once.
            const fresh = makeWorkspace('fresh');
            fs.rmSync(lookups, { force: true });
            const [open] = runSteps(fresh, [{ kind: 'activate' }], logged);
            checkNoCrash(open, expect);
            logs.push(open);
            expect.that(asked() === 1 && language(open, 'started').length === 1, `a window in in-memory mode looked sourcekit-lsp up ${asked()} time(s)`);
            return { problems: expect.problems, logs };
        }
    },
    {
        name: 'the Testing view in package mode: the scan\'s tree under each test target, also when resolved as the window opens',
        run() {
            const expect = expectations('Testing view');
            const workspace = makeWorkspace('storyboard');
            // The first window stores the selection; the second has the view resolved at its first moment, as VS Code does
            // when the view shows as the window opens, before the setup has settled the mode.
            const [first] = runPackage(workspace, [PASSED]);
            checkNoCrash(first, expect);
            const [second] = runPackage(workspace, [{ kind: 'activate', resolveTestsAfterMs: 0, untilLog: '\\[tests\\] the Testing view lists' }]);
            checkNoCrash(second, expect);
            const trees = of(second, 'tests').map((event) => event.tree);
            const tree = trees[trees.length - 1] || [];
            const expected = [
                'StoryboardSampleTests | StoryboardSampleTests',
                'StoryboardSampleTests/HostedTests | HostedTests',
                'StoryboardSampleTests/HostedTests/testHosted | testHosted()',
                'StoryboardSampleUITests | StoryboardSampleUITests',
                'StoryboardSampleUITests/UITests | UITests',
                'StoryboardSampleUITests/UITests/testUI | testUI()'
            ];
            expect.that(JSON.stringify(tree) === JSON.stringify(expected), `the tree: ${tree.join(' ; ') || 'none'}`);
            const listed = (second.log || []).filter((line) => /\[tests\]/.test(line));
            expect.that(listed.length >= 1 && listed.every((line) => /lists 2 test\(s\) in 2 class\(es\) of 2 target\(s\), from a scan of the targets' folders$/.test(line)),
                `the log: ${listed.join(' | ') || 'no [tests] line'}`);
            return { problems: expect.problems, logs: [first, second] };
        }
    },
    {
        name: 'the Testing view in package mode: a run of a target the scan finds nothing in creates what the result stream reports',
        run() {
            const expect = expectations('Testing view run');
            const workspace = makeWorkspace('background-build');
            const fixture = path.join(FIXTURES, 'testing-view');
            const lines = fs.readFileSync(path.join(fixture, 'results.console.txt'), 'utf8').split('\n').filter(Boolean)
                .map((line) => line.split('/WORKSPACE').join(workspace.root));
            const stream = fs.readFileSync(path.join(fixture, 'results.stream'), 'utf8').split('file:///WORKSPACE').join(pathToFileURL(workspace.root).href);
            const [first] = runPackage(workspace, [PASSED]);
            checkNoCrash(first, expect);
            const [, ran] = runPackage(workspace, [
                { kind: 'activate', resolveTestsAfterMs: 0, untilLog: '\\[tests\\] the Testing view lists' },
                { kind: 'tests', run: ['VSXcodeCheckTests'], untilLog: '\\[tests\\] the run ended' }
            ], { languageClient: { testRunOutput: { lines, ms: 3000, linesMs: 1200, stream, streamSteps: 6 } } });
            checkNoCrash(ran, expect);
            const added = of(ran, 'test item added');
            const T = 'VSXcodeCheckTests';
            const addedUnder = (id, parent) => added.some((event) => event.id === id && event.parent === parent);
            const states = of(ran, 'test-run');
            const finalState = (id) => states.filter((event) => event.id === id && !['enqueued', 'started'].includes(event.what)).map((event) => event.what).pop();
            expect.that(addedUnder(`${T}/FailingSuite`, T) && addedUnder(`${T}/FailingSuite/Nested`, `${T}/FailingSuite`)
                && addedUnder(`${T}/FailingSuite/Nested/innerFails()`, `${T}/FailingSuite/Nested`) && addedUnder(`${T}/freeFails()`, T)
                && addedUnder(`${T}/FailingCase/testFails`, `${T}/FailingCase`),
            `Swift Testing's and XCTest's tests are created under the target and their suites or classes: ${added.length} item(s)`);
            expect.that(finalState(`${T}/FailingSuite/Nested/innerFails()`) === 'failed' && finalState(`${T}/freeFails()`) === 'failed'
                && finalState(`${T}/DiscoverySuite/parameterized(value:)`) === 'passed' && finalState(`${T}/FailingCase/testSkipped`) === 'skipped',
            `and they get their states: ${['FailingSuite/Nested/innerFails()', 'freeFails()', 'DiscoverySuite/parameterized(value:)', 'FailingCase/testSkipped'].map((id) => `${id} ${finalState(`${T}/${id}`)}`).join(', ')}`);
            expect.that((ran.log || []).some((line) => /\[tests\] the run ended: \d+ passed, \d+ failed, \d+ skipped/.test(line)), 'the run\'s end is logged');
            return { problems: expect.problems, logs: [first, ran] };
        }
    },
    {
        name: 'the restart command: stop and start in in-memory mode, the Swift extension\'s restart in package mode, a message where there is nothing to restart',
        run() {
            const expect = expectations('restart');
            const restart = { kind: 'command', id: 'vsxcode.restartLanguageServer' };
            const fresh = makeWorkspace('fresh');
            const [, running] = runSteps(fresh, [{ kind: 'activate' }, restart]);
            checkNoCrash(running, expect);
            expect.that(language(running, 'stop').length === 1 && language(running, 'started').length === 1 && warnings(running).length === 0 && !running.changed.includes('Package.swift'),
                `in-memory mode: ${language(running, 'stop').length} stop(s), ${language(running, 'started').length} start(s)`);
            const restarts = (result) => of(result, 'command').filter((event) => event.id === 'swift.restartLSPServer');
            const managed = makeWorkspace('managed');
            const [, withIt] = runSteps(managed, [{ kind: 'activate' }, restart]);
            checkNoCrash(withIt, expect);
            expect.that(restarts(withIt).length === 1 && of(withIt, 'language').length === 0 && of(withIt, 'info').length === 0,
                `package mode with the Swift extension: its restart ran ${restarts(withIt).length} time(s)`);
            const alone = makeWorkspace('managed');
            const [, without] = runSteps(alone, [{ kind: 'activate' }, restart], { missingExtensions: [SWIFT_EXTENSION] });
            checkNoCrash(without, expect);
            expect.that(restarts(without).length === 0 && of(without, 'info').filter((event) => event.message.includes('runs no language server of its own')).length === 1,
                `package mode without the Swift extension: ${restarts(without).length} restart(s), ${of(without, 'info').length} message(s)`);
            return { problems: expect.problems, logs: [running, withIt, without] };
        }
    }
];

/** Whether Xcode 27.2 or later is selected: the JSON cases need xcprojformatter. */
function hasJsonXcode() {
    const result = spawnSync('/usr/bin/xcrun', ['-f', 'xcprojformatter'], { encoding: 'utf8' });
    return result.status === 0 && result.stdout.trim() !== '';
}

function main() {
    if (!hasJsonXcode()) {
        console.error('test:swiftpm-project needs Xcode 27.2 or later selected for its JSON cases: `xcrun -f xcprojformatter` found nothing.');
        process.exitCode = 1;
        return;
    }
    // With words after the command, only the scenarios whose name holds one of them run.
    const only = process.argv.slice(2);
    let failures = 0;
    for (const scenario of SCENARIOS.filter((candidate) => only.length === 0 || only.some((word) => candidate.name.includes(word)))) {
        let outcome;
        try {
            outcome = scenario.run();
        } catch (error) {
            outcome = { problems: [`threw: ${error.stack || error}`], logs: [] };
        }
        if (outcome.problems.length === 0) {
            console.log(`  PASS  ${scenario.name}`);
        } else {
            failures++;
            console.log(`  FAIL  ${scenario.name}`);
            for (const problem of outcome.problems) { console.log(`        ${problem}`); }
            for (const [index, result] of outcome.logs.entries()) {
                for (const line of (result.log || []).slice(-12)) { console.log(`        log ${index}: ${line.slice(0, 160)}`); }
            }
        }
        for (const workspace of MADE.splice(0)) { cleanUp(workspace); }
    }
    fs.rmSync(path.dirname(SHIM), { recursive: true, force: true });
    if (failures > 0) {
        console.log(`\n${failures} scenario(s) failed.`);
        process.exitCode = 1;
        return;
    }
    console.log('\nSwiftPM project check OK.');
}

main();
