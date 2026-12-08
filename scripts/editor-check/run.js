#!/usr/bin/env node
/**
 * Editor check: what does the extension do in a real VS Code window?
 *
 * It drives an isolated VS Code: a profile and an extensions folder of its own under the system temp folder (a
 * profile path has to be short, since VS Code binds a socket in it), the Swift extension and LLDB DAP copied in from
 * the user's extensions folder, and two development extensions, VSXcode from this repository and a small helper
 * (scripts/editor-check/helper) that runs a list of steps and writes what it saw. The user's own profile and
 * extensions are never touched. The workspace is a temp copy of the check's own project
 * (scripts/fixtures/background-build/), in a folder whose name holds glob characters: a main target whose file
 * imports the second target and a local package, unit tests with a module only they use, all of which build for iOS
 * and the Mac, and a probe target for iOS alone with the files of the one-target fixture
 * (scripts/fixtures/build-server/), an Objective-C file and a file using a macro, whose deliberate errors no scheme
 * the check builds compiles: the workspace's shared settings turn xcodebuild's made-up schemes off, so that no scheme
 * builds that target, and VSXcode, which builds the scheme that builds a file in front, builds none for those files. The second target's build waits in a script phase while a marker file outside the
 * workspace exists, so the check decides when a build ends.
 *
 * A run launches VS Code once, which is the one time it takes the focus: a new window comes to the front, and so
 * does another folder opened in the same window, while a reload does not. So the run has one window, and every
 * scenario is a reload of it. Between two scenarios the window is parked: an empty folder stands in the workspace's
 * place, and the window is loaded on that, with VSXcode not activated. VS Code is launched parked, too. A scenario
 * begins with the window reloading onto the folder, whose contents are back, and ends as a closed window does: the
 * helper closes the editors, puts the folder's contents aside, makes the empty folder in their place and reloads
 * the window, so that VS Code deactivates VSXcode and nothing of it, or of the Swift extension, starts. The swap
 * comes before the reload because VS Code starts the next extension host without waiting for the old one (0.36 to
 * 1.36 s after it tells the old one to end, over 40 reloads): an old one that takes longer to deactivate is still
 * there, as one with a deactivation of 1 to 1.5 s was. The runner waits for
 * the old host's exit, for its language servers to be gone, and for the end of the parked one's startup (VS Code's
 * log of its extension hosts says "Eager extensions activated" once that host's `workspaceContains` searches are
 * over, after which the folder's contents activate nothing), puts the contents back, and only then looks at the
 * folder and prepares the next scenario. What a server of the Swift extension still writes after the swap, SwiftPM's
 * build folder, lands in the empty folder and goes with it; the check notes it, and fails for anything else there. Runner and helper pass numbered orders and answers through a folder outside the workspace. VS Code
 * keeps one log folder for the run: an output channel gets a new file with every extension host, while the client's
 * message trace and the Swift extension's own log go on in one file each, so a scenario's logs are what the files
 * gained. The stand-in for xcrun (scripts/lib/xcrun-shim.js) is first on the PATH for the whole run and takes what
 * it does from a file, and the client's message trace is on for the whole run. Below, "a window" is one such
 * scenario.
 *
 * By default it checks the in-memory mode, which a folder without a Package.swift of VSXcode's gets on a fit
 * toolchain, in ten scenarios:
 *  - A first open with nothing built, with the client library's message trace on (every message VSXcode's
 *    SourceKit-LSP client sends and receives, in the file VS Code keeps for the client's output channel). The
 *    editor's first build starts and waits, and the importing file has no diagnostics meanwhile; VSXcode's Build
 *    command stops that build before its own starts, and while the user's Build runs, in its own folder, the file
 *    still has none: the request waits for a build of the editor's that runs to its end. The Build ends with exit
 *    code 0; the editor's build then starts again in the workspace's own folder, after which the importing file is
 *    clean with no edit and nothing more is built. The lines the editor's build printed give Xcode's own arguments to
 *    the targets it compiled, the tests among them, and make the local package's target one of the build server's,
 *    so that at the window's end a file of the package gets hover on a type from the package's other file; nothing
 *    is kept of what the user's Build printed. A test file's import of a module only the tests use resolves. The
 *    probe file gets the simulator branch's error and one hover result;
 *    go-to-definition on an SDK type opens a generated interface under VSXcode's own URI scheme; an Objective-C file
 *    gets hover; nothing about a file outside the folder is sent to the server; Expand Macro makes the server name
 *    its expansions, which open with their text; a file using a Core Data entity is type-checked against the class
 *    momc generates; a compilation condition added in the project file moves an error to the other branch of an
 *    `#if` while the build that change brought is still waiting, and a file created in the synchronized folder is
 *    served, with the same server process; a killed server comes back and answers again; a function added to the
 *    second target and used in the importing file resolves once a build of the editor's has ended; the workspace
 *    folder gets no Package.swift and no .build, and its settings file holds the one entry that keeps the Swift
 *    extension off the local package (`swift.excludePathsFromActivation`) and nothing else; closing the window while a build of the editor's waits
 *    leaves no xcodebuild, ends SourceKit-LSP and removes the build server's folder; the index and the editor's
 *    build folder are kept under ~/Library/Developer/VSCode/Index.
 *  - A reopen, where the selection is already stored and the server starts beside the workspace setup: with the
 *    stamp a build of the window before left, no request waits for a build, one build brings the output up to date,
 *    and open files are asked to look again after it. The arguments kept by the window before are served from the
 *    start. Before it opens, the check puts two Swift files where a remote package's checkout lies (under the
 *    editor's build folder) and one elsewhere under that
 *    folder, and adds a package target for the two to the kept arguments: the first gets hover on a type from the
 *    second through VSXcode's client, the file elsewhere gets none and nothing about it reaches the server. This
 *    window has the message trace on as well. At its end the helper runs `testing.refreshTests`, and VSXcode's log
 *    then says the Testing view lists the fixture's one test from SourceKit-LSP.
 *    A package's file is opened last in its window, and what VSXcode's own server answered is read from the trace:
 *    with the Swift extension installed, VSXcode's entry keeps that extension from taking the package's folder; where
 *    it takes one all the same, the check says which and removes its build folder before the next window. No editor
 *    is carried over to the next window: with a package's file restored in front, the Swift extension would take
 *    the package before that window's first step.
 *  - Two windows beside the Swift extension, with its subfolder search off and on (set in the check's profile), the
 *    entry for the local package there from their start (the first window wrote it once VSXcode's client ran, as its
 *    log says). In each: the workspace settings hold it and nothing else; the window
 *    opens with no folder held by that extension and one hover result for a project file's own symbol; once a file of
 *    the local package is opened that extension takes no folder and fires no folder event, one language server runs,
 *    both files have one hover result, and no notice is shown.
 *  - A window in package mode with the Swift extension, for which the check puts an outdated manifest of VSXcode's
 *    in the folder, the entry the windows before left in the settings: VSXcode removes the entry it wrote, the Swift
 *    extension's server runs with the workspace's swift.buildArguments, as they are then, on its command line, and
 *    the local package's file has a hover result from it, which the entry would have taken away.
 *  - A window in which Generate Package.swift is run, on a folder with nothing generated in it (after the one
 *    above, whose mark that command's settings pass would clear): VSXcode's own server stops and no entry of its
 *    client is left, the manifest is written with VSXcode's marker and the destination's settings with it, the log
 *    holds no failed restart, and the Swift extension's server comes up with those settings on its command line.
 *  - Two windows in which the stand-in for xcrun changes the lookup of sourcekit-lsp, each on the folder with
 *    nothing generated in it. With none to find the window is in package mode by its toolchain and generates the
 *    package; with one that exits at once VSXcode says why its start failed, runs no server and writes nothing in
 *    the folder.
 *  - Three windows without the Swift extension, which is optional: the helper uninstalls it from the window before
 *    them, so they come last. In-memory mode: a project file gets its diagnostics and one hover result, the local
 *    package's file exactly one hover result and no build folder of the Swift extension's, a generated interface is
 *    Swift, a Build made to fail leaves the failing file's error in the Problems view, and the Restart Language
 *    Server command brings another server process that serves the probe file again with no edit. What would write
 *    in package mode: a project-file change and a device pick refresh the build graph and write nothing, and
 *    VSXcode's log holds no line about the Swift extension's settings, which is what shows, with that extension
 *    gone, that the pick stopped where the in-memory mode stops it (after the window before it, so that a pick of
 *    another kind of destination can't change what that one builds). The pick is My Mac, for which nothing is
 *    built: the editor's build runs for the Mac, unsigned, into the same folder, and after it a file of the main
 *    target shows the Mac branch's warning in place of the phone's, the importing file knows a function of the
 *    second target, and the probe file, whose target builds for iOS alone, shows the device branch's error. Package
 *    mode, by an outdated manifest of VSXcode's the check puts in the folder, with no settings: Package.swift is
 *    regenerated, none of the Swift extension's settings is written, and VSXcode's log says why and holds no failed
 *    write.
 * With --package it checks package mode in a folder that holds an outdated Package.swift of VSXcode's, as an
 * existing workspace does: the window gets what the released extension gives, the regenerated Package.swift
 * and the swift.buildArguments block, loads none of the in-memory mode's code, and a Build made to fail leaves
 * the failing file's error in the Problems view, once and as the build tasks always reported it, which the Build
 * that succeeds takes away again.
 *
 * Both runs press VSXcode's Build, which builds for real into ~/Library/Developer/VSCode/DerivedData/<workspaceKey>/VSXcodeCheckMain,
 * isolated per temp workspace and removed at the end alongside the index and Core Data classes. The editor's builds of
 * the in-memory run go into the temp workspace's own folder under ~/Library/Developer/VSCode/Index, which is removed with the index.
 *
 * Usage: npm run test:editor                 in-memory mode
 *        npm run test:editor -- --package    package mode
 * Needs VS Code's `code` launcher, the Swift extension and LLDB DAP installed, and a full Xcode with Swift 6.4 or
 * later. One VS Code window opens for a run and takes the focus once, when it opens; leave it alone, and keep the
 * Mac awake: a run that was suspended (a closed lid) says so at its end, and what failed in it may have failed
 * because of that. VS Code draws no peek view in a window that isn't in front: the check then says so and skips
 * that one look at the view.
 */
// What this check covers, in full (moved from CLAUDE.md):
// `npm run test:editor` — Check what the extension does in a real VS Code window. It drives an isolated VS Code (a
// profile and an extensions folder of its own under the system temp folder, the Swift extension and LLDB DAP copied
// from the user's extensions folder, VSXcode from this repository and the helper in `scripts/editor-check/helper` as
// development extensions) on a temp copy of the check's own project (`scripts/fixtures/background-build/`), in a folder
// whose name holds glob characters: a main target whose file imports a second target and a local package, unit tests
// with a module only they use, all of which build for iOS and the Mac, and a probe target for iOS alone with the
// one-target fixture's files, an Objective-C file and a file using a macro, whose deliberate errors no scheme the check
// builds compiles (the workspace's shared settings turn xcodebuild's made-up schemes off, so that no scheme builds the
// probe target, and the first in-memory window requires VSXcode's log to say so once and every build of the editor's to
// be the selected scheme's). The second target's build waits in a script phase while a marker file outside the
// workspace exists, so the check decides when a build ends (the main target has a script phase of the same kind at its
// end, for a second marker this check never makes). The helper runs the steps the script hands it and writes what it
// saw. A run launches VS Code once, which is the one time it takes the focus (measured: a new window comes to the
// front, and so does another folder opened in the same window, even when launched with `open -g`; a reload does not).
// So the run has one window and every scenario is a reload of it; below, "a window" is one such scenario. Between two
// scenarios the window is parked: an empty folder stands in the workspace's place and the window is loaded on that,
// with VSXcode not activated; VS Code is launched parked, too. A scenario begins with the window reloading onto the
// folder, whose contents are back, and ends as a closed window does: the helper closes the editors, puts the folder's
// contents aside, makes the empty folder in their place and reloads the window, so that VS Code deactivates VSXcode (a
// reload does run `deactivate`, once the extension's activation has ended) and nothing of it or of the Swift extension
// starts. The swap comes before the reload because VS Code starts the next extension host without waiting for the old
// one: 0.36 to 1.36 s after it tells the old one to end (40 reloads), where an old one whose deactivation took 1 to 1.5
// s was still there. The runner waits for the old host's exit and for the end of the parked one's startup: VS Code's
// log of its extension hosts says "Eager extensions activated" once that host's `workspaceContains` searches are over
// (read in VS Code 1.145's extension-host code), after which what the folder comes to hold activates nothing. Over 21
// parked hosts of two runs the helper was activated 0.05 to 0.12 s after its host's start and the startup ended 0.02 to
// 0.07 s after that, so contents put back on the helper's word alone could have started VSXcode in the parked window.
// It also waits for the scenario's language servers (the old host's `sourcekit-lsp` children, VSXcode's and the Swift
// extension's) to be gone. Then the contents go back, and only then does the runner look at the folder and prepare the
// next scenario; each reload and the quit report that VSXcode was not activated in the parked window. A server of the
// Swift extension goes on writing for a moment after the swap, so SwiftPM's build folder can come into the empty folder
// (`.build` at its root, or in the local package's folder, where that extension held either as a package): that is
// noted and goes with the folder, and anything else there fails the check. Runner and helper pass numbered orders and
// answers through a folder outside the workspace. VS Code keeps one log folder for the run: an output channel gets a
// new file with every extension host, while the client's message trace and the Swift extension's own log go on in one
// file each, so a scenario's logs are what the files gained. The stand-in for `xcrun` (`scripts/lib/xcrun-shim.js`) is
// first on the `PATH` for the whole run and takes what it does from a file beside it; the client's message trace is on
// for the whole run; and the Swift extension is uninstalled from the window (`workbench.extensions.uninstallExtension`)
// before the scenarios without it, which come last. With `npm run test:editor -- --package`, one window in a folder
// that holds an outdated `Package.swift` of VSXcode's, as an existing workspace does: VSXcode's log must name package
// mode by that manifest, the workspace must get the regenerated `Package.swift` and the `swift.buildArguments` block,
// no build server or index folder may appear, the extension host must have loaded none of the in-memory mode's modules
// but the build graph (`out/buildServer/buildGraph.js`, from which the generation reads each target's files), and a
// Build made to fail must leave the failing file's error in the Problems view, once and with the source `swiftc` the
// build tasks always gave, which the Build that succeeds takes away (the helper lists the view's entries by file name:
// in the temp folder a build names a file under `/var` and the editor under `/private/var`). By default, ten scenarios
// in the one window, in in-memory mode by the rule (the mode is read from VSXcode's log line). A first open with
// nothing built, with the client library's message trace on (the client's log level at trace through `--log`, plus
// `vsxcode.sourcekit-lsp.trace.server` in the profile, put every message into the file VS Code keeps for the client's
// output channel): the editor's first build starts and waits, and the importing file has no diagnostics meanwhile;
// VSXcode's Build command stops that build before its own starts, and while the user's Build runs, into its own folder,
// the file still shows nothing, since the request waits for a build of the editor's that runs to its end; the Build
// task ends with exit code 0, the editor's build starts again in the workspace's own folder, and after it the file is
// clean with no edit, a function of the second target is known in it, and no further build follows; the lines the
// editor's build printed give the four targets it compiled Xcode's own arguments and add the local package's target,
// and nothing is kept of what the user's Build printed; a test file's import of a module only the tests use resolves;
// the probe file's simulator-branch error and one hover result; a generated interface under `vsxcode-sourcekit-lsp`,
// which the server gets under its own scheme; hover in Objective-C; no hover for a Swift file outside the folder and
// nothing about it sent to the server; `initialize` naming the folder alone and declaring no formatting; the active
// document reported; Expand Macro making the server name its expansions, the first of which opens with its text; a file
// using a Core Data entity type-checked against the class momc generates; a compilation condition added in the project
// file moving an error to the other branch of an `#if` while the build that change brought is still held on the marker,
// and a file created in the synchronized folder getting hover, with the same server process; a killed server coming
// back and answering; a function added to the second target and used in the importing file resolving once a build of
// the editor's has ended; no `Package.swift`, `.build` or settings file in the folder; a file of the local package
// getting hover on a type from the package's other file from VSXcode's own server, and its manifest one hover result on
// `Package(` from it; no `xcodebuild` left when the window closes while a build of the editor's waits; SourceKit-LSP
// and the build server's folder gone after the window closes; the index and the editor's build folder under
// `~/Library/Developer/VSCode/Index`. A reopen, also with the message trace, where the stored selection lets the server
// start beside the workspace setup (the time to the first diagnostics is printed): with the stamp a build of the window
// before left, no request waits for a build, one build brings the output up to date, and open files are asked to look
// again after it; the arguments kept by the window before are served from the start; and of the files the check puts
// into the editor's build folder before this window (a package with its manifest under `SourcePackages/checkouts`, a
// target for its two files filed by the module's own writer, and one file elsewhere), the one elsewhere gets no hover
// and nothing about it is sent to the server, and the checkout's file and the local package's get hover on a type from
// their target's other file from VSXcode's own server. A package's file is opened last in its window, and what
// VSXcode's server answered is read from the message trace: with the Swift extension installed, opening such a file
// makes that extension take the package's folder for its own (a server of its own there, an index build in the folder's
// `.build`, answers for other Swift files too), which the check reports as a note and whose build folder it removes
// before the next window; no editor is carried over to the next window, since with a package's file restored in front
// the Swift extension would take the package before that window's first step. In the windows beside the Swift extension
// the workspace's settings file holds the entry that keeps that extension off the local package
// (`swift.excludePathsFromActivation`, `**/VSXcodeCheckPackage/**`) and nothing else, written in the first window once
// VSXcode's client runs, as its log says. Two windows beside the Swift extension, with its subfolder search off and on
// (set in the check's profile), and that entry there from their start: each opens with no folder held by that extension
// and one hover result for a project file's own symbol; once a file of the local package is opened that extension takes
// no folder and fires no folder event, one language server runs, both files have one hover result, and no notice is
// shown. A window in package mode with the Swift extension, for which the check puts an outdated manifest of VSXcode's
// in the folder, the entry the windows before left in the settings (what says that VSXcode wrote it is in the profile):
// VSXcode removes it with no failed write or restart, the Swift extension's server runs with the workspace's
// `swift.buildArguments`, as they are then, on its command line, and the local package's file has a hover result from
// it. A window on the folder as 3.13.0 left it (VSXcode's outdated manifest, a `Package.resolved`, a `.build` and the
// settings block): VSXcode offers to remove the generated package, the helper presses Remove and Reload and answers
// before the reload VSXcode makes, and in the window that reload brings (the next order, another extension host) the
// four are gone, also after the window's builds, the probe file's error comes from VSXcode's server, and one editor
// build runs, none for what the removal took away nor for the Core Data classes the window generates anew. A window in
// which Generate Package.swift is run, on a folder with nothing generated in it: no server of VSXcode's runs after the
// command and no entry of its client is left for the probe file, the manifest carries VSXcode's marker, the log holds
// no failed restart or write, and the Swift extension's server comes up with the workspace's `swift.buildArguments` on
// its command line. Two windows in which the stand-in for `xcrun` changes the lookup of `sourcekit-lsp`, each on a
// folder with nothing generated in it: with none to find the window is in package mode by its toolchain and generates
// the package; with one that exits at once VSXcode logs why its start failed, runs no server and writes nothing in the
// folder. Then three windows without the Swift extension. In in-memory mode a project file gets its diagnostics and one
// hover result, the local package's file exactly one hover result and its folder no `.build`, a generated interface is
// Swift, a Build made to fail leaves the failing file's error in the Problems view, the Restart Language Server command
// brings another server process that serves the probe file again with no edit, and nothing is generated. A build
// configuration picked through its command, Release and then Debug again, moves the diagnostics as the configuration
// compiles them: a main-target file's unused local in its `#if DEBUG` branch, served by Xcode's own arguments once the
// editor's Release build has ended, gives way to the one in its `#else` branch, and so does a probe-target file's error,
// served by the translation; Release's products lie beside Debug's, and Debug picked back brings its branch back. A
// project-file change and a device pick refresh the build graph and write nothing, and VSXcode's log holds no `[sourcekit-lsp]` line
// (without the Swift extension VS Code would refuse a settings write anyway, so that line, which VSXcode logs once it
// is past the point where the in-memory mode stops a pick, is what shows that it stopped there); it comes after the
// window before it so that a pick of another kind of destination can't change what that one builds. The pick is My Mac,
// the picker's first entry, for which nothing is built: the editor's build runs for the Mac, unsigned, into the same
// folder, and after it a file of the main target shows the warning of its `#if os(macOS)` branch in place of the
// other's, the importing file knows a function of the second target, and the probe file, whose target builds for iOS
// alone, shows the device branch's error. In package mode, by an outdated manifest of VSXcode's the check puts in the
// folder, with no settings, `Package.swift` is regenerated, no settings file appears, and VSXcode's log says that the
// Swift extension isn't there and holds no failed write. At the end VS Code quits and its window closes. Both runs
// press VSXcode's Build, which builds for real into `~/Library/Developer/VSCode/DerivedData/<workspaceKey>/VSXcodeCheckMain`,
// isolated per temp workspace and removed at the end alongside its index and Core Data classes. The editor's builds of the in-memory run go into the temp workspace's own folder under
// `~/Library/Developer/VSCode/Index`, which is removed at the end. Requires VS Code's `code` launcher, the Swift
// extension and LLDB DAP installed (the check copies both), and a full Xcode with Swift 6.4 or later. One VS Code
// window opens for a run and takes the focus once, when it opens; leave it alone, and keep the Mac awake: a run that
// was suspended (the lid closed 30 s into one, and every wait after that ran out) says so at its end, and what failed
// in it may have failed because of that. VS Code draws no peek view in a window that isn't in front: the check then
// says that the view was not looked at. **Re-run after every Xcode or VS Code upgrade.**
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const REPO = path.resolve(__dirname, '..', '..');
/** The check's own project, and the one-target fixture whose files its probe target holds. */
const PROJECT_FIXTURE = path.join(REPO, 'scripts', 'fixtures', 'background-build');
const FIXTURE = path.join(REPO, 'scripts', 'fixtures', 'build-server');
const BUNDLE = 'VSXcodeCheck.xcodeproj/';
const PROJECT = `${BUNDLE}project.xcproj`;
const SCHEME = 'VSXcodeCheckMain';
/** The probe target's settings are found by this line of theirs. */
const PROBE_SETTING = '"PRODUCT_BUNDLE_IDENTIFIER": "com.example.check.probe",';
/** The file that imports the second target and the package, and the second target's file. */
const USES = 'Main/UsesKit.swift';
// The build configuration's files: a main-target file served with Xcode's own arguments, a probe-target one with the translation.
const CONFIGURATION_FILE = 'Main/Configuration.swift';
const CONFIGURATION_PROBE = 'One/BuildConfiguration.swift';
const KIT = 'Kit/Kit.swift';
/** A test file: it imports a module that nothing but the tests use. */
const TESTS_FILE = 'Tests/KitTests.swift';
/** A file of the main target with an unused value in each branch of `#if os(macOS)`: the warning says which platform it is served for. */
const PLATFORM = 'Main/Platform.swift';
/** A file of the local package; the type it uses is declared in the package's other file. */
const GREETER = 'VSXcodeCheckPackage/Sources/VSXcodeCheckPackage/Greeter.swift';
/** The local package's manifest, which VSXcode serves as a target of its own. */
const PACKAGE_MANIFEST = 'VSXcodeCheckPackage/Package.swift';
/** What stands in for a remote package's checkout in the editor's build folder, and a file beside it that is no checkout's. */
const CHECKOUT_ROOT = ['SourcePackages', 'checkouts', 'CheckedOut'];
const CHECKOUT = [...CHECKOUT_ROOT, 'Sources', 'CheckedOut'];
const CHECKOUT_MANIFEST = '// swift-tools-version: 5.9\nimport PackageDescription\n\nlet package = Package(\n    name: "CheckedOut",\n    products: [.library(name: "CheckedOut", targets: ["CheckedOut"])],\n    targets: [.target(name: "CheckedOut")]\n)\n';
const CHECKOUT_FILES = {
    'One.swift': 'public struct CheckedOutThing {\n    public let other: CheckedOutOther? = nil\n}\n',
    'Two.swift': 'public struct CheckedOutOther {\n    public let value = 1\n}\n'
};
const ELSEWHERE = ['SourcePackages', 'elsewhere', 'NotServed.swift'];
/** A line that makes the second target's file fail to compile, for the builds that are to fail. */
const BROKEN_LINE = '\nlet brokenForTheCheck: Int = "text"\n';
const SWIFT_EXTENSION = 'swiftlang.swift-vscode';
/** The Swift extension's switch for its own language server, and the local package's folder as that extension names it. */
const PACKAGE_FOLDER = 'VSXcodeCheckPackage';
/** VSXcode's log lines about its background builds. */
const STARTED = 'background build started';
const ENDED = 'background build ended';
const STOPPED = 'background build stopped';
const LOOKED = 'open files asked to look at the build output again';
/** What VSXcode logs once the Testing view lists the fixture's tests through SourceKit-LSP: its one test class. */
const TESTS_LISTED = '\\[tests\\] the Testing view lists 1 test\\(s\\) in 1 class\\(es\\) of 1 target\\(s\\), from SourceKit-LSP';
/** The refresh a build's lines bring when they changed what is kept of Xcode's arguments. */
const RECORDED = '\\[xcode-arguments\\]: build graph refreshed';
const HELPER = path.join(__dirname, 'helper');
/** Which run this is: the scenarios of the in-memory mode, or with --package the one in package mode. */
const PACKAGE_RUN = process.argv.includes('--package');
/** A manifest VSXcode generated some time ago: its marker line makes the folder an existing workspace, in package mode. */
const OUTDATED_MANIFEST = '// swift-tools-version: 5.9\n// Managed by VSXcode — changes will be overwritten\n\nimport PackageDescription\n\nlet package = Package(name: "Outdated")\n';
/** What VSXcode's log calls the two language modes. */
const OWN_SERVER = "language support from VSXcode's own server";
const FILE_BASED = 'file-based language support';
/** VSXcode's log line for the mode a window is in. */
const MODE_LINE = new RegExp(`\\[language\\] (${OWN_SERVER}|${FILE_BASED}): [^\\n]*`);
const IN_MEMORY_BY_RULE = new RegExp(`\\[language\\] ${OWN_SERVER}: the workspace root holds no Package\\.swift`);
const PACKAGE_BY_MANIFEST = new RegExp(`\\[language\\] ${FILE_BASED}: the workspace root holds VSXcode's Package\\.swift`);
const REQUIRED_EXTENSIONS = ['swiftlang.swift-vscode', 'llvm-vs-code-extensions.lldb-dap'];
const manifest = require(path.join(REPO, 'package.json'));
const EXTENSION_ID = `${manifest.publisher}.${manifest.name}`;
/** VSXcode's SourceKit-LSP client: its id (the settings prefix of its trace), its channel's file, its URI scheme. */
const CLIENT_ID = 'vsxcode.sourcekit-lsp';
const CHANNEL_FILE = 'VSXcode SourceKit-LSP.log';
const EDITOR_SCHEME = 'vsxcode-sourcekit-lsp';
const SERVER_SCHEME = 'sourcekit-lsp';
/** A folder name with the characters a glob gives meaning to: the client's selector must take it literally. */
const WORKSPACE_NAME = 'work [a]{b}*c';
const GENERATED = ['Package.swift', 'Package.resolved', '.build', '.vscode'];
/** The project's shared settings with xcodebuild's made-up schemes turned off. */
const WORKSPACE_SETTINGS = '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n<dict>\n\t<key>IDEWorkspaceSharedSettings_AutocreateContextsIfNeeded</key>\n\t<false/>\n</dict>\n</plist>\n';

/** The one module of the in-memory mode a package-mode window loads: the generation reads the targets' files from the build graph. */
const PACKAGE_MODE_GRAPH = path.join(REPO, 'out', 'buildServer', 'buildGraph.js');
/** What only the in-memory mode needs: the client module, the build server and graph, the scheme files' reader, and the two libraries. */
const IN_MEMORY_MODULES = [
    path.join(REPO, 'out', 'providers', 'languageClient.js'),
    path.join(REPO, 'out', 'buildServer') + path.sep,
    path.join(REPO, 'out', 'parsers', 'schemes.js'),
    path.join(REPO, 'node_modules', 'vscode-jsonrpc') + path.sep,
    path.join(REPO, 'node_modules', 'vscode-languageclient') + path.sep
];

const EXTRA_FILES = {
    'One/Legacy.h': '#import <Foundation/Foundation.h>\n\n@interface Legacy : NSObject\n- (NSString *)shout:(NSString *)text;\n@end\n',
    'One/Legacy.m': '#import "Legacy.h"\n\n@implementation Legacy\n- (NSString *)shout:(NSString *)text {\n    return [text uppercaseString];\n}\n@end\n',
    'One/Model.swift': 'import Observation\n\n@Observable\nfinal class Model {\n    var count = 0\n}\n',
    // A warning in each branch, as Platform.swift has: an unused local in a function. Which one shows says whether DEBUG holds.
    'Main/Configuration.swift': 'struct BuildConfigurationInUse {\n    func name() -> String {\n        #if DEBUG\n        let inDebug = 1\n        return "Debug"\n        #else\n        let inRelease = 1\n        return "Release"\n        #endif\n    }\n}\n',
    // An error in each branch of the probe target, which no scheme builds: its translation decides.
    'One/BuildConfiguration.swift': 'struct BuildConfigurationProbe {\n    func run() {\n        #if DEBUG\n        let inDebug: Int = "debug branch"\n        #else\n        let inRelease: Int = "release branch"\n        #endif\n    }\n}\n',
    // One error in each branch: which one shows says whether the target's compilation conditions hold FLIPPED.
    'One/Flip.swift': 'struct Flip {\n    func run() {\n        #if FLIPPED\n        let flipped: Int = "flipped branch"\n        #else\n        let plain: Int = "plain branch"\n        #endif\n    }\n}\n',
    // A Core Data model whose entity gets its class generated, and a file whose one error needs that class's property.
    'One/Store.xcdatamodeld/Store.xcdatamodel/contents': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<model type="com.apple.IDECoreDataModeler.DataModel" documentVersion="1.0" lastSavedToolsVersion="22522" systemVersion="23C71" minimumToolsVersion="Automatic" sourceLanguage="Swift" userDefinedModelVersionIdentifier="">
    <entity name="Item" representedClassName="Item" syncable="YES" codeGenerationType="class">
        <attribute name="title" optional="YES" attributeType="String"/>
    </entity>
</model>
`,
    'One/UsesStore.swift': 'import CoreData\n\nfunc describe(_ item: Item) -> Int {\n    let wrong: Int = item.title\n    return wrong\n}\n'
};
/** What the steps of the first window write themselves, and what xcodebuild keeps in a local package's folder. */
const WRITTEN_BY_STEPS = ['One/Later.swift'];
/** Beside the Swift extension, the in-memory mode's one write in the folder: the entry that keeps that extension off the local package. */
const EXCLUDE = 'swift.excludePathsFromActivation';
const SETTINGS_FILE = '.vscode/settings.json';
const EXCLUSION_ENTRY = `**/${'VSXcodeCheckPackage'}/**`;
/** The workspace settings as they are now, or undefined where there is no file. */
const workspaceSettings = (setup) => { try { return JSON.parse(fs.readFileSync(path.join(setup.workspace, SETTINGS_FILE), 'utf8')); } catch { return undefined; } };
/** Whether the workspace settings hold the entry for the local package and nothing else. */
const holdsEntryAlone = (setup) => {
    const settings = workspaceSettings(setup);
    return settings !== undefined && Object.keys(settings).length === 1 && JSON.stringify(settings[EXCLUDE]) === JSON.stringify({ [EXCLUSION_ENTRY]: true });
};
const XCODES_OWN = ['VSXcodeCheckPackage/.swiftpm/'];
const OUTSIDE_FILE = 'struct OutsideTheWorkspace {\n    let value = 1\n}\n';
const { writeXcrunShim, shimEnvironment, setShimLookup } = require('../lib/xcrun-shim.js');
const { compareVersions } = require('../lib/xcodebuild.js');

let failures = 0;
// A timer due every second notices a suspended run (the Mac slept), whose run-out waits say nothing about VSXcode.
let suspendedMs = 0;
let lastTick = Date.now();
setInterval(() => {
    const now = Date.now();
    if (now - lastTick > 15000) { suspendedMs += now - lastTick; }
    lastTick = now;
}, 1000).unref();
function report(ok, label, detail) {
    console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}${detail !== undefined && detail !== '' ? `  (${detail})` : ''}`);
    if (!ok) { failures += 1; }
}
function note(text) {
    console.log(`  NOTE  ${text}`);
}

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const seconds = (milliseconds) => `${(milliseconds / 1000).toFixed(1)} s`;

function stop(message) {
    console.error(`test:editor ${message}`);
    process.exit(1);
}

function filesUnder(folder, relative = '', found = []) {
    for (const entry of fs.readdirSync(path.join(folder, relative), { withFileTypes: true })) {
        const place = relative ? `${relative}/${entry.name}` : entry.name;
        if (entry.isDirectory()) { filesUnder(folder, place, found); } else { found.push(place); }
    }
    return found.sort();
}

/** The files under a folder whose name passes the test, in path order. */
function filesNamed(folder, test, found = []) {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
        const full = path.join(folder, entry.name);
        if (entry.isDirectory()) { filesNamed(full, test, found); } else if (test(entry.name)) { found.push(full); }
    }
    return found.sort();
}

/** The two extensions VSXcode runs beside, as the user has them installed. */
function installedExtensions() {
    const source = path.join(os.homedir(), '.vscode', 'extensions');
    let entries = [];
    try {
        entries = JSON.parse(fs.readFileSync(path.join(source, 'extensions.json'), 'utf8'));
    } catch {
        // Reported below.
    }
    const found = REQUIRED_EXTENSIONS.map((id) => entries.find((entry) => entry.identifier?.id === id && fs.existsSync(path.join(source, entry.relativeLocation || ''))));
    const missing = REQUIRED_EXTENSIONS.filter((_, index) => !found[index]);
    if (missing.length > 0) {
        stop(`needs these extensions installed in VS Code: ${missing.join(', ')}.`);
    }
    return { source, entries: found };
}

function requirements() {
    try {
        execFileSync('code', ['--version'], { stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
        stop("needs VS Code's `code` launcher on the PATH.");
    }
    let swiftVersion;
    try {
        swiftVersion = execFileSync('xcrun', ['swiftc', '--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
            .match(/Apple Swift version (\d+\.\d+)/)?.[1];
    } catch {
        // Reported below.
    }
    if (!swiftVersion || compareVersions(swiftVersion, '6.4') < 0) {
        stop(`needs a full Xcode with Swift 6.4 or later selected; found ${swiftVersion ? `Swift ${swiftVersion}` : 'no Swift toolchain'}.`);
    }
    return installedExtensions();
}

/** The zero-based line a text first occurs on. */
function lineOf(file, text) {
    const line = fs.readFileSync(file, 'utf8').split('\n').findIndex((entry) => entry.includes(text));
    if (line === -1) { throw new Error(`"${text}" is not in ${file}`); }
    return line;
}

function buildServerFolders() {
    return new Set(fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('vsxcode-bsp-')));
}

function isRunning(processId) {
    try {
        process.kill(processId, 0);
        return true;
    } catch (error) {
        return error.code === 'EPERM';
    }
}

/**
 * The client library's verbose message trace as entries: what was sent or received, the method, and the JSON
 * that follows the header line.
 */
function readTrace(text) {
    const entries = [];
    const header = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3} \[\w+\] (.*)$/;
    let current;
    for (const line of text.split('\n')) {
        const match = header.exec(line);
        if (match) {
            const message = /^(Sending request|Sending notification|Received request|Received notification|Received response|Sending response) '([^']+?)(?: - \(([^)]*)\))?'/.exec(match[1]);
            current = { kind: message?.[1], method: message?.[2], id: message?.[3], lines: [] };
            entries.push(current);
        } else if (current) {
            current.lines.push(line);
        }
    }
    for (const entry of entries) {
        entry.text = entry.lines.join('\n');
        const json = /^(?:Params|Result): ([\s\S]*)$/.exec(entry.text);
        if (json) {
            try { entry.body = JSON.parse(json[1]); } catch { /* not JSON */ }
        }
        delete entry.lines;
    }
    return entries;
}

/** The temp folder with the profile, the extensions, the workspace and a file outside it. */
function prepare(installed) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vsxcode-editor-')));
    const setup = {
        root,
        userData: path.join(root, 'ud'),
        logs: path.join(root, 'ud', 'logs'),
        extensions: path.join(root, 'ext'),
        workspace: path.join(root, WORKSPACE_NAME),
        // Where the workspace's contents are while the window is parked on an empty folder in their place.
        held: path.join(root, 'held'),
        outside: path.join(root, 'outside', 'Outside.swift'),
        shim: path.join(root, 'shim'),
        // The runner's orders to the helper and the helper's answers, numbered.
        control: path.join(root, 'check'),
        orders: 0,
        running: false,
        withoutSwift: false
    };
    fs.mkdirSync(path.join(setup.control, 'orders'), { recursive: true });
    fs.mkdirSync(path.join(setup.control, 'answers'), { recursive: true });

    // The profile: nothing that prompts, updates or restores. The trace setting takes effect only in a window
    // started with the client's log level at trace.
    fs.mkdirSync(path.join(setup.userData, 'User'), { recursive: true });
    fs.writeFileSync(path.join(setup.userData, 'User', 'settings.json'), JSON.stringify({
        'security.workspace.trust.enabled': false, 'extensions.autoUpdate': false, 'extensions.autoCheckUpdates': false,
        'window.restoreWindows': 'none', 'telemetry.telemetryLevel': 'off', 'update.mode': 'none',
        'workbench.startupEditor': 'none', 'git.enabled': false, [`${CLIENT_ID}.trace.server`]: 'verbose'
    }, null, 2));

    // The extensions folder: copies of the two VSXcode runs beside. The scenarios without the Swift extension come
    // last: the helper uninstalls it from the window before them.
    fs.mkdirSync(setup.extensions, { recursive: true });
    for (const entry of installed.entries) {
        fs.cpSync(path.join(installed.source, entry.relativeLocation), path.join(setup.extensions, entry.relativeLocation), { recursive: true });
    }
    fs.writeFileSync(path.join(setup.extensions, 'extensions.json'), JSON.stringify(installed.entries.map((entry) => ({
        ...entry, location: { ...entry.location, path: path.join(setup.extensions, entry.relativeLocation) }
    }))));

    // The workspace: the check's project, whose waiting script looks for the marker beside the workspace, the files
    // of the one-target fixture for its probe target, and the extra files.
    setup.marker = path.join(root, 'wait');
    const projectFile = path.join(setup.workspace, PROJECT);
    fs.mkdirSync(path.dirname(projectFile), { recursive: true });
    const project = fs.readFileSync(path.join(PROJECT_FIXTURE, 'VSXcodeCheck.xcproj.txt'), 'utf8');
    if (project.split('__WAIT_MARKER__').length !== 2 || project.split('__WAIT_AFTER_MARKER__').length !== 2 || project.split(PROBE_SETTING).length !== 2) {
        throw new Error('the project fixture does not hold its two marker placeholders and the probe target\'s setting once each');
    }
    // The second marker is never made here: the main target's own script phase, which another check waits in, ends at once.
    fs.writeFileSync(projectFile, project.replace('__WAIT_MARKER__', () => setup.marker).replace('__WAIT_AFTER_MARKER__', () => `${setup.marker}-after`));
    const sources = {
        ...JSON.parse(fs.readFileSync(path.join(FIXTURE, 'sources.json'), 'utf8')).files,
        ...JSON.parse(fs.readFileSync(path.join(PROJECT_FIXTURE, 'sources.json'), 'utf8')).files,
        ...EXTRA_FILES
    };
    setup.sources = sources;
    for (const [relative, text] of Object.entries(sources)) {
        fs.mkdirSync(path.dirname(path.join(setup.workspace, relative)), { recursive: true });
        fs.writeFileSync(path.join(setup.workspace, relative), text);
    }
    // No scheme builds the probe target, whose errors are deliberate: xcodebuild would make up one named like it.
    const workspaceSettings = path.join(setup.workspace, BUNDLE, 'project.xcworkspace', 'xcshareddata', 'WorkspaceSettings.xcsettings');
    fs.mkdirSync(path.dirname(workspaceSettings), { recursive: true });
    fs.writeFileSync(workspaceSettings, WORKSPACE_SETTINGS);
    fs.mkdirSync(path.dirname(setup.outside), { recursive: true });
    fs.writeFileSync(setup.outside, OUTSIDE_FILE);
    setup.filesBefore = filesUnder(setup.workspace);

    writeXcrunShim(setup.shim);

    // Where the compiled extension keeps the workspace's index and its generated Core Data classes; removed at the end,
    // so they have to be where expected.
    const destination = require(path.join(REPO, 'out', 'utils', 'destination.js'));
    setup.indexRoot = destination.indexPathForWorkspace(setup.workspace);
    // Where the editor's builds of the workspace go: a folder of VSXcode's own, beside the workspace's index.
    setup.editorDerivedData = destination.editorDerivedDataPath(setup.workspace);
    if (path.dirname(setup.editorDerivedData) !== setup.indexRoot) {
        throw new Error(`unexpected build folder ${setup.editorDerivedData}`);
    }
    // Where the user's own Build goes, which the check runs: under the temp workspace's own folder in DerivedData.
    setup.derivedDataBase = destination.derivedDataBasePath();
    setup.derivedDataWorkspace = destination.derivedDataWorkspacePath(setup.workspace);
    setup.derivedData = destination.derivedDataPathForScheme(setup.workspace, SCHEME);
    if (path.dirname(setup.derivedDataWorkspace) !== setup.derivedDataBase || path.dirname(setup.derivedData) !== setup.derivedDataWorkspace || path.basename(setup.derivedData) !== SCHEME) {
        throw new Error(`unexpected build folder ${setup.derivedData}`);
    }
    setup.codegenRoot = require(path.join(REPO, 'out', 'utils', 'coreDataCodegen.js')).derivedSourcesPathForWorkspace(setup.workspace);
    setup.runsRoot = require(path.join(REPO, 'out', 'utils', 'runRecords.js')).runsPathForWorkspace(setup.workspace);
    const { workspaceKey } = require(path.join(REPO, 'out', 'utils', 'coreDataCodegen.js'));
    const realWorkspace = fs.realpathSync(setup.workspace);
    const agentWorkspaceKey = workspaceKey(process.platform === 'darwin' ? realWorkspace.normalize('NFC') : realWorkspace);
    const developerFolder = path.join(os.homedir(), 'Library', 'Developer', 'VSCode');
    setup.formatConfigFile = path.join(developerFolder, 'Format', `${agentWorkspaceKey}.json`);
    setup.socketDiscoveryFile = path.join(developerFolder, 'Sockets', `${agentWorkspaceKey}.json`);
    if (path.dirname(setup.indexRoot) !== path.join(developerFolder, 'Index')
        || path.dirname(setup.codegenRoot) !== path.join(developerFolder, 'DerivedSources')
        || path.dirname(setup.runsRoot) !== path.join(developerFolder, 'Runs')) {
        throw new Error(`unexpected folders ${setup.indexRoot}, ${setup.codegenRoot}, ${setup.runsRoot}`);
    }
    return setup;
}

/** Hands the helper its next order and returns the file its answer comes in. */
function order(setup, body) {
    setup.orders += 1;
    const answer = path.join(setup.control, 'answers', `${setup.orders}.json`);
    const file = path.join(setup.control, 'orders', `${setup.orders}.json`);
    fs.writeFileSync(`${file}.part`, JSON.stringify({ ...body, answer }));
    fs.renameSync(`${file}.part`, file);
    return answer;
}

/** The helper's answer in that file, or nothing when none came in time. */
async function answered(file, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (!fs.existsSync(file) && Date.now() < deadline) { await sleep(50); }
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : undefined;
}

const windowProcesses = (setup) => spawnSync('pgrep', ['-f', setup.userData], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean);

/**
 * The size of every file in VS Code's log folder. The run has one such folder: an output channel gets a new file
 * with every extension host, while the client's message trace, the Swift extension's own log and VS Code's log of
 * its extension hosts go on in one file each. What a scenario logged is what the files gained.
 */
function logSizes(setup) {
    return Object.fromEntries((fs.existsSync(setup.logs) ? filesNamed(setup.logs, () => true) : []).map((file) => [file, fs.statSync(file).size]));
}

/** What the log files with such a name gained since `before`; a file it doesn't name is new. Sizes are in bytes. */
function logged(setup, before, test) {
    return (fs.existsSync(setup.logs) ? filesNamed(setup.logs, test) : []).map((file) => {
        const bytes = fs.readFileSync(file);
        return bytes.subarray(Math.min(before[file] || 0, bytes.length)).toString('utf8');
    }).join('\n');
}

/**
 * Whether the extension host with this process id has ended its startup. VS Code's log of its extension hosts says
 * "Eager extensions activated" once every `workspaceContains` search of a host is over (so the extension-host code
 * of VS Code 1.145 reads), and after that only an added workspace folder is searched again: what a folder comes to
 * hold later activates nothing.
 */
function startupEnded(setup, processId) {
    return fs.existsSync(setup.logs) && filesNamed(setup.logs, (name) => name === 'exthost.log').some((file) => {
        const text = fs.readFileSync(file, 'utf8');
        const at = text.lastIndexOf(`Extension host with pid ${processId} started`);
        return at !== -1 && text.indexOf('Eager extensions activated', at) !== -1;
    });
}

/**
 * Waits until the workspace's contents can go back under a window that has reloaded onto the empty folder in their
 * place: the helper of its extension host answers, and that host's startup is over. Put back sooner, the contents
 * could be met by the host's search for a project, and VSXcode would start in the parked window: over 21 parked
 * hosts of two runs the helper was activated 0.05 to 0.12 s after its host's start, and the startup ended 0.02 to
 * 0.07 s after that. Returns whether it came to that.
 */
async function parked(setup, timeoutMs) {
    const greeting = await answered(order(setup, { do: 'hello' }), timeoutMs);
    const settledBy = Date.now() + 20000;
    while (greeting !== undefined && !startupEnded(setup, greeting.host) && Date.now() < settledBy) { await sleep(50); }
    return greeting !== undefined && startupEnded(setup, greeting.host);
}

/** Every file and every empty folder under a folder, by relative path, an empty folder's with a slash at its end. */
function leavesUnder(folder, relative = '', found = []) {
    let entries = [];
    try { entries = fs.readdirSync(path.join(folder, relative), { withFileTypes: true }); } catch { return found; }
    if (entries.length === 0 && relative) { found.push(`${relative}/`); }
    for (const entry of entries) {
        const place = relative ? `${relative}/${entry.name}` : entry.name;
        if (entry.isDirectory()) { leavesUnder(folder, place, found); } else { found.push(place); }
    }
    return found.sort();
}

/**
 * The workspace's contents back under the window's path, when they are aside. Returns what the empty folder that
 * stood in for them had gained meanwhile: every file and every empty folder in it, by relative path.
 */
function unpark(setup) {
    if (!fs.existsSync(setup.held)) { return []; }
    const strays = fs.existsSync(setup.workspace) ? leavesUnder(setup.workspace) : [];
    fs.rmSync(setup.workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    fs.renameSync(setup.held, setup.workspace);
    return strays;
}

/** The language servers an extension host has started: its child processes that run a sourcekit-lsp. */
function languageServers(hostProcessId) {
    return spawnSync('ps', ['-axo', 'pid=,ppid=,comm='], { encoding: 'utf8' }).stdout.split('\n')
        .map((line) => line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/))
        .filter((found) => found && Number(found[2]) === hostProcessId && /(^|\/)sourcekit-lsp$/.test(found[3]))
        .map((found) => Number(found[1]));
}

/** Ends the run's VS Code where it can't be told to quit, and waits for its processes. */
async function killWindow(setup) {
    spawnSync('pkill', ['-f', setup.userData]);
    const closeBy = Date.now() + 30000;
    while (windowProcesses(setup).length > 0 && Date.now() < closeBy) { await sleep(500); }
    // One that is still there would take the next launch for itself.
    if (windowProcesses(setup).length > 0) {
        spawnSync('pkill', ['-9', '-f', setup.userData]);
        const goneBy = Date.now() + 5000;
        while (windowProcesses(setup).length > 0 && Date.now() < goneBy) { await sleep(250); }
    }
    setup.running = false;
    // What the helper uninstalled may be gone for a new launch too: it looks before it uninstalls.
    setup.withoutSwift = false;
}

/**
 * The run's VS Code, its window parked on an empty folder in the workspace's place, as it stands between two
 * scenarios. It is launched when none runs: for the first scenario, which is the one time the check takes the
 * focus, and after a scenario that could only be ended by ending VS Code. Returns whether one is there.
 */
async function ensureWindow(setup) {
    if (setup.running) { return true; }
    fs.renameSync(setup.workspace, setup.held);
    fs.mkdirSync(setup.workspace);
    // The helper of a new launch starts with the orders written from here on.
    fs.writeFileSync(path.join(setup.control, 'next'), String(setup.orders + 1));
    // The client's log level at trace for the whole run: the scenarios that read the message trace need it.
    const launched = spawnSync('code', [
        '--user-data-dir', setup.userData, '--extensions-dir', setup.extensions, '--log', `${EXTENSION_ID}:trace`,
        `--extensionDevelopmentPath=${REPO}`, `--extensionDevelopmentPath=${HELPER}`, '--new-window', setup.workspace
    ], {
        env: {
            ...process.env,
            ...shimEnvironment(setup.shim),
            VSXCODE_EDITOR_CHECK: setup.control,
            VSXCODE_BIN_DIR: path.join(setup.root, 'bin')
        },
        encoding: 'utf8'
    });
    setup.running = launched.status === 0 && await parked(setup, 120000);
    report(setup.running, 'VS Code starts with VSXcode and the helper, on an empty folder in the place of the workspace',
        launched.status === 0 ? '' : `exit ${launched.status}`);
    if (!setup.running) { await killWindow(setup); }
    unpark(setup);
    return setup.running;
}

/**
 * One scenario: the parked window, whose folder has its contents back, reloads onto them (a reload takes no focus),
 * the steps run, and the helper parks the window again. Once that extension host is gone and the parked one's
 * startup is over the contents are put back, so that what the runner does to the folder next happens with nothing of
 * VSXcode's or the Swift extension's running. `lookup` is what the stand-in for xcrun answers for sourcekit-lsp;
 * `withoutSwift` has the Swift extension uninstalled from the window first, for this scenario and those after it.
 */
/**
 * A window whose first steps end with an action after which VSXcode reloads the window itself (Remove and Reload):
 * the helper answers those steps before the reload ends its host, and the host the reload starts takes the next order,
 * the second steps, in the window VSXcode reloaded into. Then the window is parked as `openWindow` parks it.
 */
async function openWindowAcrossReload(setup, label, { first, second }) {
    console.log(`\n${label}`);
    setShimLookup(setup.shim, undefined);
    const results = {};
    let ended = false;
    let before = {};
    if (await ensureWindow(setup)) {
        before = logSizes(setup);
        const reloading = order(setup, { do: 'reload', watch: EXTENSION_ID });
        const firstAnswer = order(setup, { do: 'steps', steps: first, logs: setup.logs, logsBefore: before, channel: CHANNEL_FILE, scheme: EDITOR_SCHEME });
        const reloaded = await answered(reloading, 60000);
        const one = reloaded === undefined ? undefined : await answered(firstAnswer, 240000);
        // Written once the first half's host is gone: a host still alive takes the next order, and the reload then ends
        // it before it answers, while the host the reload starts waits for the order after that.
        const goneBy = Date.now() + 60000;
        while (one !== undefined && isRunning(one.host) && Date.now() < goneBy) { await sleep(100); }
        const secondAnswer = order(setup, { do: 'steps', steps: second, logs: setup.logs, logsBefore: logSizes(setup), channel: CHANNEL_FILE, scheme: EDITOR_SCHEME });
        const two = one === undefined ? undefined : await answered(secondAnswer, 360000);
        Object.assign(results, { one, two });
        if (two !== undefined) {
            const servers = languageServers(two.host);
            const parking = await answered(order(setup, { do: 'park', held: setup.held }), 60000);
            const swapped = parking !== undefined && !parking.error;
            const goneBy = Date.now() + 30000;
            while (swapped && isRunning(two.host) && Date.now() < goneBy) { await sleep(100); }
            const serversBy = Date.now() + 10000;
            while (swapped && servers.some(isRunning) && Date.now() < serversBy) { await sleep(100); }
            ended = swapped && !isRunning(two.host) && await parked(setup, 60000);
        }
        if (!ended) { await killWindow(setup); }
    }
    report(results.one !== undefined && results.two !== undefined, 'the helper finishes both halves of its steps, on either side of the reload VSXcode makes',
        results.one === undefined ? 'the first half got no answer' : results.two === undefined ? 'the second half got no answer' : '');
    report(ended, "the scenario's extension host ends when the window reloads onto an empty folder");
    unpark(setup);
    const of = (half, name) => ((results[half] && results[half].results) || []).find((entry) => entry.name === name) || {};
    const errors = ['one', 'two'].flatMap((half) => ((results[half] && results[half].results) || []).filter((entry) => entry.error));
    report(errors.length === 0, 'every step ran', errors.map((entry) => `${entry.do}: ${entry.error.split('\n')[0]}`).join(' | '));
    return { one: results.one, two: results.two, result: of, log: logged(setup, before, (name) => /VSXcode\.log$/.test(name)) };
}

async function openWindow(setup, label, { steps, lookup, withoutSwift = false }) {
    console.log(`\n${label}`);
    setShimLookup(setup.shim, lookup);
    let before = {};
    let outcome;
    let ended = false;
    let missing = 'VS Code did not start';
    if (await ensureWindow(setup)) {
        if (withoutSwift && !setup.withoutSwift) {
            const gone = await answered(order(setup, { do: 'uninstall', id: SWIFT_EXTENSION }), 60000);
            report(gone !== undefined && !gone.error, 'the Swift extension is uninstalled from the window: this scenario and the ones after it run without it',
                gone && gone.error ? gone.error.split('\n')[0] : '');
            setup.withoutSwift = true;
        }
        before = logSizes(setup);
        const reloading = order(setup, { do: 'reload', watch: EXTENSION_ID });
        const answer = order(setup, { do: 'steps', steps, logs: setup.logs, logsBefore: before, channel: CHANNEL_FILE, scheme: EDITOR_SCHEME });
        const reloaded = await answered(reloading, 60000);
        report(reloaded !== undefined && reloaded.active === false, 'the parked window, in which VSXcode was not activated, reloads onto the folder',
            reloaded === undefined ? 'no answer within a minute' : '');
        outcome = reloaded === undefined ? undefined : await answered(answer, 360000);
        missing = reloaded === undefined ? 'the window did not reload; VS Code was closed' : 'no results within 6 minutes; VS Code was closed';
        if (outcome !== undefined) {
            // The contents go back only once the host's language servers are gone too: a server of the Swift
            // extension goes on writing its build folder for a moment after the swap.
            const servers = languageServers(outcome.host);
            const parking = await answered(order(setup, { do: 'park', held: setup.held }), 60000);
            const swapped = parking !== undefined && !parking.error;
            const goneBy = Date.now() + 30000;
            while (swapped && isRunning(outcome.host) && Date.now() < goneBy) { await sleep(100); }
            const serversBy = Date.now() + 10000;
            while (swapped && servers.some(isRunning) && Date.now() < serversBy) { await sleep(100); }
            if (servers.some(isRunning)) {
                note(`a language server of the scenario is still there 10 s after its extension host's end: process ${servers.filter(isRunning).join(', ')}`);
            }
            ended = swapped && !isRunning(outcome.host) && await parked(setup, 60000);
        }
        // Nothing to reload any more: the next scenario launches anew.
        if (!ended) { await killWindow(setup); }
    }
    const finished = outcome !== undefined;
    report(finished, 'the helper finishes its steps', finished ? '' : missing);
    report(ended, "the scenario's extension host ends when the window reloads onto an empty folder", finished && !ended ? 'VS Code was closed' : '');
    // Where the Swift extension held the root or the local package as a package, its server's index build can land in
    // the empty folder while that extension's host ends; VSXcode writes no `.build`.
    const strays = unpark(setup);
    const buildFolderOf = (place) => {
        const parts = place.replace(/\/$/, '').split('/');
        return parts.includes('.build') ? parts.slice(0, parts.indexOf('.build') + 1).join('/') : undefined;
    };
    const buildFolders = [...new Set(strays.map(buildFolderOf).filter((folder) => folder !== undefined))];
    if (buildFolders.length > 0) {
        note(`SwiftPM's build folder came into the empty folder the window was parked on (${buildFolders.join(', ')}) and goes with it`);
    }
    const others = strays.filter((place) => buildFolderOf(place) === undefined);
    report(others.length === 0, 'and nothing else is written into that empty folder', others.slice(0, 5).join(', '));

    // An order the helper could not carry out is answered with the error alone.
    const results = !finished ? [] : outcome.results || [{ do: 'run', error: String(outcome.error || 'the helper gave no results') }];
    const errors = results.filter((entry) => entry.error);
    report(errors.length === 0, 'every step ran', errors.map((entry) => `${entry.do}: ${entry.error.split('\n')[0]}`).join(' | '));
    return {
        result: (name) => results.find((entry) => entry.name === name) || {},
        log: logged(setup, before, (name) => /VSXcode\.log$/.test(name)),
        swiftExtensionLog: logged(setup, before, (name) => name === 'swift-vscode-extension.log'),
        trace: readTrace(logged(setup, before, (name) => name === CHANNEL_FILE))
    };
}

/** The end of the run's one VS Code. */
async function closeWindow(setup) {
    if (!setup.running) { return; }
    console.log('\nthe end of the run');
    const quitting = await answered(order(setup, { do: 'quit', watch: EXTENSION_ID }), 30000);
    report(quitting !== undefined && quitting.active === false, 'VSXcode was not activated in the parked window');
    const closeBy = Date.now() + 30000;
    while (windowProcesses(setup).length > 0 && Date.now() < closeBy) { await sleep(500); }
    const closed = windowProcesses(setup).length === 0;
    report(closed, 'VS Code quits, and the window closes');
    if (!closed) { await killWindow(setup); }
    setup.running = false;
}

/**
 * Lays out the files that stand in for a package's checkout and files a target for the two of them in what VSXcode
 * keeps of Xcode's arguments for this workspace: the local package's own entry, under another module name and with
 * the checkout's files. Returns what is wrong when there is no such entry to start from.
 */
async function addCheckoutTarget(setup) {
    const { readRecord, recordFile, writeRecord } = require(path.join(REPO, 'out', 'buildServer', 'xcodeArguments.js'));
    const { workspaceKey } = require(path.join(REPO, 'out', 'utils', 'coreDataCodegen.js'));
    const file = recordFile(setup.editorDerivedData, workspaceKey(setup.workspace));
    const record = readRecord(file);
    const folder = record.folders['Debug-iphonesimulator'] || {};
    const local = Object.entries(folder).find(([key]) => key.startsWith('VSXcodeCheckPackage\tVSXcodeCheckPackage\t'));
    if (!local) {
        return `the window before kept no arguments for the local package's target in ${path.basename(file)}`;
    }
    const files = Object.keys(CHECKOUT_FILES).map((name) => path.join(setup.editorDerivedData, ...CHECKOUT, name));
    for (const [name, text] of Object.entries(CHECKOUT_FILES)) {
        fs.mkdirSync(path.join(setup.editorDerivedData, ...CHECKOUT), { recursive: true });
        fs.writeFileSync(path.join(setup.editorDerivedData, ...CHECKOUT, name), text);
    }
    // As a checkout has: its package's manifest.
    fs.writeFileSync(path.join(setup.editorDerivedData, ...CHECKOUT_ROOT, 'Package.swift'), CHECKOUT_MANIFEST);
    fs.mkdirSync(path.dirname(path.join(setup.editorDerivedData, ...ELSEWHERE)), { recursive: true });
    fs.writeFileSync(path.join(setup.editorDerivedData, ...ELSEWHERE), 'struct NotServedThing {\n    let value = 1\n}\n');
    const [key, entry] = local;
    folder[`CheckedOut\tCheckedOut\t${key.split('\t')[2]}`] = {
        arguments: entry.arguments.map((argument, index) => (entry.arguments[index - 1] === '-module-name' ? 'CheckedOut' : argument)),
        files
    };
    await writeRecord(file, record);
    return undefined;
}

/** After a scenario's end: the server VSXcode started is gone within 10 s, and so is the build server's folder. */
async function reportClosed(processId, foldersBefore) {
    const goneBy = Date.now() + 10000;
    while (Number.isInteger(processId) && isRunning(processId) && Date.now() < goneBy) { await sleep(250); }
    report(Number.isInteger(processId) && !isRunning(processId), "the end of the scenario's extension host ends the SourceKit-LSP VSXcode started",
        Number.isInteger(processId) ? `process ${processId}` : 'no process id');
    const left = [...buildServerFolders()].filter((name) => !foldersBefore.has(name));
    report(left.length === 0, "and removes the build server's folder", left.join(', '));
}

// The last one a scenario's log names: after a restart, the server that was running when the scenario ended.
const servedProcess = (log) => Number([...log.matchAll(/sourcekit-lsp \(process (\d+)\) serves/g)].pop()?.[1]);
/**
 * What VSXcode's own server answered to the hover requests its client sent for a file, from the client's message
 * trace: the window's hover count is every provider's, and the Swift extension answers too for a package it took.
 */
function hoversThrough(trace, file) {
    return trace
        .filter((entry) => entry.kind === 'Sending request' && entry.method === 'textDocument/hover' && decodeURIComponent(entry.body?.textDocument?.uri || '').endsWith(file))
        .map((request) => trace.find((entry) => entry.kind === 'Received response' && entry.method === 'textDocument/hover' && entry.id === request.id)?.body?.contents?.value)
        .filter((value) => typeof value === 'string');
}
/** The package folders the Swift extension took for its own in a window, from its log. */
const takenBySwiftExtension = (log) => [...log.matchAll(/Focus package uri: adding new package folder (.+)/g)].map((match) => match[1].trim());
/**
 * With the Swift extension installed, opening a file of a package makes that extension take the package's folder: it
 * starts a server of its own there, which builds an index into the folder's `.build` and answers for other Swift
 * files too. That is its doing, not VSXcode's: the check says so and removes the folder, so that the windows after
 * hold only what VSXcode leaves.
 */
function removeSwiftExtensionBuild(setup, window) {
    const taken = takenBySwiftExtension(window.swiftExtensionLog);
    const built = path.join(setup.workspace, 'VSXcodeCheckPackage', '.build');
    if (taken.length > 0 || fs.existsSync(built)) {
        note(`the Swift extension took ${taken.map((folder) => path.basename(folder)).join(', ') || 'no folder it logged'} for its own when a file of it was opened${fs.existsSync(built) ? "; its build folder in the local package's folder is removed" : ''}`);
    }
    fs.rmSync(built, { recursive: true, force: true });
}
const hasPackage = (setup) => fs.existsSync(path.join(setup.workspace, 'Package.swift'))
    && fs.readFileSync(path.join(setup.workspace, 'Package.swift'), 'utf8').includes('// Managed by VSXcode');

/** The xcodebuild processes for the editor's build folder of the workspace. */
function buildsRunning(setup) {
    const folder = setup.editorDerivedData.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return spawnSync('pgrep', ['-f', `xcodebuild.*${folder}`], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean).length;
}

async function checkInMemory(setup) {
    const probe = path.join(setup.workspace, 'One', 'Probe.swift');
    const simulatorLine = lineOf(probe, 'onlyOnSimulator');
    const flip = path.join(setup.workspace, 'One', 'Flip.swift');
    const storeLine = lineOf(path.join(setup.workspace, 'One', 'UsesStore.swift'), 'item.title');
    const written = (files) => files.filter((file) => !setup.filesBefore.includes(file) && !WRITTEN_BY_STEPS.includes(file)
        && !file.startsWith(BUNDLE) && !XCODES_OWN.some((own) => file.startsWith(own)));

    // ── A first open, with nothing built: the first build waits in the script phase ──
    fs.writeFileSync(setup.marker, '');
    let foldersBefore = buildServerFolders();
    const first = await openWindow(setup, 'a first open, in-memory mode', {
        steps: [
            { do: 'process', name: 'process' },
            // The editor's builds: the importing file, the first build held, VSXcode's own Build beside it.
            { do: 'open', file: USES },
            { do: 'waitForLog', name: 'firstBuild', pattern: `${STARTED}: nothing is built yet`, timeoutMs: 120000 },
            // The Core Data classes the start left for a refresh change the graph: waited for, so that the change is
            // over before the builds that are counted below.
            { do: 'waitForLog', name: 'models', pattern: '\\[models\\]: build graph refreshed', timeoutMs: 60000 },
            { do: 'wait', ms: 1000 },
            { do: 'diagnostics', name: 'held', file: USES, lines: [], timeoutMs: 2000 },
            {
                do: 'command', name: 'build', command: 'vsxcode.sidebar.build', meanwhile: [
                    { do: 'waitForLog', name: 'stoppedForBuild', pattern: `${STOPPED} after [\\d.]+ s: your build starts`, timeoutMs: 60000 },
                    // The user's Build waits in the same script phase, in a folder of its own. The request that waited
                    // for the editor's build goes on waiting: answered now, it would show that nothing is built.
                    { do: 'wait', ms: 4000 },
                    { do: 'diagnostics', name: 'heldAcross', file: USES, lines: [], timeoutMs: 1000 },
                    { do: 'logCount', name: 'duringBuild', patterns: { started: STARTED } },
                    { do: 'remove', file: setup.marker }
                ]
            },
            // The editor's own build starts again once the user's has ended, and runs to its end.
            { do: 'waitForLog', name: 'editorBuilt', pattern: `${ENDED}: exit 0`, timeoutMs: 180000 },
            { do: 'hover', name: 'resolved', file: USES, find: 'shout()', offset: 1, contains: 'func shout()', timeoutMs: 60000 },
            { do: 'diagnostics', name: 'clean', file: USES, lines: [], timeoutMs: 60000 },
            // What that build printed: Xcode's arguments for the targets it compiled, and the package's target.
            { do: 'waitForLog', name: 'recorded', pattern: `${RECORDED}, 6 target\\(s\\), 5 with Xcode's arguments, changed`, timeoutMs: 30000 },
            { do: 'wait', ms: 3000 },
            { do: 'logCount', name: 'afterBuild', patterns: { started: STARTED, built: `${ENDED}: exit 0` } },
            // A test file: its import of a module that nothing but the tests use resolves, the editor's build being
            // one for testing.
            { do: 'open', file: TESTS_FILE },
            { do: 'hover', name: 'testImport', file: TESTS_FILE, find: 'TestWords.name', offset: 2, contains: 'enum TestWords', timeoutMs: 60000 },
            { do: 'wait', ms: 2000 },
            { do: 'diagnostics', name: 'testClean', file: TESTS_FILE, lines: [], timeoutMs: 30000 },
            // The probe target's files.
            { do: 'open', file: 'One/Probe.swift' },
            { do: 'diagnostics', name: 'diagnostics', file: 'One/Probe.swift', lines: [simulatorLine], timeoutMs: 120000 },
            { do: 'hover', name: 'hover', file: 'One/Probe.swift', find: 'OtherThing', offset: 2 },
            { do: 'definition', name: 'definition', file: 'One/Probe.swift', find: 'UILabel', offset: 2 },
            { do: 'open', file: 'One/Legacy.m' },
            { do: 'hover', name: 'objc', file: 'One/Legacy.m', find: 'uppercaseString', offset: 3, atLeast: 1, timeoutMs: 30000 },
            { do: 'open', file: setup.outside },
            { do: 'wait', ms: 3000 },
            { do: 'hover', name: 'outside', file: setup.outside, find: 'OutsideTheWorkspace', offset: 2 },
            { do: 'open', file: 'One/Model.swift' },
            { do: 'expandMacro', name: 'macro', file: 'One/Model.swift', find: '@Observable', offset: 2, timeoutMs: 60000 },
            // Core Data: the classes momc generates reach the target with the refresh the start asks for.
            { do: 'open', file: 'One/UsesStore.swift' },
            { do: 'diagnostics', name: 'store', file: 'One/UsesStore.swift', lines: [storeLine], timeoutMs: 60000 },
            // The refresh: a build setting changed in the project file, then a file created in the synchronized folder.
            // The marker is back, so the build the change brings waits: the new diagnostics must not wait for it.
            { do: 'open', file: 'One/Flip.swift' },
            { do: 'diagnostics', name: 'plain', file: 'One/Flip.swift', lines: [lineOf(flip, 'plain branch')], timeoutMs: 60000 },
            { do: 'servers', name: 'serversBefore' },
            // No build may be under way when the marker comes back: the one the change brings is to be the one that waits.
            { do: 'buildsSettled', name: 'settledBeforeFlip' },
            { do: 'write', file: setup.marker, text: '' },
            { do: 'replace', file: PROJECT, find: PROBE_SETTING, with: `${PROBE_SETTING}\n        "SWIFT_ACTIVE_COMPILATION_CONDITIONS": "FLIPPED",` },
            { do: 'diagnostics', name: 'flipped', file: 'One/Flip.swift', lines: [lineOf(flip, 'flipped branch')], timeoutMs: 20000 },
            { do: 'logCount', name: 'whileFlipped', patterns: { started: STARTED, over: `${ENDED}|${STOPPED}` } },
            { do: 'remove', file: setup.marker },
            { do: 'write', file: 'One/Later.swift', text: 'struct LaterThing {\n    let other: OtherThing? = nil\n}\n' },
            { do: 'open', file: 'One/Later.swift' },
            { do: 'hover', name: 'later', file: 'One/Later.swift', find: 'OtherThing', offset: 2, atLeast: 1, timeoutMs: 30000 },
            { do: 'servers', name: 'serversAfter' },
            { do: 'open', file: 'One/Probe.swift' },
            // A crash: the client library starts the server again, and it has to find the build server again.
            { do: 'crashServer', name: 'crash' },
            { do: 'hover', name: 'hoverAgain', file: 'One/Probe.swift', find: 'OtherThing', offset: 2, atLeast: 1, timeoutMs: 30000 },
            // A background build of its own: a function added to the second target and used in the importing file.
            // Written once the builds have settled: a file written within a second after a build's end would count
            // as written while that build ran, and one that started before the two writes would compile between them.
            { do: 'buildsSettled', name: 'settledBeforeAdded' },
            { do: 'logCount', name: 'beforeAdded', patterns: { built: `${ENDED}: exit 0` } },
            { do: 'write', file: KIT, text: `${setup.sources[KIT]}\npublic func addedLater() -> Int {\n    1\n}\n` },
            { do: 'write', file: USES, text: `${setup.sources[USES]}\nfunc usesAddedLater() -> Int {\n    addedLater()\n}\n` },
            { do: 'open', file: USES },
            { do: 'hover', name: 'added', file: USES, find: 'addedLater()', offset: 2, atLeast: 1, timeoutMs: 90000 },
            { do: 'diagnostics', name: 'addedClean', file: USES, lines: [], timeoutMs: 60000 },
            // Xcode can deliver the second target's module before its build ends, so the hover can come first (measured
            // 0.7 s before the end line): until that build has ended.
            { do: 'waitForLog', name: 'addedBuilt', pattern: `${ENDED}: exit 0`, above: { name: 'beforeAdded', key: 'built' }, timeoutMs: 120000 },
            { do: 'logCount', name: 'afterAdded', patterns: { built: `${ENDED}: exit 0` } },
            { do: 'files', name: 'files' },
            { do: 'loaded', name: 'loaded', modules: IN_MEMORY_MODULES },
            // A file of the local package, after every look at what the window holds and at what answers in it: with
            // the Swift extension installed, opening it makes that extension take the package's folder for its own.
            { do: 'open', file: GREETER },
            { do: 'hover', name: 'packageHover', file: GREETER, find: 'PackageWords', offset: 2, atLeast: 1, timeoutMs: 60000 },
            { do: 'open', file: PACKAGE_MANIFEST },
            { do: 'hover', name: 'manifestHover', file: PACKAGE_MANIFEST, find: 'Package(', offset: 2, atLeast: 1, timeoutMs: 60000 },
            // The window closes while a background build waits: the marker is back, a file of the second target is
            // saved, and the importing file comes to the front.
            { do: 'buildsSettled', name: 'settledBeforeClose' },
            { do: 'logCount', name: 'beforeClose', patterns: { started: STARTED } },
            { do: 'write', file: setup.marker, text: '' },
            { do: 'append', file: KIT, text: '\n// saved before the window closes\n' },
            { do: 'open', file: 'One/Probe.swift' },
            { do: 'open', file: USES },
            { do: 'waitForLog', name: 'waitingAtClose', pattern: STARTED, above: { name: 'beforeClose', key: 'started' }, timeoutMs: 60000 }
        ]
    });
    const buildsAfterClose = buildsRunning(setup);
    fs.rmSync(setup.marker, { force: true });
    const { result, log, trace } = first;
    const sent = trace.filter((entry) => entry.kind === 'Sending request' || entry.kind === 'Sending notification');
    const initialize = sent.find((entry) => entry.method === 'initialize')?.body;

    report(IN_MEMORY_BY_RULE.test(log), "the window is in in-memory mode by the rule: no Package.swift of VSXcode's, a fit toolchain",
        (MODE_LINE.exec(log) || [])[0]);
    report((result('loaded').loaded || []).length === IN_MEMORY_MODULES.length, "and the host loads the mode's own modules",
        `${(result('loaded').loaded || []).length} of ${IN_MEMORY_MODULES.length}`);
    const noScheme = (log.match(/\[schemes\] no scheme builds VSXcodeCheckProbe/g) || []).length;
    const forFront = (log.match(/background build started: [^\n]*which builds the file in front/g) || []).length;
    report(noScheme === 1 && forFront === 0,
        "the probe target's files in front, which no scheme builds: VSXcode's log says so once, and every build of the editor's in the window is the selected scheme's",
        `${noScheme} line(s) about the probe target, ${forFront} build(s) of another scheme`);

    const messages = (name) => (result(name).found || []).map((entry) => `line ${entry.line + 1} ${entry.message}`).join(' | ') || 'no diagnostics';
    report(result('firstBuild').found === true && result('held').matched === true,
        "with nothing built the editor's first build starts, and the importing file has no diagnostics while it runs", messages('held'));
    const buildTasks = result('build').tasks || [];
    report(result('stoppedForBuild').found === true, "VSXcode's Build command stops the editor's build before its own starts");
    const duringBuild = result('duringBuild').counts || {};
    report(result('heldAcross').matched === true && duringBuild.started === 1,
        "while the user's Build runs the importing file still has no diagnostics, and no build of the editor's runs beside it: the request waits for a build that runs to its end",
        `${messages('heldAcross')}; ${duringBuild.started} of the editor's build(s) started so far`);
    const usersProducts = path.join(setup.derivedData, 'Build', 'Products', 'Debug-iphonesimulator');
    const editorsProducts = path.join(setup.editorDerivedData, 'Build', 'Products', 'Debug-iphonesimulator');
    report(buildTasks.length === 1 && buildTasks[0].name === 'Build' && buildTasks[0].exitCode === 0
        && fs.existsSync(path.join(usersProducts, 'VSXcodeCheckMain.framework'))
        && fs.existsSync(path.join(setup.derivedDataWorkspace, 'workspace.json')),
        "the Build task ends with exit code 0, in the workspace's own build folder with its marker",
        buildTasks.map((task) => `${task.name}: exit ${task.exitCode}`).join(', ') || 'no task ended');
    let latestRuns;
    let latestBuildRecord;
    try { latestRuns = JSON.parse(fs.readFileSync(path.join(setup.runsRoot, 'latest.json'), 'utf8')); } catch { latestRuns = undefined; }
    try { latestBuildRecord = latestRuns?.latest?.recordPath ? JSON.parse(fs.readFileSync(latestRuns.latest.recordPath, 'utf8')) : undefined; } catch { latestBuildRecord = undefined; }
    report(
        latestRuns !== undefined && latestRuns.schemaVersion === 1
            && latestRuns.latest?.kind === 'build' && latestRuns.latest?.status === 'passed' && latestRuns.latest?.exitCode === 0
            && latestBuildRecord !== undefined && latestBuildRecord.kind === 'build' && latestBuildRecord.build?.errorCount === 0
            && typeof latestRuns.latest.logPath === 'string' && fs.existsSync(latestRuns.latest.logPath)
            && fs.existsSync(path.join(setup.runsRoot, 'workspace.json')),
        'the Build task writes a valid workspace Run Record, log, marker, and latest.json under Runs/<workspaceKey>/',
        latestRuns?.latest ? `${latestRuns.latest.kind}:${latestRuns.latest.status} exit=${latestRuns.latest.exitCode}` : 'latest.json missing'
    );
    const afterBuild = result('afterBuild').counts || {};
    report(result('editorBuilt').found === true && afterBuild.started === 2 && afterBuild.built === 1 && fs.existsSync(path.join(editorsProducts, 'VSXcodeCheckMain.framework')),
        "after it the editor's build starts again and runs to its end, in the workspace's own folder beside its index, and no other follows",
        `${afterBuild.started} started, ${afterBuild.built} ended with exit 0; ${path.relative(path.dirname(setup.indexRoot), editorsProducts)}`);
    report(result('resolved').contained === true && result('clean').matched === true,
        'the importing file is then clean with no edit, and a function of the second target is known in it',
        `${messages('clean')}; hover: ${(result('resolved').text || 'none').slice(0, 60)}`);
    const { recordFile } = require(path.join(REPO, 'out', 'buildServer', 'xcodeArguments.js'));
    const { workspaceKey } = require(path.join(REPO, 'out', 'utils', 'coreDataCodegen.js'));
    report(result('recorded').found === true && fs.existsSync(recordFile(setup.editorDerivedData, workspaceKey(setup.workspace)))
        && !fs.existsSync(recordFile(setup.derivedData, workspaceKey(setup.workspace))),
        "the lines the editor's build printed give the targets it compiled Xcode's own arguments and add the package's target; nothing is kept of the user's Build",
        "6 targets, 5 of them with Xcode's arguments");
    report(result('testImport').contained === true && result('testClean').matched === true,
        "a test file's import of a module that only the tests use resolves: the editor's build is one for testing",
        `${messages('testClean')}; hover: ${(result('testImport').text || 'none').slice(0, 60)}`);

    const diagnostics = result('diagnostics');
    report(diagnostics.matched === true && (diagnostics.found || []).every((entry) => entry.source === 'SourceKit'),
        "the probe file shows the simulator branch's error and no other",
        `${(diagnostics.found || []).map((entry) => `line ${entry.line + 1} [${entry.source}] ${entry.message}`).join(' | ') || 'no diagnostics'}`);
    report(result('hover').count === 1 && /struct OtherThing/.test(result('hover').text || ''),
        'hover on a type from the other file gives exactly one result', `${result('hover').count} result(s): ${result('hover').text || ''}`.slice(0, 120));
    const definition = result('definition');
    report(definition.scheme === EDITOR_SCHEME && definition.characters > 0 && definition.language === 'swift',
        "go-to-definition on an SDK type opens a generated interface under VSXcode's scheme",
        `${definition.scheme}://${definition.authority}, ${definition.characters} characters`);
    report(sent.some((entry) => entry.method === 'textDocument/didOpen' && (entry.body?.textDocument?.uri || '').startsWith(`${SERVER_SCHEME}://generated-swift-interface/`)),
        "which the server gets under its own scheme");
    report(result('objc').count >= 1, 'an Objective-C file gets hover', (result('objc').text || '').slice(0, 80));

    const aboutOutside = sent.filter((entry) => entry.text.includes('/outside/Outside.swift'));
    report(result('outside').count === 0, 'a Swift file outside the folder gets no hover', `${result('outside').count} result(s)`);
    report(sent.length > 0 && aboutOutside.length === 0, 'and nothing about it is sent to the server',
        sent.length === 0 ? 'no message trace' : [...new Set(aboutOutside.map((entry) => entry.method))].join(', '));
    const folders = initialize?.workspaceFolders || [];
    report(folders.length === 1 && decodeURIComponent(new URL(folders[0].uri).pathname) === setup.workspace,
        "the server's workspace is the folder alone", folders.map((folder) => folder.name).join(', '));
    const declared = initialize?.capabilities?.textDocument || {};
    report(initialize !== undefined && ['formatting', 'rangeFormatting', 'onTypeFormatting'].every((name) => declared[name] === undefined)
        && /formatting left to VSXcode: textDocument\/formatting, textDocument\/rangeFormatting, textDocument\/onTypeFormatting/.test(log),
        "VSXcode's client declares and registers none of the server's formatting");
    report(sent.some((entry) => entry.method === 'window/didChangeActiveDocument' && (entry.body?.textDocument?.uri || '').endsWith('/One/Probe.swift')),
        'the active document is reported to the server');

    const macro = result('macro');
    const peek = trace.find((entry) => entry.kind === 'Received request' && entry.method === 'workspace/peekDocuments');
    report((macro.named || []).length > 0 && (macro.named || []).every((uri) => uri.startsWith(`${SERVER_SCHEME}://swift-macro-expansion/`))
        && trace.some((entry) => entry.kind === 'Sending response' && entry.method === 'workspace/peekDocuments' && entry.body?.success === true),
        'Expand Macro makes the server name its expansions, and VSXcode answers', `${(macro.named || []).length} document(s)${peek ? '' : '; no request in the trace'}`);
    report(macro.opened?.authority === 'swift-macro-expansion' && macro.opened?.characters > 0,
        "the first one opens under VSXcode's scheme with its text", macro.opened ? `${macro.opened.characters} characters: ${macro.opened.starts}` : 'not opened');
    if (macro.focused) {
        report((macro.shown || []).length > 0, 'and the peek view shows it', (macro.shown || []).map((entry) => `${entry.characters} characters`).join(', '));
    } else {
        note('the window was not in front, so VS Code drew no peek view: what the view shows was not looked at');
    }

    const store = result('store');
    report(store.matched === true && /String\?/.test(((store.found || [])[0] || {}).message || ''),
        "a file using a Core Data entity's generated property is type-checked against the generated class",
        (store.found || []).map((entry) => `line ${entry.line + 1} ${entry.message}`).join(' | ') || 'no diagnostics');
    report(result('plain').matched === true && result('flipped').matched === true,
        'a compilation condition added in the project file moves the error to the other branch',
        `${(result('plain').found || []).map((entry) => `line ${entry.line + 1}`).join(', ')} then ${(result('flipped').found || []).map((entry) => `line ${entry.line + 1}`).join(', ')}`);
    const whileFlipped = result('whileFlipped').counts || {};
    report(result('settledBeforeFlip').settled === true && result('flipped').matched === true && whileFlipped.started - whileFlipped.over === 1,
        'and does so while the build that change brought is still waiting: a changed model is not held for a build',
        `${whileFlipped.started} background build(s) started, ${whileFlipped.over} over; the error moved ${seconds((result('flipped').at || 0) - (result('serversBefore').at || 0))} after the change`);
    report(result('later').count === 1, 'a Swift file created in the synchronized folder gets hover on a type from another file',
        `${result('later').count} result(s)`);
    const before = result('serversBefore').servers || [];
    report(before.length === 1 && JSON.stringify(before) === JSON.stringify(result('serversAfter').servers), 'all with the same SourceKit-LSP process',
        `${before.join(', ')} then ${(result('serversAfter').servers || []).join(', ')}`);

    const firstProcess = servedProcess(log);
    const crash = result('crash');
    const [killed] = crash.before || [];
    const [revived] = crash.after || [];
    report((crash.before || []).length === 1 && killed === firstProcess, 'the process VSXcode logged is the server running on its build server',
        `logged ${firstProcess}, running ${(crash.before || []).join(', ') || 'none'}`);
    report((crash.after || []).length === 1 && revived !== killed, 'a killed server is started again', `${killed}, then ${(crash.after || []).join(', ') || 'none'}`);
    report(result('hoverAgain').count === 1, 'and hover gives exactly one result again', `${result('hoverAgain').count} result(s)`);
    report(new RegExp(`sourcekit-lsp is running again \\(process ${revived}\\)`).test(log), "VSXcode's log names the new process");

    const builtBefore = (result('beforeAdded').counts || {}).built;
    const builtAfter = (result('afterAdded').counts || {}).built;
    report(result('added').count >= 1 && /addedLater/.test(result('added').text || '') && builtAfter > builtBefore && (result('build').tasks || []).length === 1,
        'a function added to the second target resolves in the importing file through a build of the editor\'s, which ends with exit 0, with no build of the user\'s',
        `${builtAfter - builtBefore} background build(s) ended with exit 0; hover: ${(result('added').text || '').slice(0, 60)}`);
    report(result('addedClean').matched === true, 'and the importing file is clean', messages('addedClean'));

    const files = result('files').files || [];
    const others = written(files).filter((file) => file !== SETTINGS_FILE);
    report(files.length > 0 && others.length === 0 && holdsEntryAlone(setup),
        `the workspace folder gets no Package.swift and no .build, and its settings file holds the entry that keeps the Swift extension off the local package (${EXCLUSION_ENTRY}) and nothing else`,
        `${others.join(', ')}; ${JSON.stringify(workspaceSettings(setup))}`);
    report(/\[swift-extension\] the language support started: the Swift extension is kept off the workspace's packages, added \*\*\/VSXcodeCheckPackage\/\*\*/.test(log),
        "VSXcode's log says it wrote the entry once its client ran");
    const packageHovers = hoversThrough(trace, GREETER);
    report(result('packageHover').count >= 1 && packageHovers.some((text) => /enum PackageWords/.test(text)),
        "a file of the local package gets hover on a type from the package's other file, answered by VSXcode's own server",
        `${result('packageHover').count} result(s) in the window; VSXcode's: ${(packageHovers[0] || 'none').replace(/\s+/g, ' ').slice(0, 60)}`);
    // One hover from one provider; its text may say "Multiple results" for the class and its initializer.
    const manifestHovers = hoversThrough(trace, PACKAGE_MANIFEST);
    report(result('manifestHover').count === 1 && manifestHovers.some((text) => /class Package/.test(text)),
        "the local package's manifest gets one hover result on Package(, answered by VSXcode's own server",
        `${result('manifestHover').count} result(s) in the window; VSXcode's: ${(manifestHovers[0] || 'none').replace(/\s+/g, ' ').slice(0, 60)}`);

    report(result('waitingAtClose').found === true && buildsAfterClose === 0,
        "closing the window while a build of the editor's waits leaves no xcodebuild for its build folder",
        result('waitingAtClose').found === true ? `${buildsAfterClose} process(es)` : 'no build was waiting');
    await reportClosed(revived ?? firstProcess, foldersBefore);
    report(fs.existsSync(path.join(setup.indexRoot, 'workspace.json')) && fs.readdirSync(setup.indexRoot).length > 1,
        "the index and the editor's build folder are kept outside the workspace, under ~/Library/Developer/VSCode/Index", path.basename(setup.indexRoot));
    removeSwiftExtensionBuild(setup, first);

    // ── A reopen: the selection is stored, so the server starts beside the workspace setup; build output exists ──
    // A remote package's sources lie in the editor's build folder, where no build of this project puts any: the check
    // lays out two files there and files a target for them with the module's own writer, as a build's lines would.
    const checkoutOne = path.join(setup.editorDerivedData, ...CHECKOUT, 'One.swift');
    const elsewhere = path.join(setup.editorDerivedData, ...ELSEWHERE);
    const kept = await addCheckoutTarget(setup);
    foldersBefore = buildServerFolders();
    const reopened = await openWindow(setup, 'the same folder opened again', {
        steps: [
            { do: 'open', file: 'One/Probe.swift' },
            { do: 'diagnostics', name: 'diagnostics', file: 'One/Probe.swift', lines: [simulatorLine], timeoutMs: 120000 },
            { do: 'hover', name: 'hover', file: 'One/Probe.swift', find: 'OtherThing', offset: 2 },
            { do: 'open', file: 'One/UsesStore.swift' },
            { do: 'diagnostics', name: 'store', file: 'One/UsesStore.swift', lines: [storeLine], timeoutMs: 60000 },
            { do: 'waitForLog', name: 'built', pattern: ENDED, timeoutMs: 120000 },
            { do: 'waitForLog', name: 'looked', pattern: LOOKED, timeoutMs: 30000 },
            { do: 'open', file: USES },
            { do: 'diagnostics', name: 'uses', file: USES, lines: [], timeoutMs: 60000 },
            { do: 'wait', ms: 2000 },
            { do: 'files', name: 'files' },
            // The file that is no checkout's first, while nothing else in the window answers for a Swift file: the
            // Swift extension takes a package's folder for its own once a file of it is opened.
            { do: 'open', file: elsewhere },
            { do: 'wait', ms: 3000 },
            { do: 'hover', name: 'elsewhere', file: elsewhere, find: 'NotServedThing', offset: 2 },
            // The targets that only Xcode's lines give: the one filed for the checkout, and the local package's.
            { do: 'open', file: checkoutOne },
            { do: 'hover', name: 'checkout', file: checkoutOne, find: 'CheckedOutOther', offset: 2, atLeast: 1, timeoutMs: 60000 },
            { do: 'open', file: GREETER },
            { do: 'hover', name: 'packageHover', file: GREETER, find: 'PackageWords', offset: 2, atLeast: 1, timeoutMs: 60000 },
            { do: 'wait', ms: 2000 },
            // The Testing view's refresh button: SourceKit-LSP lists the fixture's one test class.
            { do: 'command', name: 'refreshTests', command: 'testing.refreshTests' },
            { do: 'waitForLog', name: 'testsListed', pattern: TESTS_LISTED, timeoutMs: 60000 }
        ]
    });
    const again = reopened.result('diagnostics');
    report(again.matched === true, "the probe file shows the simulator branch's error again",
        `${seconds(again.at || 0)} after the extensions started`);
    report(reopened.result('hover').count === 1, 'and hover gives exactly one result', `${reopened.result('hover').count} result(s)`);
    report(reopened.result('store').matched === true, 'the Core Data classes are there again');
    report(new RegExp(`${STARTED}: the build output is older than the workspace`).test(reopened.log) && !new RegExp(`${STARTED}: nothing is built yet`).test(reopened.log),
        'with the stamp a build of the window before left, no request waits for a build: one is owed and runs beside the editor');
    report(reopened.result('built').found === true && reopened.result('looked').found === true && reopened.log.indexOf(LOOKED) > reopened.log.indexOf(ENDED),
        'and open files are asked to look again when it has ended');
    report(reopened.result('uses').matched === true, 'the importing file is clean');
    report(kept === undefined && /serves .* from VSXcode's build server: 7 target\(s\), 6 with Xcode's arguments for simulator/.test(reopened.log),
        "the arguments kept by the window before are served from the start: Xcode's for the four targets it compiled, the package's target and the checkout's",
        kept || (/serves [^\n]* from VSXcode's build server: ([^;\n]*)/.exec(reopened.log) || [])[1]);
    const reopenedSent = reopened.trace.filter((entry) => entry.kind === 'Sending request' || entry.kind === 'Sending notification');
    const aboutElsewhere = reopenedSent.filter((entry) => entry.text.includes(ELSEWHERE.join('/')));
    report(reopened.result('elsewhere').count === 0 && reopenedSent.length > 0 && aboutElsewhere.length === 0,
        "a Swift file in the editor's build folder that is no checkout's gets no hover, and nothing about it is sent to the server",
        reopenedSent.length === 0 ? 'no message trace' : `${reopened.result('elsewhere').count} result(s); ${[...new Set(aboutElsewhere.map((entry) => entry.method))].join(', ')}`);
    const checkoutHovers = hoversThrough(reopened.trace, path.join(...CHECKOUT, 'One.swift'));
    report(reopened.result('checkout').count >= 1 && checkoutHovers.some((text) => /struct CheckedOutOther/.test(text)),
        "a file of a package's checkout there gets hover on a type from the target's other file, answered by VSXcode's own server",
        `${reopened.result('checkout').count} result(s) in the window; VSXcode's: ${(checkoutHovers[0] || 'none').replace(/\s+/g, ' ').slice(0, 60)}`);
    const packageHoversAgain = hoversThrough(reopened.trace, GREETER);
    report(reopened.result('packageHover').count >= 1 && packageHoversAgain.some((text) => /enum PackageWords/.test(text)),
        "and so does a file of the local package", `${reopened.result('packageHover').count} result(s) in the window; VSXcode's: ${(packageHoversAgain[0] || 'none').replace(/\s+/g, ' ').slice(0, 60)}`);
    report((reopened.result('files').files || []).every((file) => file === SETTINGS_FILE || !GENERATED.some((name) => file === name || file.startsWith(`${name}/`))) && holdsEntryAlone(setup),
        'still nothing generated in the workspace folder, and the settings file holds that entry alone');
    report(reopened.result('testsListed').found === true,
        "the Testing view's refresh lists the fixture's tests from SourceKit-LSP", (reopened.log.match(/\[tests\][^\n]*/g) || ['no [tests] line']).join(' | '));
    await reportClosed(servedProcess(reopened.log), foldersBefore);
    removeSwiftExtensionBuild(setup, reopened);

    // ── Beside the Swift extension: VSXcode's entry keeps it off the local package, so one server answers ──
    // Twice, with that extension's subfolder search off (its default) and on, set in the profile as its user would:
    // with the search on it takes every nested package as the window opens, unless excluded.
    const SEARCH = 'swift.searchSubfoldersForPackages';
    const profileSettings = path.join(setup.userData, 'User', 'settings.json');
    const profileAsLaunched = fs.readFileSync(profileSettings, 'utf8');
    for (const search of [false, true]) {
        const label = `its subfolder search ${search ? 'on' : 'off'}`;
        fs.writeFileSync(profileSettings, JSON.stringify({ ...JSON.parse(profileAsLaunched), [SEARCH]: search }, null, 2));
        foldersBefore = buildServerFolders();
        const beside = await openWindow(setup, `beside the Swift extension, which VSXcode keeps off the local package (${label})`, {
            steps: [
                { do: 'hover', name: 'served', file: USES, find: 'UsesKit', offset: 2, atLeast: 1, timeoutMs: 120000 },
                { do: 'waitForFile', name: 'settings', file: SETTINGS_FILE, timeoutMs: 15000 },
                { do: 'swiftFolders', name: 'atStart' },
                { do: 'open', file: GREETER },
                // Long enough for the Swift extension to take the package and a second server to answer, were either to happen.
                { do: 'wait', ms: 6000 },
                { do: 'swiftFolders', name: 'after' },
                { do: 'hover', name: 'project', file: USES, find: 'UsesKit', offset: 2 },
                { do: 'hover', name: 'package', file: GREETER, find: 'PackageWords', offset: 2, atLeast: 1, timeoutMs: 60000 },
                { do: 'languageServers', name: 'servers' }
            ]
        });
        report(Array.isArray(beside.result('atStart').held) && beside.result('atStart').held.length === 0 && beside.result('served').count === 1,
            `${label}: the window opens with no folder held by the Swift extension, and a project file's own symbol has one hover result`,
            `${JSON.stringify(beside.result('atStart').held)}; ${beside.result('served').count} result(s)`);
        // Written in the first window, the entry is there from this window's start, so no write is logged here.
        report(beside.result('settings').found === true && holdsEntryAlone(setup) && !/could not keep the Swift extension off|could not write/.test(beside.log),
            `${label}: the workspace settings hold ${EXCLUSION_ENTRY} for the local package and nothing else, with no failed write`, JSON.stringify(workspaceSettings(setup)));
        const besideEvents = beside.result('after').events || [];
        report(Array.isArray(beside.result('after').held) && beside.result('after').held.length === 0 && besideEvents.length === 0
            && beside.result('project').count === 1 && beside.result('package').count === 1 && (beside.result('servers').servers || []).length === 1,
            `${label}: a file of the local package opened, the Swift extension takes no folder and fires no folder event, one language server runs, and both files have one hover result`,
            `${JSON.stringify(beside.result('after').held)}; ${besideEvents.map((event) => `${event.operation} ${event.folder}`).join(', ') || 'no folder event'}; ${beside.result('project').count} and ${beside.result('package').count} result(s); ${(beside.result('servers').servers || []).length} server(s)`);
        report(!/Swift extension's language server is running|Turn Its Server Off/.test(beside.log), `${label}: and no notice is shown`);
        await reportClosed(servedProcess(beside.log), foldersBefore);
        removeSwiftExtensionBuild(setup, beside);
    }
    fs.writeFileSync(profileSettings, profileAsLaunched);

    // ── A Package.swift of the user's own at the root: the Swift extension takes the root and answers too ──
    // What VSXcode's command writes, swift.sourcekit-lsp.disable in the workspace's settings, stops that extension's
    // server at once, and removing it brings the server back; the command's question is the harness's to check.
    fs.writeFileSync(path.join(setup.workspace, 'Package.swift'), '// swift-tools-version: 5.9\nimport PackageDescription\n\nlet package = Package(name: "Own")\n');
    foldersBefore = buildServerFolders();
    const rootPackage = await openWindow(setup, "a Package.swift of the user's own at the root, the Swift extension's server turned off and on", {
        steps: [
            { do: 'hover', name: 'twice', file: USES, find: 'String', offset: 2, exactly: 2, timeoutMs: 120000 },
            { do: 'swiftFolders', name: 'held' },
            { do: 'setting', name: 'off', section: 'swift.sourcekit-lsp', key: 'disable', value: true },
            { do: 'hover', name: 'once', file: USES, find: 'String', offset: 2, exactly: 1, timeoutMs: 60000 },
            { do: 'setting', name: 'on', section: 'swift.sourcekit-lsp', key: 'disable', value: null },
            { do: 'hover', name: 'twiceAgain', file: USES, find: 'String', offset: 2, exactly: 2, timeoutMs: 120000 }
        ]
    });
    report(rootPackage.result('twice').count === 2 && (rootPackage.result('held').held || []).length === 1,
        "with a Package.swift of the user's own at the root, the Swift extension holds the root and a standard-library type in a project file has two hover results",
        `${JSON.stringify(rootPackage.result('held').held)}; ${rootPackage.result('twice').count} result(s)`);
    report(rootPackage.result('off').written === true && rootPackage.result('once').count === 1,
        "swift.sourcekit-lsp.disable written in the workspace's settings stops that extension's server at once: one result, VSXcode's",
        `${rootPackage.result('once').count} result(s)`);
    report(rootPackage.result('on').written === true && rootPackage.result('twiceAgain').count === 2 && holdsEntryAlone(setup),
        "removed, that server answers again, and the workspace's settings hold the local package's entry alone, as before",
        `${rootPackage.result('twiceAgain').count} result(s); ${JSON.stringify(workspaceSettings(setup))}`);
    await reportClosed(servedProcess(rootPackage.log), foldersBefore);
    removeSwiftExtensionBuild(setup, rootPackage);
    // What the Swift extension made for the root package goes with the manifest.
    for (const name of ['Package.swift', 'Package.resolved', '.build']) { fs.rmSync(path.join(setup.workspace, name), { recursive: true, force: true }); }

    // ── Package mode with the entry an in-memory window wrote: it goes, after the destination's arguments ──
    // The folder as an existing workspace has it, an outdated manifest of VSXcode's, by which the window is in package
    // mode, and the entry the in-memory windows left in the settings; what says that VSXcode wrote it is in the profile.
    for (const name of GENERATED.filter((name) => name !== '.vscode')) { fs.rmSync(path.join(setup.workspace, name), { recursive: true, force: true }); }
    fs.writeFileSync(path.join(setup.workspace, 'Package.swift'), OUTDATED_MANIFEST);
    const entryLeft = holdsEntryAlone(setup);
    const serverBack = await openWindow(setup, "package mode after the in-memory windows kept the Swift extension off the local package", {
        steps: [
            { do: 'process', name: 'process' },
            { do: 'waitForLog', name: 'removed', pattern: `${FILE_BASED}: removed the excludePathsFromActivation entries VSXcode wrote`, timeoutMs: 120000 },
            // The arguments changed, so the Swift extension's server is restarted after the removal: until the one that
            // runs carries them, by which time the settings have reached the extension host.
            { do: 'waitForLog', name: 'restart', pattern: 'destination arguments changed; restarting the language server', timeoutMs: 30000 },
            { do: 'languageServers', name: 'servers', atLeast: 1, withWorkspaceArguments: true, timeoutMs: 60000 },
            { do: 'wait', ms: 2000 },
            { do: 'open', file: GREETER },
            { do: 'hover', name: 'package', file: GREETER, find: 'PackageWords', offset: 2, atLeast: 1, timeoutMs: 180000 },
            { do: 'swiftFolders', name: 'held' },
            { do: 'wait', ms: 2000 }
        ]
    });
    report(serverBack.result('process').swiftExtension === true && PACKAGE_BY_MANIFEST.test(serverBack.log) && entryLeft,
        "the window has the Swift extension, is in package mode by VSXcode's manifest, and the settings held the entry when it opened");
    let backSettings = {};
    try { backSettings = JSON.parse(fs.readFileSync(path.join(setup.workspace, '.vscode', 'settings.json'), 'utf8')); } catch { /* reported below */ }
    report(serverBack.result('removed').found === true && !(EXCLUDE in backSettings) && !/restart failed|could not write/.test(serverBack.log),
        'VSXcode removes the entry it wrote, with no failed write or restart', Object.keys(backSettings).join(', ') || 'no settings');
    // The destination is the simulator activation picked, so VSXcode's block is there; with none of its own the check holds too.
    const block = Array.isArray(backSettings['swift.buildArguments']) ? backSettings['swift.buildArguments'] : [];
    const servers = serverBack.result('servers').servers || [];
    report(servers.length >= 1 && servers.every((given) => (block.length > 0 ? given.includes(block.join(' ')) : !given.includes('-Xswiftc'))),
        "the Swift extension's server runs with the workspace's swift.buildArguments as they are now",
        `${servers.length} server(s); ${block.length} argument(s) in the settings; the first got ${(servers[0] || '').split(' ').length} word(s)`);
    report(serverBack.result('package').count >= 1, "and the local package's file has a hover result from it, which the entry would have taken away (measured)",
        `${serverBack.result('package').count} result(s); folders held: ${JSON.stringify(serverBack.result('held').held)}; restart logged: ${serverBack.result('restart').found}; `
        + (serverBack.log.match(/\[(sourcekit-lsp|swift-extension)\][^\n]*/g) || []).join(' | ').slice(0, 400));
    // Opening the package's file makes the Swift extension take its folder, with an index build in its `.build`, which
    // the in-memory windows after this one must not find there.
    removeSwiftExtensionBuild(setup, serverBack);

    // ── An existing workspace in package mode by VSXcode's manifest: Remove and Reload, across the reload VSXcode makes ──
    // As 3.13.0 left it: VSXcode's manifest, its Package.resolved and .build, and the block, which the window before wrote.
    for (const name of GENERATED.filter((name) => name !== '.vscode')) { fs.rmSync(path.join(setup.workspace, name), { recursive: true, force: true }); }
    fs.writeFileSync(path.join(setup.workspace, 'Package.swift'), OUTDATED_MANIFEST);
    fs.writeFileSync(path.join(setup.workspace, 'Package.resolved'), '{ "pins" : [ ], "version" : 3 }\n');
    fs.mkdirSync(path.join(setup.workspace, '.build', 'debug'), { recursive: true });
    fs.writeFileSync(path.join(setup.workspace, '.build', 'debug', 'built.o'), 'object');
    const blockBefore = (workspaceSettings(setup) || {})['swift.buildArguments'];
    const moved = await openWindowAcrossReload(setup, "an existing workspace with VSXcode's Package.swift: Remove and Reload", {
        first: [
            { do: 'process', name: 'process' },
            { do: 'waitForLog', name: 'offered', pattern: 'offering to remove the generated package', timeoutMs: 120000 },
            { do: 'wait', ms: 1000 },
            // The offer's first button, Remove and Reload: VSXcode removes and reloads the window after this answer.
            { do: 'acceptNotice' }
        ],
        second: [
            { do: 'waitForLog', name: 'gone', pattern: "what the removed Package\\.swift left is gone", timeoutMs: 120000 },
            { do: 'files', name: 'files' },
            { do: 'open', file: 'One/Probe.swift' },
            { do: 'diagnostics', name: 'diagnostics', file: 'One/Probe.swift', lines: [simulatorLine], timeoutMs: 180000 },
            { do: 'waitForLog', name: 'ended', pattern: ENDED, timeoutMs: 300000 },
            // Long enough for a second build, were the removal to have made the output older.
            { do: 'wait', ms: 8000 },
            { do: 'logCount', name: 'builds', patterns: { started: STARTED } },
            // Still gone after the window's builds: the Swift extension's server of the window before can write for a moment after its end.
            { do: 'files', name: 'filesAfter' }
        ]
    });
    report(Array.isArray(blockBefore) && blockBefore.length > 0 && moved.result('one', 'offered').found === true,
        "the window in package mode by VSXcode's manifest, on this Xcode, offers to remove the generated package", `${(blockBefore || []).length} argument(s) in the block before`);
    const leftOf = (name) => (moved.result('two', name).files || ['?']).filter((file) => file === '?' || /^(Package\.swift|Package\.resolved|\.build\/)/.test(file));
    const afterSettings = workspaceSettings(setup) || {};
    report(moved.one && moved.two && moved.one.host !== moved.two.host && moved.result('two', 'gone').found === true
        && leftOf('files').length === 0 && leftOf('filesAfter').length === 0 && !('swift.buildArguments' in afterSettings),
        "Remove and Reload: the window reloads, and the generated Package.swift, its Package.resolved and .build, and the settings block are gone, also after the window's builds",
        `at the start ${leftOf('files').join(', ') || 'none of them'}, at the end ${leftOf('filesAfter').join(', ') || 'none of them'}; settings ${Object.keys(afterSettings).join(', ') || 'none'}`);
    report(moved.result('two', 'diagnostics').matched === true && IN_MEMORY_BY_RULE.test(moved.log),
        "and the window it reloads into is served from memory: the probe file's error comes from VSXcode's server", (moved.result('two', 'diagnostics').found || []).map((entry) => entry.message).join(' | ').slice(0, 120));
    // The removal's events and the Core Data classes generated anew (package mode records no inputs with its own) come with it.
    report((moved.result('two', 'builds').counts || {}).started === 1, 'and one editor build runs there, the one a new window owes: none for what the removal took away, nor for the Core Data classes generated anew',
        `${(moved.result('two', 'builds').counts || {}).started} build(s) started`);

    // ── Generate Package.swift in an in-memory window: the way into package mode ──
    // On a folder with nothing generated in it: the window starts in in-memory mode, writes its entry beside the Swift
    // extension, and the command, which ends the mode, takes the entry out again.
    for (const name of GENERATED) { fs.rmSync(path.join(setup.workspace, name), { recursive: true, force: true }); }
    foldersBefore = buildServerFolders();
    const generating = await openWindow(setup, 'Generate Package.swift in an in-memory window', {
        steps: [
            { do: 'open', file: 'One/Probe.swift' },
            { do: 'diagnostics', name: 'before', file: 'One/Probe.swift', lines: [simulatorLine], timeoutMs: 120000 },
            { do: 'buildsSettled', name: 'settled' },
            { do: 'command', name: 'generate', command: 'vsxcode.createFromXcodeproj' },
            { do: 'servers', name: 'own' },
            // Whatever VSXcode's client had reported for the file is gone with it.
            { do: 'diagnostics', name: 'left', file: 'One/Probe.swift', lines: [], timeoutMs: 5000 },
            { do: 'languageServers', name: 'servers', atLeast: 1, timeoutMs: 60000 },
            { do: 'wait', ms: 2000 }
        ]
    });
    report(IN_MEMORY_BY_RULE.test(generating.log) && generating.result('before').matched === true, "the window opens in in-memory mode, with the probe file's error from VSXcode's client");
    report(new RegExp(`\\[language\\] ${OWN_SERVER} ends: Package\\.swift is generated on request`).test(generating.log) && (generating.result('own').servers || ['?']).length === 0,
        "the command ends the mode: no server of VSXcode's runs after it", `${(generating.result('own').servers || []).length} server(s)`);
    report(generating.result('left').matched === true, "and no entry of its client is left for the probe file",
        (generating.result('left').found || []).map((entry) => `[${entry.source}] ${entry.message}`).join(' | '));
    let generatedSettings = {};
    try { generatedSettings = JSON.parse(fs.readFileSync(path.join(setup.workspace, '.vscode', 'settings.json'), 'utf8')); } catch { /* none written: My Mac has no block */ }
    // The destination is the simulator activation picked, so VSXcode's block is there; with none of its own the check holds too.
    const generatedBlock = Array.isArray(generatedSettings['swift.buildArguments']) ? generatedSettings['swift.buildArguments'] : [];
    report(hasPackage(setup) && !/restart failed|could not write/.test(generating.log), "the manifest is written with VSXcode's marker, and the log holds no failed restart or write");
    const generatedServers = generating.result('servers').servers || [];
    report(generatedServers.length >= 1 && generatedServers.every((given) => (generatedBlock.length > 0 ? given.includes(generatedBlock.join(' ')) : !given.includes('-Xswiftc'))),
        "the Swift extension's server comes up with the workspace's swift.buildArguments as the command left them",
        `${generatedServers.length} server(s); ${generatedBlock.length} argument(s) in the settings`);
    await reportClosed(servedProcess(generating.log), foldersBefore);
    removeSwiftExtensionBuild(setup, generating);

    // ── A toolchain without SourceKit-LSP, and a start that fails: none to find, then one that exits at once ──
    const withShim = async (label, lookup, steps) => {
        // Each opens the folder with nothing generated in it: whatever an earlier window generated goes first.
        for (const name of GENERATED) { fs.rmSync(path.join(setup.workspace, name), { recursive: true, force: true }); }
        const leftovers = written(filesUnder(setup.workspace));
        const before = buildServerFolders();
        const window = await openWindow(setup, label, { lookup, steps });
        report(leftovers.length === 0, 'the folder held nothing generated when the window opened', leftovers.join(', '));
        report(!/sourcekit-lsp \(process \d+\) serves|is running again/.test(window.log), 'no server of VSXcode runs');
        const left = [...buildServerFolders()].filter((name) => !before.has(name));
        report(left.length === 0, 'and no build server folder stays', left.join(', '));
        return window;
    };
    const unfit = await withShim('no SourceKit-LSP to find', 'missing', [
        { do: 'waitForFile', name: 'package', file: 'Package.swift', timeoutMs: 120000 },
        { do: 'wait', ms: 2000 }
    ]);
    const byToolchain = new RegExp(`\\[language\\] ${FILE_BASED}: ${OWN_SERVER} needs sourcekit-lsp[^\\n]*`);
    report(byToolchain.test(unfit.log), 'VSXcode says that the in-memory mode needs sourcekit-lsp: the window is in package mode by its toolchain',
        (byToolchain.exec(unfit.log)?.[0] || '').slice(0, 150));
    report(unfit.result('package').found === true && hasPackage(setup), 'and the workspace gets the generated Package.swift, as on an older Xcode');

    const failing = await withShim('a SourceKit-LSP that exits at once', 'broken', [
        { do: 'waitForLog', name: 'failed', pattern: "VSXcode's language support could not start: ", timeoutMs: 120000 },
        { do: 'wait', ms: 3000 },
        { do: 'files', name: 'files' }
    ]);
    const failure = /\[language\] VSXcode's language support could not start: [^\n]*/;
    report(IN_MEMORY_BY_RULE.test(failing.log) && failing.result('failed').found === true, 'in in-memory mode, VSXcode says why its own language support could not start',
        (failure.exec(failing.log)?.[0] || '').slice(0, 150));
    const failingFiles = failing.result('files').files || [];
    report(failingFiles.length > 0 && written(failingFiles).length === 0 && !fs.existsSync(path.join(setup.workspace, 'Package.swift')),
        'and nothing is generated in its place: no Package.swift, no settings file', written(failingFiles).join(', '));
    // ── Without the Swift extension: VSXcode's own client is the only one, also for the local package's files ──
    foldersBefore = buildServerFolders();
    const alone = await openWindow(setup, 'in-memory mode without the Swift extension', {
        withoutSwift: true,
        steps: [
            { do: 'process', name: 'process' },
            { do: 'open', file: 'One/Probe.swift' },
            { do: 'diagnostics', name: 'diagnostics', file: 'One/Probe.swift', lines: [simulatorLine], timeoutMs: 120000 },
            { do: 'hover', name: 'hover', file: 'One/Probe.swift', find: 'OtherThing', offset: 2 },
            { do: 'definition', name: 'definition', file: 'One/Probe.swift', find: 'UILabel', offset: 2 },
            { do: 'open', file: GREETER },
            { do: 'hover', name: 'packageHover', file: GREETER, find: 'PackageWords', offset: 2, atLeast: 1, timeoutMs: 60000 },
            // Long enough for a second server to have started, were there one to start.
            { do: 'wait', ms: 4000 },
            { do: 'hover', name: 'packageHoverLater', file: GREETER, find: 'PackageWords', offset: 2 },
            // A build that fails: its error reaches the Problems view through VSXcode's own matcher.
            { do: 'buildsSettled', name: 'settled' },
            { do: 'append', file: KIT, text: BROKEN_LINE },
            { do: 'command', name: 'failedBuild', command: 'vsxcode.sidebar.build' },
            { do: 'problems', name: 'afterFailedBuild', file: path.basename(KIT), atLeast: 1, timeoutMs: 20000 },
            { do: 'replace', file: KIT, find: BROKEN_LINE, with: '' },
            { do: 'wait', ms: 1500 },
            // The restart command: another server process, which serves the probe file again with no edit.
            { do: 'open', file: 'One/Probe.swift' },
            { do: 'servers', name: 'serversBefore' },
            { do: 'command', name: 'restart', command: 'vsxcode.restartLanguageServer' },
            { do: 'servers', name: 'serversAfter' },
            { do: 'diagnostics', name: 'diagnosticsAfterRestart', file: 'One/Probe.swift', lines: [simulatorLine], timeoutMs: 60000 },
            { do: 'hover', name: 'hoverAfterRestart', file: 'One/Probe.swift', find: 'OtherThing', offset: 2, atLeast: 1, timeoutMs: 30000 },
            { do: 'files', name: 'files' }
        ]
    });
    report(alone.result('process').swiftExtension === false, 'the window has no Swift extension');
    report(alone.result('diagnostics').matched === true && alone.result('hover').count === 1,
        "VSXcode's client serves the project's files: the probe file's error, and one hover result", `${alone.result('hover').count} result(s)`);
    const interface_ = alone.result('definition');
    report(interface_.scheme === EDITOR_SCHEME && interface_.language === 'swift', 'a generated interface is shown as Swift', `${interface_.scheme}, ${interface_.language}`);
    report(alone.result('packageHover').count >= 1 && alone.result('packageHoverLater').count === 1 && /PackageWords/.test(alone.result('packageHoverLater').text || ''),
        "the local package's file gets exactly one hover result on a type from the package's other file", `${alone.result('packageHoverLater').count} result(s)`);
    report(!fs.existsSync(path.join(setup.workspace, 'VSXcodeCheckPackage', '.build')), "and the package's folder gets no build folder: nothing but VSXcode serves it");
    const aloneTasks = alone.result('failedBuild').tasks || [];
    const aloneReported = alone.result('afterFailedBuild').found || [];
    report(aloneTasks.some((task) => task.name === 'Build' && task.exitCode !== 0) && aloneReported.length === 1 && aloneReported[0].source === 'swiftc' && aloneReported[0].severity === 0,
        "a Build made to fail leaves the failing file's error in the Problems view",
        `${aloneTasks.map((task) => `${task.name}: exit ${task.exitCode}`).join(', ')}; ${aloneReported.map((entry) => `[${entry.source}] ${entry.message}`).join(' | ') || 'no entry'}`);
    const serversBefore = alone.result('serversBefore').servers || [];
    const serversAfter = alone.result('serversAfter').servers || [];
    report(serversBefore.length === 1 && serversAfter.length === 1 && serversAfter[0] !== serversBefore[0],
        "the Restart Language Server command brings another server process of VSXcode's", `${serversBefore.length} before, ${serversAfter.length} after`);
    report(alone.result('diagnosticsAfterRestart').matched === true && alone.result('hoverAfterRestart').count === 1 && !/could not start again/.test(alone.log),
        'which serves the probe file again with no edit: its one error, and one hover result', `${alone.result('hoverAfterRestart').count} result(s)`);
    const aloneFiles = alone.result('files').files || [];
    report(aloneFiles.length > 0 && written(aloneFiles).length === 0, 'and nothing is generated in the workspace folder', written(aloneFiles).join(', '));
    await reportClosed(servedProcess(alone.log), foldersBefore);

    // ── The build configuration: Release picked, then Debug again; the editor follows it as it follows the destination ──
    foldersBefore = buildServerFolders();
    const inUse = path.join(setup.workspace, CONFIGURATION_FILE);
    const inProbe = path.join(setup.workspace, CONFIGURATION_PROBE);
    // The first window gave the probe target conditions of its own, FLIPPED, which hide the project's DEBUG: this window
    // has it take the project's in again, and puts the first window's back at its end.
    const OWN_CONDITIONS = '"SWIFT_ACTIVE_COMPILATION_CONDITIONS": "FLIPPED",';
    const WITH_PROJECTS = '"SWIFT_ACTIVE_COMPILATION_CONDITIONS": "FLIPPED $(inherited)",';
    const configured = await openWindow(setup, 'Release picked, then Debug again', {
        steps: [
            { do: 'replace', file: PROJECT, find: OWN_CONDITIONS, with: WITH_PROJECTS },
            { do: 'open', file: CONFIGURATION_PROBE },
            { do: 'diagnostics', name: 'debugError', file: CONFIGURATION_PROBE, lines: [lineOf(inProbe, 'inDebug:')], timeoutMs: 120000 },
            { do: 'open', file: CONFIGURATION_FILE },
            { do: 'diagnostics', name: 'debugWarning', file: CONFIGURATION_FILE, lines: [lineOf(inUse, 'inDebug =')], timeoutMs: 120000 },
            { do: 'buildsSettled', name: 'settledBeforePick' },
            { do: 'logCount', name: 'beforePick', patterns: { built: `${ENDED}: exit 0` } },
            // The picker opens on the current configuration, Debug, the project's first; Release is the next.
            { do: 'pick', name: 'release', command: 'vsxcode.sidebar.changeBuildConfiguration', moves: ['next'], waitMs: 12000 },
            { do: 'waitForLog', name: 'releaseBuilt', pattern: `${ENDED}: exit 0`, above: { name: 'beforePick', key: 'built' }, timeoutMs: 300000 },
            { do: 'diagnostics', name: 'releaseWarning', file: CONFIGURATION_FILE, lines: [lineOf(inUse, 'inRelease =')], timeoutMs: 120000 },
            { do: 'open', file: CONFIGURATION_PROBE },
            { do: 'diagnostics', name: 'releaseError', file: CONFIGURATION_PROBE, lines: [lineOf(inProbe, 'inRelease:')], timeoutMs: 60000 },
            { do: 'open', file: CONFIGURATION_FILE },
            { do: 'pick', name: 'debug', command: 'vsxcode.sidebar.changeBuildConfiguration', moves: ['first'], waitMs: 12000 },
            { do: 'diagnostics', name: 'debugAgain', file: CONFIGURATION_FILE, lines: [lineOf(inUse, 'inDebug =')], timeoutMs: 120000 },
            { do: 'replace', file: PROJECT, find: WITH_PROJECTS, with: OWN_CONDITIONS },
            { do: 'wait', ms: 3000 },
            { do: 'buildsSettled', name: 'settledAtEnd' },
            { do: 'files', name: 'files' }
        ]
    });
    const shownIn = (name) => (configured.result(name).found || []).map((entry) => `line ${entry.line + 1} ${entry.message}`).join(' | ').slice(0, 120) || 'no diagnostics';
    report(configured.result('release').settled === 'resolved' && configured.result('debug').settled === 'resolved',
        'Release and then Debug are picked through the Build Configuration command', `${configured.result('release').settled}, ${configured.result('debug').settled}`);
    report(configured.result('debugError').matched === true && configured.result('debugWarning').matched === true,
        "under Debug the probe target's file errs in its DEBUG branch and the main target's warns in it", `${shownIn('debugError')}; ${shownIn('debugWarning')}`);
    report(configured.result('releaseBuilt').found === true && configured.result('releaseWarning').matched === true && configured.result('releaseError').matched === true,
        "under Release the editor's Release build ends with exit 0, and both files show the other branch alone: the main target's by Xcode's own arguments, the probe target's by the translation",
        `${shownIn('releaseWarning')}; ${shownIn('releaseError')}`);
    const products = path.join(setup.editorDerivedData, 'Build', 'Products');
    report(fs.existsSync(path.join(products, 'Release-iphonesimulator', 'VSXcodeCheckMain.framework')) && fs.existsSync(path.join(products, 'Debug-iphonesimulator', 'VSXcodeCheckMain.framework')),
        "Release's products lie beside Debug's in the editor's folder");
    report(configured.result('debugAgain').matched === true, 'with Debug picked back, the DEBUG branch is back', shownIn('debugAgain'));
    const configuredFiles = configured.result('files').files || [];
    report(configuredFiles.length > 0 && written(configuredFiles).length === 0, 'and none of it writes a file in the workspace folder', written(configuredFiles).join(', '));
    await reportClosed(servedProcess(configured.log), foldersBefore);

    // ── What would regenerate Package.swift or write the settings block in package mode: a project-file change, a device pick ──
    // The pick is My Mac, for which nothing is built: the editor's build runs for it, unsigned, and the request waits.
    foldersBefore = buildServerFolders();
    const deviceLine = lineOf(probe, 'onlyOnDevice');
    const platform = path.join(setup.workspace, PLATFORM);
    const picking = await openWindow(setup, 'a project-file change, and My Mac picked with nothing built for it', {
        steps: [
            { do: 'open', file: 'One/Probe.swift' },
            { do: 'diagnostics', name: 'diagnostics', file: 'One/Probe.swift', lines: [simulatorLine], timeoutMs: 120000 },
            { do: 'open', file: PLATFORM },
            { do: 'diagnostics', name: 'onThePhone', file: PLATFORM, lines: [lineOf(platform, 'onThePhone =')], timeoutMs: 120000 },
            { do: 'append', file: PROJECT, text: '\n' },
            { do: 'wait', ms: 5000 },
            { do: 'buildsSettled', name: 'settledBeforePick' },
            { do: 'logCount', name: 'beforePick', patterns: { nothingBuilt: `${STARTED}: nothing is built yet`, built: `${ENDED}: exit 0` } },
            // The picker opens on the stored simulator; its first entry is My Mac.
            { do: 'pickDevice', name: 'pick', first: true, waitMs: 12000 },
            { do: 'waitForLog', name: 'macBuild', pattern: `${STARTED}: nothing is built yet`, above: { name: 'beforePick', key: 'nothingBuilt' }, timeoutMs: 60000 },
            { do: 'waitForLog', name: 'macBuilt', pattern: `${ENDED}: exit 0`, above: { name: 'beforePick', key: 'built' }, timeoutMs: 300000 },
            { do: 'diagnostics', name: 'onTheMac', file: PLATFORM, lines: [lineOf(platform, 'onTheMac =')], timeoutMs: 60000 },
            { do: 'open', file: USES },
            { do: 'hover', name: 'macImport', file: USES, find: 'shout()', offset: 1, contains: 'func shout()', timeoutMs: 60000 },
            // The probe target builds for iOS alone: under My Mac it is served for a device, the other branch.
            { do: 'open', file: 'One/Probe.swift' },
            { do: 'diagnostics', name: 'otherBranch', file: 'One/Probe.swift', lines: [deviceLine], timeoutMs: 60000 },
            { do: 'wait', ms: 3000 },
            { do: 'files', name: 'files' }
        ]
    });
    report(picking.result('pick').settled === 'resolved', 'a device is picked through the device picker', picking.result('pick').settled);
    report(/\[file-watcher\]: build graph refreshed, 7 target\(s\), 6 with Xcode's arguments, unchanged/.test(picking.log),
        'a project-file change that changes nothing refreshes the graph and tells the server nothing',
        (/\[file-watcher\]: build graph refreshed[^\n]*/.exec(picking.log) || [])[0]);
    report(/\[selection\]: build graph refreshed/.test(picking.log), 'the device pick refreshes the graph');
    const macProducts = path.join(setup.editorDerivedData, 'Build', 'Products', 'Debug');
    report(picking.result('onThePhone').matched === true && picking.result('macBuild').found === true && picking.result('macBuilt').found === true
        && fs.existsSync(path.join(macProducts, 'VSXcodeCheckMain.framework')) && !fs.existsSync(path.join(macProducts, 'VSXcodeCheckMain.framework', 'Versions', 'A', '_CodeSignature')),
        "My Mac picked with nothing built for it: the editor's build runs for the Mac, unsigned, into the same folder, and ends with exit 0",
        (picking.log.match(/background build (started|ended|stopped)[^\n]*/g) || []).slice(-3).join(' | ').slice(0, 220));
    const onTheMac = picking.result('onTheMac');
    report(onTheMac.matched === true && picking.result('macImport').contained === true,
        "after it a file of the main target shows the Mac branch's warning and no other, and a function of the second target is known in the importing file",
        `${(onTheMac.found || []).map((entry) => `line ${entry.line + 1} ${entry.message}`).join(' | ').slice(0, 120) || 'no diagnostics'}; hover: ${(picking.result('macImport').text || 'none').slice(0, 50)}`);
    report(picking.result('otherBranch').matched === true, "and the probe file, whose target builds for iOS alone, shows the device branch's error",
        (picking.result('otherBranch').found || []).map((entry) => `line ${entry.line + 1} ${entry.message}`).join(' | ').slice(0, 160) || 'no diagnostics');
    const pickedFiles = picking.result('files').files || [];
    report(pickedFiles.length > 0 && written(pickedFiles).length === 0, 'and none of it writes a file in the workspace folder', written(pickedFiles).join(', '));
    // With the Swift extension gone from the window VS Code would refuse the settings write anyway, so the file list
    // alone no longer shows that the pick stops where the in-memory mode has it stop: past that point VSXcode logs,
    // under this prefix, that the Swift extension is missing.
    report(!/\[sourcekit-lsp\]/.test(picking.log), "and the pick does not get as far as the Swift extension's settings: VSXcode's log holds no line about them",
        (/\[sourcekit-lsp\][^\n]*/.exec(picking.log) || [])[0]);
    await reportClosed(servedProcess(picking.log), foldersBefore);

    // ── Package mode without the Swift extension: the package is generated, and nothing of that extension's is written ──
    // The folder as an existing workspace of that kind has it: an outdated manifest of VSXcode's, and no settings.
    for (const name of GENERATED) { fs.rmSync(path.join(setup.workspace, name), { recursive: true, force: true }); }
    fs.writeFileSync(path.join(setup.workspace, 'Package.swift'), OUTDATED_MANIFEST);
    const packageAlone = await openWindow(setup, 'package mode without the Swift extension', {
        withoutSwift: true,
        steps: [
            { do: 'process', name: 'process' },
            { do: 'waitForLog', name: 'configured', pattern: 'the Swift extension is not installed or not enabled', timeoutMs: 120000 },
            { do: 'wait', ms: 3000 },
            { do: 'files', name: 'files' }
        ]
    });
    report(packageAlone.result('process').swiftExtension === false && PACKAGE_BY_MANIFEST.test(packageAlone.log),
        "the window has no Swift extension and is in package mode by VSXcode's manifest");
    report(packageAlone.result('configured').found === true && hasPackage(setup) && fs.readFileSync(path.join(setup.workspace, 'Package.swift'), 'utf8') !== OUTDATED_MANIFEST,
        'the outdated Package.swift is regenerated');
    report(!(packageAlone.result('files').files || []).some((file) => file.startsWith('.vscode/')), "none of the Swift extension's settings is written",
        (packageAlone.result('files').files || []).filter((file) => file.startsWith('.vscode/')).join(', '));
    report(/the Swift extension is not installed or not enabled/.test(packageAlone.log) && !/could not write|restart failed/.test(packageAlone.log),
        "VSXcode's log says why, and holds no failed write or restart");

    await closeWindow(setup);
}

async function checkPackage(setup) {
    const foldersBefore = buildServerFolders();
    // The folder as an existing workspace has it: a manifest VSXcode generated some time ago.
    fs.writeFileSync(path.join(setup.workspace, 'Package.swift'), OUTDATED_MANIFEST);
    const { result, log } = await openWindow(setup, 'an existing workspace, package mode', {
        steps: [
            { do: 'process', name: 'process' },
            // The settings are written right before the manifest.
            { do: 'waitForLog', name: 'package', pattern: 'destination arguments changed', timeoutMs: 120000 },
            { do: 'wait', ms: 3000 },
            { do: 'loaded', name: 'loaded', modules: IN_MEMORY_MODULES, except: [PACKAGE_MODE_GRAPH] },
            // What a build reports reaches the Problems view through VSXcode's own matcher.
            { do: 'append', file: KIT, text: BROKEN_LINE },
            { do: 'command', name: 'failedBuild', command: 'vsxcode.sidebar.build' },
            { do: 'problems', name: 'afterFailedBuild', file: path.basename(KIT), atLeast: 1, timeoutMs: 20000 },
            { do: 'replace', file: KIT, find: BROKEN_LINE, with: '' },
            { do: 'command', name: 'fixedBuild', command: 'vsxcode.sidebar.build' },
            { do: 'problems', name: 'afterFixedBuild', file: path.basename(KIT), exactly: 0, timeoutMs: 20000 }
        ]
    });
    report(PACKAGE_BY_MANIFEST.test(log), "the window is in package mode by VSXcode's manifest in the folder", (MODE_LINE.exec(log) || [])[0]);
    report(Array.isArray(result('loaded').loaded) && result('loaded').loaded.length === 0, "and the host loads none of the in-memory mode's modules but the build graph, from which the generation reads the targets' files",
        (result('loaded').loaded || []).map((file) => path.relative(REPO, file)).join(', '));
    report(result('package').found === true && hasPackage(setup) && fs.readFileSync(path.join(setup.workspace, 'Package.swift'), 'utf8') !== OUTDATED_MANIFEST,
        'the outdated Package.swift is regenerated');
    let settings = {};
    try { settings = JSON.parse(fs.readFileSync(path.join(setup.workspace, '.vscode', 'settings.json'), 'utf8')); } catch { /* reported below */ }
    report(Array.isArray(settings['swift.buildArguments']) && settings['swift.buildArguments'].includes('-sdk'),
        'and the swift.buildArguments block');
    report(log.length > 0 && !new RegExp(`\\[language\\] (?!${FILE_BASED}: )`).test(log), "VSXcode's log holds nothing of the in-memory mode beyond the line that names the mode");
    const failedTasks = result('failedBuild').tasks || [];
    const reported = result('afterFailedBuild').found || [];
    report(failedTasks.some((task) => task.name === 'Build' && task.exitCode !== 0) && reported.length === 1 && reported[0].source === 'swiftc' && reported[0].severity === 0
        && /cannot convert value/.test(reported[0].message),
        "a Build made to fail leaves the failing file's error in the Problems view, once, with the source the build tasks always gave",
        `${failedTasks.map((task) => `${task.name}: exit ${task.exitCode}`).join(', ')}; ${reported.map((entry) => `[${entry.source}] ${entry.message}`).join(' | ') || 'no entry'}`);
    report((result('fixedBuild').tasks || []).some((task) => task.name === 'Build' && task.exitCode === 0) && result('afterFixedBuild').matched === true,
        'and the Build that succeeds takes it away', (result('afterFixedBuild').found || []).map((entry) => `[${entry.source}] ${entry.message}`).join(' | '));
    const left = [...buildServerFolders()].filter((name) => !foldersBefore.has(name));
    report(left.length === 0, 'no build server folder appears', left.join(', '));
    report(!fs.existsSync(setup.indexRoot), 'and no index folder for the workspace');
    await closeWindow(setup);
}

async function main() {
    const setup = prepare(requirements());
    try {
        await (PACKAGE_RUN ? checkPackage(setup) : checkInMemory(setup));
    } finally {
        // A run that threw leaves its VS Code open, and maybe the folder's contents aside.
        if (windowProcesses(setup).length > 0) { await killWindow(setup); }
        unpark(setup);
        // The marker goes first: a waiting script of a stopped build ends with it.
        fs.rmSync(setup.marker, { force: true });
        // The index, generated classes, DerivedData, Run Records, and agent state of a temp workspace are of no use to anyone.
        fs.rmSync(setup.indexRoot, { recursive: true, force: true });
        fs.rmSync(setup.codegenRoot, { recursive: true, force: true });
        fs.rmSync(setup.derivedDataWorkspace, { recursive: true, force: true });
        fs.rmSync(setup.runsRoot, { recursive: true, force: true });
        fs.rmSync(setup.formatConfigFile, { force: true });
        fs.rmSync(setup.socketDiscoveryFile, { force: true });
    }
    if (suspendedMs > 0) {
        console.log(`\n  NOTE  the run was suspended for ${Math.round(suspendedMs / 1000)} s (the Mac slept): what failed may have failed because of that, so run the check again`);
    }
    if (failures > 0) {
        console.log(`        work folder kept in ${setup.root}`);
        console.log(`\n${failures} editor check failure(s).`);
        process.exit(1);
    }
    fs.rmSync(setup.root, { recursive: true, force: true });
    console.log('\nEditor check OK.');
}

main().catch((error) => {
    console.error(error.stack || error);
    process.exit(1);
});
