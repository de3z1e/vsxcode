#!/usr/bin/env node
/**
 * Prepare check: when does VSXcode build for the editor, and what does a prepare request of SourceKit-LSP wait for?
 *
 * In in-memory mode the build server's `buildTarget/prepare` asks the coordinator (src/buildServer/prepare.ts), which
 * runs the editor's build without showing it: the project unsigned, into the workspace's own build folder. This runs
 * the compiled coordinator with a build the check controls. A folder counts as built once a build has left its stamp,
 * which it does when it has compiled something or succeeded: without one a request waits for a build that runs to its
 * end, also across a build of the user's that comes in between; with one it is answered at once, an owed build brings
 * the output up to date beside the reply, and open files are asked to look again when that has ended. Nothing is
 * built while a build or test run of the user's is under way, and such a build stops a running one first. A build
 * for another selection is stopped, not waited for. No build starts before the owner's word that the stored selection
 * has been checked (a simulator that is gone is replaced when the window opens), or before a limit; a selection that
 * changed while the check before a build was open is built as it then is; and the output is current for the command
 * it was built by. A scheme xcodebuild refuses for testing is built by the Build
 * button's action, and keeps it once that got somewhere; a destination that is not there is no such refusal. Packages
 * that could not be resolved get one more try without updating them. A build that ended with nothing compiled leaves
 * no stamp and is not started again while nothing has changed. A build that changes the workspace itself is not
 * repeated without end, also when the editor reports its writes after it has ended. After a build for the Mac, also
 * a stopped one, what the build registered is taken out of the system's registry. Then the pieces around it: the
 * runner that stops a build as a task is stopped and hands it the environment it is given, the object that counts
 * what the user has under way (src/utils/userActivity.ts), the task terminal that waits for an editor's build to go
 * before it starts its process, the editor's build command for a simulator, a device and the Mac with each argument
 * reaching xcodebuild whatever characters it holds, and the folder, stamp and record paths.
 *
 * And where a build's output goes: the runner hands on what a build prints, a failed one's log line names its first
 * error lines and a stopped one's the driver lines read, and the coordinator reads the output itself for whether a
 * compiler ran and whether xcodebuild refused the scheme, also across the pieces the output arrives in.
 *
 * Needs no Xcode.
 *
 * Usage: npm run test:prepare
 */
// What this check covers, in full (moved from CLAUDE.md):
// `npm run test:prepare` — Check when VSXcode builds for the editor and what a prepare request of SourceKit-LSP waits
// for. The compiled coordinator (`src/buildServer/prepare.ts`) runs with a build the check starts and ends by hand and
// with stamps the check keeps: with nothing built the first request waits for a build, the one for testing, run in the
// environment the coordinator is handed (the window's Xcode), and one that arrives meanwhile waits for the same; a
// build that succeeded, or that failed after it compiled something, leaves its stamp; one that compiled nothing leaves
// none, answers the request at its end, also when files changed while it ran, and is not started again while nothing
// has changed; after a change it is tried again beside the reply, with no second wait in the same window, while a
// coordinator started anew on the same folder waits for a build again; with a stamp a request is answered at once, so
// is every request while the owed build runs, and open files are asked to look again when it ends; nothing is built
// while a build or test run of the user's is under way: with a stamp a request is answered meanwhile and the owed build
// follows, without one it waits across the user's build for the editor's that comes after it; a build of the user's
// stops a running one and may start only once that one's process is gone, and makes the output neither older nor newer;
// a build under way for another selection is stopped, not waited for; no build starts before the owner's word that the
// stored selection has been checked, with and without a stamp, or before a limit the check sets short for a word that
// never comes (a word that fails or cannot be asked for counts as given, it is asked for once, and a request that waits
// for it is answered when the coordinator is disposed); a request, or an owed build, whose check before the build ends
// to find the selection changed goes on for the selection as it then is, with no build for the one before; the output
// is current for the command it was built by (another command makes it not current with no change counted, the first
// again finds it current, a build for the other that still runs when the selection comes back is stopped and leaves the
// output current for neither, and a build by another command is no follow-up of the last one's); a scheme xcodebuild
// refuses for testing before anything is compiled (exit 70 with its line about the scheme, or with the line that finds
// no destination for the action) is built by the same command with `build`, which the scheme keeps once that has
// compiled or succeeded, while a refusal for both actions and an exit 70 with neither line (a device that is not there)
// are followed by nothing and remember nothing; a build that ended with exit 74 before compiling runs once more with
// `-skipPackageUpdates`, and no third time; a build that changes the workspace each time it runs gets two builds and no
// more until something changes while none runs, also when the editor reports its writes just after it has ended, while
// a change the language support reports itself (a changed translation or selection) is built whenever it comes; no
// command or a pending first launch builds nothing, and with a stamp a request does not wait for the first-launch
// check; after a build for the Mac, ended or stopped, the build's record of the apps it registered is handed on to be
// taken out of the system's registry, and once more a moment later, at the latest when the coordinator is disposed,
// while for another destination nothing is; dispose stops the build and waits for its process. Then the runner (a
// stopped build is gone when it resolves, also one that ignores SIGTERM; a stop sends SIGTERM unless its caller names
// another signal; it runs the build in the environment it is given), the object that counts what the user has under way
// (`src/utils/userActivity.ts`), the task terminal (with nothing listening it spawns in the step `open` is called in;
// closed while it waits for a build of the editor's to go, it never spawns; a process that can't be started ends its
// activity; what its process prints reaches the terminal with its line ends turned), and the editor's build command
// (`editorBuildCommandLine`: one shape for a simulator, a generic iOS device and the Mac, unsigned, into the
// workspace's own folder, with no provisioning flag, no SDK and no bundle id override, each argument reaching
// xcodebuild as it is whatever characters it holds; the stamp's and the record's paths). And where a build's output
// goes: the runner hands on what a build prints, as bytes and in order; a failed build's log line names its first error
// lines and a stopped one's the driver lines it had printed; the coordinator reads the output itself for whether a
// compiler ran and whether xcodebuild refused the scheme, also across the pieces the output arrives in; a reader that
// can't be made, or that fails when the build has ended, keeps no build from running or ending. And the modules VSXcode
// makes where Xcode's build delivered none: the coordinator tells a build's reader how the build ended (stopped, the
// exit code, whether a compiler ran) and says that the output is current with no build running only then; and
// `src/buildServer/standInModules.ts`, with an emit the check stands in for and folders in a temp folder: after a build
// that tried targets and left them without a module, a look makes the modules of the asked targets' dependencies, a
// dependency's dependency first and each once where two depend on each other, through a response file in a staging
// folder named with the process, which ends with the flag for one job over the whole module, and only the module's own
// files leave that folder; none for a target the products folder holds a module of (plain, in a framework named
// otherwise, behind the Mac's link), for one the build did not try, one without Swift sources, one whose arguments
// import its own Objective-C module, or the asked target itself; a module is made again after a saved source, also one
// saved while the module was being made, when it does not say what it was made from, when its arguments differ, when a
// dependency's module was made again or holds other bytes, and not when that module was only written anew; one a look
// finds beside a module Xcode has delivered since is removed, and what was made against it made again; an emit that
// gives none, or runs into its limit, is not run again while nothing changed; a later build removes the module of a
// target it delivered or did not try and keeps a still missing one's; after a build that failed before any compiler ran
// a target without a module gets one untried, and the first build that compiles, or that ends well with nothing to
// compile, removes it; after a build that left nothing missing, also one with nothing to compile, a look waits for
// nothing, although an earlier destination's build left a target missing in a folder of its own; with something missing
// it waits for the build's lines to be served; where nothing may be made it makes nothing and says so, a yield stops
// the emit under way without its module being put in place, and the next look makes it; one emit at a time; a stop ends
// it for good; at the start what an earlier window left for a delivered or unknown target goes, as do staging folders
// of processes that are gone. And a package's targets: one a failed build tried and left without a module is made
// before the project target whose sources import it; of two the one the other imports first, for fourteen forms of the
// import line and whichever way the names sort, while a line commented out names none; a request for a package target
// makes what it imports and not the target; a module made again makes its importers' be made again; a file's imports
// are read again once it is saved, and never behind a module Xcode delivered; a target a failed build was the first to
// compile, given as its block names it, is missing, and made once the targets hold it; a build that ended well leaves
// nothing missing whatever it tried; an import is followed only to a package target built to the importer's own folder;
// of a model's targets, modules are made for the project's and for the package targets taken from the destination's
// folder, which alone get the folder first in their arguments; and a build's end takes a block's module name and folder
// only for a target that is not held and is built to the destination's folder. And two commands, the selected scheme's
// and one for the file in front: each keeps how new its output is, so going from one to the other and back with nothing
// changed builds nothing and a change makes each be built when it is the command; a build that completes after the
// command changed is followed by the new command's owed build and a stopped one owes nothing; a change reported just
// after a follow-up moves that command's count alone; the coordinator says whether a build runs. The editor's command
// with coverage and the three sanitizers off (coverage for testing alone) and `-skipPackageUpdates` still the word
// before the action, and the listing's command line. The decision (`src/buildServer/frontScheme.ts`, with a listing the
// check stands in for): the selected scheme's targets and what they depend on; a target outside gets the scheme of its
// name, then those whose file names it in the order of their names, each only where its listing lists it or a target
// depending on it; a scheme that lists nothing for testing is asked for the Build action; a candidate that lists
// nothing is passed by, one whose build left no lines for the target is dropped; a target no scheme builds is named
// once per window; while a candidate's answer is to come the decision is pending; failures (exit 74, no exit code, an
// output that is no list) are asked once more and then passed by until a build ends well; the selected scheme's answer
// that lists nothing counts as not known; after a change everything is asked anew with the old answers deciding
// meanwhile, another selected scheme forgets them, and an answer from before either is not taken; no listing where none
// may start, one at a time, a yield and a stop that end one under way. The scheme files and test plans
// (`src/parsers/schemes.ts`), xcodebuild's listing read, the paths that make the schemes be asked anew, and the dwell.
// And the modules per scheme: one scheme's good build leaves what another's failed build left missing, and "builds
// compile nothing" holds while any scheme's last build ended so, which the modules' maker says once when it comes and
// once when it ends. And a local package's own schemes (`src/buildServer/packageSchemes.ts`): a package's scheme files
// (shared and the user's own, one of each name, the package's own targets, a test plan relative to the package's
// folder), the package a file lies in (the nearest; not its manifest, its `.build` or `.swiftpm`; not a sibling folder
// whose name begins alike; none outside the workspace folder), the candidates' order, what a build said (built; refused
// by each of three lines; failed for a compile error, at planning, for packages, for a signal), drops per file, the
// lines said once, forgetting; and the coordinator's `currentFor` (current for a command that need not be the one a
// build would run now). Needs no Xcode.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const { spawnSync } = require('child_process');

const REPO = path.resolve(__dirname, '..');
const OUT = path.join(REPO, 'out');

// The task terminal takes only its event emitter from vscode.
class EventEmitter {
    constructor() {
        this.listeners = [];
        this.event = (listener) => { this.listeners.push(listener); return { dispose() {} }; };
    }
    fire(value) { for (const listener of this.listeners) { listener(value); } }
}
const resolveFilename = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
    return request === 'vscode' ? 'vscode' : resolveFilename.call(this, request, ...rest);
};
require.cache.vscode = { id: 'vscode', filename: 'vscode', loaded: true, exports: new Proxy({ EventEmitter }, { get: (target, key) => (key in target ? target[key] : {}) }) };

const { createPrepare, runBackgroundBuild, unregisterApps } = require(path.join(OUT, 'buildServer/prepare.js'));
const { createStandIns, responseFileArgument, triedTargets, withStandIns } = require(path.join(OUT, 'buildServer/standInModules.js'));
const { createDriverReader } = require(path.join(OUT, 'buildServer/xcodeArguments.js'));
const { UserActivity } = require(path.join(OUT, 'utils/userActivity.js'));
const { TaskTerminal } = require(path.join(OUT, 'providers/taskProvider.js'));
const { editorBuildCommandLine, editorListingCommandLine } = require(path.join(OUT, 'generators/buildTasks.js'));
const { createFrontScheme, hasDwelt, DWELL_MS } = require(path.join(OUT, 'buildServer/frontScheme.js'));
const { changesSchemes, listedTargets, readPackageSchemeFiles, readSchemeFiles, schemeFileNames, testPlanTargets } = require(path.join(OUT, 'parsers/schemes.js'));
const { createPackageSchemes, isManifestName, packageBuildVerdict, packageOfFile, packageSchemeCandidates } = require(path.join(OUT, 'buildServer/packageSchemes.js'));
const { editorBuildStampPath, editorDerivedDataPath, editorProductsRoot, indexPathForWorkspace, registeredAppsRecordPath } = require(path.join(OUT, 'utils/destination.js'));

let failures = 0;
function report(ok, label, detail) {
    console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}${detail !== undefined && detail !== '' ? `  (${detail})` : ''}`);
    if (!ok) { failures += 1; }
}

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
/** Lets every promise that can settle now settle. */
async function ticks() {
    for (let turn = 0; turn < 5; turn += 1) { await new Promise((resolve) => setImmediate(resolve)); }
}
/** A promise with a flag that says whether it has resolved. */
function watch(promise) {
    const watched = { done: false };
    promise.then(() => { watched.done = true; });
    return watched;
}
const processesNamed = (text) => spawnSync('pgrep', ['-f', text], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean).length;

/**
 * A coordinator whose build the check starts and ends by hand. Its stamps are a set the check holds, its command a
 * stand-in whose lines say which action and which second try they are. A change counts as reported late for
 * `lateReportMs` after a build's end: none by default, so that a change made right after a build is one made outside it.
 */
function commandFor(name, extra = {}) {
    return {
        commandLine: `${name} build-for-testing`,
        commandLineFor: (action, skipPackageUpdates) => `${name} ${action}${skipPackageUpdates ? ' -skipPackageUpdates' : ''}`,
        scheme: name,
        stamp: `/stamp of ${name}`,
        ...extra
    };
}
function coordinator({ stamped = false, stamps = new Set(), lateReportMs = 0, reads = false, slowFirstLaunch = false, registeredLateMs = 3600000, selectionChecked, selectionCheckLimitMs } = {}) {
    const state = {
        stamps, busy: false, firstLaunch: true, command: commandFor('the build'), builds: [], looks: 0, log: [], during: undefined, readers: [],
        // With `slowFirstLaunch`, each first-launch check waits here until the check answers it.
        firstLaunches: [], unregistered: [], environment: { DEVELOPER_DIR: '/the/window/Xcode' }
    };
    if (stamped) { stamps.add(state.command.stamp); }
    const prepare = createPrepare({
        // With `reads`, each build's output goes through the reader the language support uses; `'failing'` gives one
        // that fails when it is asked for, `'failing at the end'` one that fails when told that the build has ended.
        output: reads ? () => {
            if (reads === 'failing') { throw new Error('no reader'); }
            const read = { reader: createDriverReader(), ended: 0, tries: 0 };
            state.readers.push(read);
            return {
                write: (bytes) => read.reader.write(bytes),
                // A second try begins: read on its own, as the language support's reader does.
                nextTry: () => {
                    read.tries += 1;
                    read.reader = createDriverReader();
                },
                ended: (outcome) => {
                    read.ended += 1;
                    read.outcome = outcome;
                    if (reads === 'failing at the end') { throw new Error('the reader failed'); }
                    return { errors: read.reader.errors, driverLines: read.reader.blocks.length };
                }
            };
        } : undefined,
        build: () => state.command,
        cwd: '/',
        busy: () => state.busy,
        firstLaunchComplete: slowFirstLaunch ? () => new Promise((resolve) => { state.firstLaunches.push(resolve); }) : async () => state.firstLaunch,
        lookAgain: () => { state.looks += 1; },
        log: (message) => state.log.push(message),
        stamps: { has: (file) => state.stamps.has(file), leave: (file) => { state.stamps.add(file); } },
        unregister: async (record) => { state.unregistered.push(record); },
        environment: () => state.environment,
        lateReportMs,
        // The second look at what a Mac build registered: long after every case but the ones about it.
        registeredLateMs,
        // The owner's word that the stored selection has been checked, where a case gives one, and how long a build waits for it.
        selectionChecked,
        selectionCheckLimitMs,
        run: (commandLine, cwd, signal, onOutput, environment) => new Promise((resolve) => {
            const build = {
                commandLine, environment,
                stopAsked: false,
                print: (text) => onOutput?.(Buffer.from(text)),
                // Ends by itself with an exit code.
                end: (exitCode = 0) => resolve({ exitCode, stopped: false }),
                // Its process is gone after a stop.
                gone: () => resolve({ exitCode: null, stopped: true })
            };
            signal.addEventListener('abort', () => { build.stopAsked = true; });
            state.builds.push(build);
            // What a build that changes the workspace does while it runs.
            state.during?.();
        })
    });
    return { state, prepare };
}

/** The owner's word that the stored selection has been checked, given or failed by hand; `asked` counts the times it was asked for. */
function word() {
    const given = { asked: 0 };
    given.promise = new Promise((resolve, reject) => { given.give = resolve; given.fail = reject; });
    given.ask = () => { given.asked += 1; return given.promise; };
    return given;
}

const DRIVER = (target) => `SwiftDriver ${target} normal arm64 com.apple.xcode.tools.swift.compiler (in target '${target}' from project 'MyApp')\n    cd /w\n    builtin-SwiftDriver -- /x/swiftc -module-name ${target}\n\n`;
const REFUSED_FOR_TESTING = 'xcodebuild: error: Failed to build project MyApp with scheme MyApp.: Scheme "MyApp" is not configured for testing.\n';
// A scheme with nothing in it for the action has no destination for it either: so xcodebuild says, in a second.
const NOTHING_TO_TEST = 'xcodebuild: error: Unable to find a destination matching the provided destination specifier:\n\t\t{ id:00000000-0000-0000-0000-000000000001 }\n';
// A simulator that is no longer there, after xcodebuild's own minute: "a device", where the line above says "a destination".
const NO_SUCH_DESTINATION = 'xcodebuild: error: Unable to find a device matching the provided destination specifier:\n\t\t{ id:00000000-0000-0000-0000-000000000000 }\n\tThe requested device could not be found because no available devices matched the request.\n';
const PACKAGES_UNRESOLVED = 'xcodebuild: error: Could not resolve package dependencies:\n  skipping cache due to an error: Couldn’t fetch updates from remote repositories\n';

async function checkCoordinator() {
    console.log('nothing built yet');
    {
        const { state, prepare } = coordinator();
        const first = watch(prepare.prepare());
        await ticks();
        const second = watch(prepare.prepare());
        await ticks();
        report(state.builds.length === 1 && !first.done && !second.done, 'the first request waits for a build, and one that arrives meanwhile waits for the same',
            `${state.builds.length} build(s)`);
        report(state.builds[0].commandLine === 'the build build-for-testing', 'that build is the one for testing, with the packages as they come', state.builds[0].commandLine);
        report(state.builds[0].environment?.DEVELOPER_DIR === '/the/window/Xcode', "it runs in the environment it is handed: the window's Xcode", JSON.stringify(state.builds[0].environment));
        state.builds[0].end();
        await ticks();
        report(first.done && second.done, 'both are answered when it ends');
        report(state.stamps.has(state.command.stamp), 'a build that succeeded leaves the stamp');
        report(state.looks === 0, 'and open files are not asked to look again: SourceKit-LSP reopens them after its own request');
        const third = watch(prepare.prepare());
        await ticks();
        report(third.done && state.builds.length === 1, 'a request with the output current is answered at once, with no build');
        report(prepare.requests === 3, 'every request is counted', `${prepare.requests}`);
        report(/background build started: nothing is built yet/.test(state.log.join('\n')) && /background build ended: exit 0 after/.test(state.log.join('\n')),
            'the log names the start with its reason and the end with the exit code');
        report(state.unregistered.length === 0, "nothing is taken out of the system's registry for a build that is not for the Mac");
    }
    {
        const { state, prepare } = coordinator();
        const waiting = watch(prepare.prepare());
        await ticks();
        state.builds[0].print(DRIVER('MyKit'));
        state.builds[0].end(65);
        await ticks();
        const next = watch(prepare.prepare());
        await ticks();
        report(waiting.done && next.done && state.builds.length === 1 && state.stamps.has(state.command.stamp),
            'a build that failed after it compiled something counts as completed and leaves the stamp: the next request builds nothing', `${state.builds.length} build(s)`);
    }
    {
        // A build that ends before anything is compiled: a project xcodebuild cannot load, say.
        const stamps = new Set();
        const { state, prepare } = coordinator({ stamps });
        const waiting = watch(prepare.prepare());
        await ticks();
        state.builds[0].print('MyApp.xcodeproj:1:1: error: Unable to open base configuration reference file\n');
        state.builds[0].end(65);
        await ticks();
        report(waiting.done && !stamps.has(state.command.stamp), 'a build that failed with nothing compiled answers the request at its end and leaves no stamp');
        const next = watch(prepare.prepare());
        await ticks();
        report(next.done && state.builds.length === 1, 'while nothing has changed since it began, the next request starts no build', `${state.builds.length} build(s)`);
        // A change: the build is tried again, but no request waits for it a second time in this window.
        prepare.changed();
        const afterChange = watch(prepare.prepare());
        await ticks();
        report(afterChange.done && state.builds.length === 2 && /background build started: nothing is built yet/.test(state.log[state.log.length - 1]),
            'after a change the next request is answered at once, and the build is tried again beside the reply', `${state.builds.length} build(s)`);
        const meanwhile = watch(prepare.prepare());
        await ticks();
        report(meanwhile.done && state.builds.length === 2, 'and so is a request while that build runs');
        state.builds[1].end(65);
        await ticks();
        report(state.looks === 1 && !stamps.has(state.command.stamp), 'when it has ended open files are asked to look again, and there is still no stamp', `${state.looks} look(s)`);
        // The next try compiles: from then on the stamp answers.
        prepare.changed();
        await prepare.prepare();
        await ticks();
        state.builds[2].print(DRIVER('MyApp'));
        state.builds[2].end(0);
        await ticks();
        report(state.builds.length === 3 && stamps.has(state.command.stamp), 'a later try that compiles leaves the stamp', `${state.builds.length} build(s)`);
        stamps.delete(state.command.stamp);
        // A later window: a coordinator started anew on the same folder.
        const later = coordinator({ stamps });
        const again = watch(later.prepare.prepare());
        await ticks();
        report(!again.done && later.state.builds.length === 1, 'a coordinator started anew on a folder without a stamp waits for a build again: no stamp, no answer at once');
        later.state.builds[0].end();
        await ticks();
        const window3 = coordinator({ stamps });
        const quick = watch(window3.prepare.prepare());
        await ticks();
        report(again.done && quick.done && window3.state.builds.length === 1, 'once a build has left the stamp, the next window answers at once and brings the output up to date beside the reply');
    }

    {
        // The workspace changes while a build that compiles nothing runs: the request is answered at that build's
        // end all the same, and does not go on to wait for the next one.
        const { state, prepare } = coordinator();
        const waiting = watch(prepare.prepare());
        await ticks();
        prepare.changed(true);
        state.builds[0].print(NO_SUCH_DESTINATION);
        state.builds[0].end(70);
        await ticks();
        report(waiting.done && state.builds.length === 2,
            "a change while such a build runs does not hold the request: it is answered at that build's end, and the build the change brings runs beside the reply", `${state.builds.length} build(s)`);
        const next = watch(prepare.prepare());
        await ticks();
        report(next.done && state.builds.length === 2, 'a request while that one runs is answered at once too', `${state.builds.length} build(s)`);
        state.builds[1].print(NO_SUCH_DESTINATION);
        state.builds[1].end(70);
        await ticks();
        const after = watch(prepare.prepare());
        await ticks();
        report(after.done && state.builds.length === 2, 'and with nothing changed since, no third build starts', `${state.builds.length} build(s)`);
    }

    console.log('an earlier build left its stamp');
    {
        const { state, prepare } = coordinator({ stamped: true });
        const first = watch(prepare.prepare());
        await ticks();
        report(first.done && state.builds.length === 1, 'a request is answered at once, and one build starts');
        const meanwhile = watch(prepare.prepare());
        await ticks();
        report(meanwhile.done && state.builds.length === 1 && state.looks === 0, 'so is every request while that build runs');
        state.builds[0].end();
        await ticks();
        report(state.looks === 1, 'open files are asked to look again when it ends', `${state.looks}`);
        const after = watch(prepare.prepare());
        await ticks();
        report(after.done && state.builds.length === 1, 'and the request that brings finds the output current');
        prepare.changed();
        const changed = watch(prepare.prepare());
        await ticks();
        report(changed.done && state.builds.length === 2, 'after a change the next request is answered at once and builds again', `${state.builds.length} build(s)`);
        state.builds[1].end();
        await ticks();
        report(state.looks === 2, 'with the files asked to look again at its end');
    }

    console.log("a build or test run of the user's");
    {
        const { state, prepare } = coordinator({ stamped: true });
        state.busy = true;
        const request = watch(prepare.prepare());
        await ticks();
        report(request.done && state.builds.length === 0, 'with a stamp, a request is answered at once and nothing is built beside it');
        prepare.userStarting();
        state.busy = false;
        prepare.userEnded();
        await ticks();
        report(state.builds.length === 1 && state.looks === 0, 'when it ends the owed build starts, and the files are not asked to look for the user\'s build alone',
            `${state.builds.length} build(s), ${state.looks} look(s)`);
        state.builds[0].end();
        await ticks();
        report(state.looks === 1, 'they look again when the owed build has ended');
        prepare.userStarting();
        prepare.userEnded();
        await ticks();
        report(state.builds.length === 1, "a build of the user's never makes the output older or newer: with nothing changed, nothing is owed after it", `${state.builds.length} build(s)`);
    }
    {
        const { state, prepare } = coordinator();
        state.busy = true;
        const request = watch(prepare.prepare());
        await ticks();
        report(!request.done && state.builds.length === 0, "without a stamp, a request waits while a build of the user's is under way, and nothing is built beside it");
        state.busy = false;
        prepare.userEnded();
        await ticks();
        report(!request.done && state.builds.length === 1, 'when that has ended the build starts, and the request goes on waiting for it', `${state.builds.length} build(s)`);
        state.builds[0].end();
        await ticks();
        report(request.done, 'and is answered at its end');
    }
    {
        const { state, prepare } = coordinator();
        const request = watch(prepare.prepare());
        await ticks();
        // The user's build starts while the first build runs.
        state.busy = true;
        const ready = watch(prepare.userStarting());
        await ticks();
        report(state.builds[0].stopAsked && !ready.done && !request.done, "a build of the user's stops the running one, and waits while its process is still there");
        state.builds[0].gone();
        await ticks();
        report(ready.done && !request.done && state.builds.length === 1, 'once it is gone the user may start; the request that waited for the build still waits, for nothing is built', `${state.builds.length} build(s)`);
        report(/background build stopped after [\d.]+ s: your build starts/.test(state.log.join('\n')), 'the log says why it was stopped');
        report(!state.stamps.has(state.command.stamp), 'a stopped build leaves no stamp');
        state.busy = false;
        prepare.userEnded();
        await ticks();
        report(!request.done && state.builds.length === 2, "after the user's build the editor's starts again", `${state.builds.length} build(s)`);
        state.builds[1].end();
        await ticks();
        report(request.done, 'and the request is answered when that one has run to its end');
    }
    {
        // Two things of the user's at once: a build ends while a test run still goes on.
        const { state, prepare } = coordinator({ stamped: true });
        state.busy = true;
        prepare.changed();
        prepare.userStarting();
        prepare.userEnded();
        await ticks();
        report(state.builds.length === 0, "while more of the user's is under way no owed build starts");
        state.busy = false;
        prepare.settle();
        await ticks();
        report(state.builds.length === 1, 'the look once that is over starts it');
        state.builds[0].end();
        await ticks();
        prepare.settle();
        await ticks();
        report(state.builds.length === 1 && state.looks === 1, 'with the output current nothing more is owed');
    }

    console.log('another selection');
    {
        const { state, prepare } = coordinator();
        const first = watch(prepare.prepare());
        await ticks();
        const other = commandFor('another scheme');
        // The selection alone: its owner counts no change for it.
        state.command = other;
        const second = watch(prepare.prepare());
        await ticks();
        report(state.builds[0].stopAsked && state.builds.length === 1 && !second.done, 'a build under way for another selection is stopped, not waited for');
        state.builds[0].gone();
        await ticks();
        report(state.builds.length === 2 && state.builds[1].commandLine === 'another scheme build-for-testing' && !second.done, "then the new selection's build runs, and the request waits for it",
            state.builds[1]?.commandLine);
        report(/background build stopped after [\d.]+ s: the selection changed/.test(state.log.join('\n')), 'the log says why the first was stopped');
        state.builds[1].end();
        await ticks();
        report(second.done && first.done && state.stamps.has(other.stamp) && !state.stamps.has('/stamp of the build'), 'the stamp is the one of the selection that was built');
    }

    console.log('a scheme that cannot be built for testing');
    {
        const { state, prepare } = coordinator();
        const request = watch(prepare.prepare());
        await ticks();
        state.builds[0].print(REFUSED_FOR_TESTING);
        state.builds[0].end(70);
        await ticks();
        report(state.builds.length === 2 && state.builds[1].commandLine === 'the build build' && !request.done, "refused by xcodebuild before anything was compiled, it is built by the Build button's action, and the request goes on waiting",
            state.builds[1]?.commandLine);
        report(state.log.some((line) => /cannot be built for testing/.test(line)), 'the log says so');
        state.builds[1].print(DRIVER('MyApp'));
        state.builds[1].end(0);
        await ticks();
        report(request.done && state.stamps.has(state.command.stamp), 'that build answers the request and leaves the stamp');
        prepare.changed();
        await prepare.prepare();
        await ticks();
        report(state.builds.length === 3 && state.builds[2].commandLine === 'the build build', 'the scheme keeps that action: its next build starts with it', state.builds[2]?.commandLine);
        state.builds[2].end();
        await ticks();
    }
    {
        const { state, prepare } = coordinator();
        const request = watch(prepare.prepare());
        await ticks();
        state.builds[0].print(REFUSED_FOR_TESTING);
        state.builds[0].end(70);
        await ticks();
        state.builds[1].print(REFUSED_FOR_TESTING.replace('is not configured for testing', 'is not configured for building'));
        state.builds[1].end(70);
        await ticks();
        report(request.done && state.builds.length === 2 && !state.stamps.has(state.command.stamp), 'refused for both actions: the request is answered, nothing more is run, and there is no stamp', `${state.builds.length} build(s)`);
        prepare.changed();
        const next = watch(prepare.prepare());
        await ticks();
        report(next.done && state.builds.length === 3 && state.builds[2].commandLine === 'the build build-for-testing', 'and nothing is remembered: after a change the build is tried for testing again, beside the reply', state.builds[2]?.commandLine);
        state.builds[2].end();
        await ticks();
    }
    {
        // A scheme with nothing to build for testing: xcodebuild finds no destination for that action.
        const { state, prepare } = coordinator();
        const request = watch(prepare.prepare());
        await ticks();
        state.builds[0].print(NOTHING_TO_TEST);
        state.builds[0].end(70);
        await ticks();
        report(state.builds.length === 2 && state.builds[1].commandLine === 'the build build' && !request.done,
            "a scheme with nothing to build for testing, for which xcodebuild finds no destination, is built by the Build button's action too", state.builds[1]?.commandLine);
        state.builds[1].print(DRIVER('MyApp'));
        state.builds[1].end(0);
        await ticks();
        report(request.done && state.stamps.has(state.command.stamp), 'and that build answers the request and leaves the stamp');
    }
    {
        // The same line for the Build button's action too: nothing that says the scheme could be built at all.
        const { state, prepare } = coordinator();
        const request = watch(prepare.prepare());
        await ticks();
        state.builds[0].print(NOTHING_TO_TEST);
        state.builds[0].end(70);
        await ticks();
        state.builds[1].print(NOTHING_TO_TEST);
        state.builds[1].end(70);
        await ticks();
        report(request.done && state.builds.length === 2 && !state.stamps.has(state.command.stamp),
            'refused by that line for both actions: the request is answered, nothing more is run, and there is no stamp', `${state.builds.length} build(s)`);
    }
    {
        // A simulator that is no longer there: exit 70 too, after xcodebuild's own minute, without the line about the scheme.
        const { state, prepare } = coordinator();
        const request = watch(prepare.prepare());
        await ticks();
        state.builds[0].print(NO_SUCH_DESTINATION);
        state.builds[0].end(70);
        await ticks();
        report(request.done && state.builds.length === 1 && !state.stamps.has(state.command.stamp), 'a destination that is not there is no such refusal: nothing more is run, and there is no stamp', `${state.builds.length} build(s)`);
        const same = watch(prepare.prepare());
        await ticks();
        report(same.done && state.builds.length === 1, 'while nothing has changed, the next request starts no build');
        // Another simulator is picked.
        state.command = commandFor('the build for another simulator', { scheme: 'the build' });
        const next = watch(prepare.prepare());
        await ticks();
        report(!next.done && state.builds.length === 2 && state.builds[1].commandLine === 'the build for another simulator build-for-testing',
            'a changed selection makes the next request wait for a build again, for testing', state.builds[1]?.commandLine);
        state.builds[1].end();
        await ticks();
    }

    console.log('packages that cannot be fetched');
    {
        const { state, prepare } = coordinator();
        const request = watch(prepare.prepare());
        await ticks();
        state.builds[0].print(PACKAGES_UNRESOLVED);
        state.builds[0].end(74);
        await ticks();
        report(state.builds.length === 2 && state.builds[1].commandLine === 'the build build-for-testing -skipPackageUpdates' && !request.done,
            'a build that ends before compiling because the packages could not be resolved runs once more without updating them', state.builds[1]?.commandLine);
        report(state.log.some((line) => /packages could not be fetched/.test(line)), 'the log says so');
        state.builds[1].end(0);
        await ticks();
        report(request.done && state.stamps.has(state.command.stamp), 'and that build answers the request and leaves the stamp');
    }
    {
        const { state, prepare } = coordinator();
        const request = watch(prepare.prepare());
        await ticks();
        state.builds[0].print(PACKAGES_UNRESOLVED);
        state.builds[0].end(74);
        await ticks();
        state.builds[1].print(PACKAGES_UNRESOLVED);
        state.builds[1].end(74);
        await ticks();
        report(request.done && state.builds.length === 2 && !state.stamps.has(state.command.stamp), 'unresolved the second time too: the request is answered, there is no third try and no stamp', `${state.builds.length} build(s)`);
        const next = watch(prepare.prepare());
        await ticks();
        report(next.done && state.builds.length === 2, 'and no build for the next request while nothing has changed');
    }
    {
        // Both second tries in one build: refused for testing, then the packages.
        const { state, prepare } = coordinator();
        const request = watch(prepare.prepare());
        await ticks();
        state.builds[0].print(REFUSED_FOR_TESTING);
        state.builds[0].end(70);
        await ticks();
        state.builds[1].print(PACKAGES_UNRESOLVED);
        state.builds[1].end(74);
        await ticks();
        report(state.builds.length === 3 && state.builds[2].commandLine === 'the build build -skipPackageUpdates', 'the two second tries follow one another where both apply', state.builds[2]?.commandLine);
        state.builds[2].end(0);
        await ticks();
        report(request.done && state.stamps.has(state.command.stamp), 'and the build that got through answers the request');
    }

    console.log('a build that changes the workspace each time it runs');
    {
        // What the editor's watcher reports is told as such: only that can be a build's own write.
        const { state, prepare } = coordinator({ stamped: true });
        state.during = () => prepare.changed(true);
        const ask = async () => { const request = watch(prepare.prepare()); await ticks(); return request.done; };
        await ask();
        state.builds[0].end();
        await ticks();
        await ask();
        report(state.builds.length === 2, 'a change that arrived while a build ran is followed by one more build', `${state.builds.length} build(s)`);
        state.builds[1].end();
        await ticks();
        const answered = await ask();
        report(answered && state.builds.length === 2, "the changes during that one are taken for the build's own: the next request builds nothing", `${state.builds.length} build(s)`);
        report(/taken for the build's own doing/.test(state.log.join('\n')), 'and the log says so');
        await ask();
        report(state.builds.length === 2, 'nor does the one after it');
        // Something else changes while no build runs.
        prepare.changed(true);
        await ask();
        report(state.builds.length === 3, 'a change while no build runs counts again', `${state.builds.length} build(s)`);
        state.builds[2].end();
        await ticks();
        await ask();
        state.builds[3]?.end();
        await ticks();
        await ask();
        report(state.builds.length === 4, 'and again gets two builds, no more', `${state.builds.length} build(s)`);
    }
    {
        // One change by the user while a build ran: the follow-up sees none and is simply current.
        const { state, prepare } = coordinator({ stamped: true });
        await prepare.prepare();
        // The request is answered before the owed build starts: the check before a start runs beside the reply.
        await ticks();
        prepare.changed(true);
        state.builds[0].end();
        await ticks();
        await prepare.prepare();
        await ticks();
        state.builds[1].end();
        await ticks();
        const request = watch(prepare.prepare());
        await ticks();
        report(request.done && state.builds.length === 2 && !/own doing/.test(state.log.join('\n')), 'a change made once while a build ran is built once more and nothing is taken for the build\'s doing');
    }
    {
        // Another model or another selection is no file a build wrote: it is never taken for a build's doing.
        const { state, prepare } = coordinator({ stamped: true });
        state.during = () => prepare.changed(true);
        const ask = async () => { const request = watch(prepare.prepare()); await ticks(); return request.done; };
        await ask();
        state.builds[0].end();
        await ticks();
        // The follow-up build: a file changes while it runs, and so does the model.
        state.during = () => { prepare.changed(true); prepare.changed(); };
        await ask();
        state.builds[1].end();
        await ticks();
        state.during = undefined;
        await ask();
        report(state.builds.length === 3 && !/own doing/.test(state.log.join('\n')), 'a changed model while a follow-up build runs is built, whatever files changed beside it', `${state.builds.length} build(s)`);
    }

    console.log('a change the editor reports after the build has ended');
    {
        // The editor's watcher reports a write about 150 ms late, so a short build that writes can be over first.
        const { state, prepare } = coordinator({ stamped: true, lateReportMs: 150 });
        const ask = async () => { const request = watch(prepare.prepare()); await ticks(); return request.done; };
        await ask();
        state.builds[0].end();
        await ticks();
        prepare.changed(true);
        await ask();
        report(state.builds.length === 2, 'reported just after a build ended, it gets one more build, as one made while the build ran', `${state.builds.length} build(s)`);
        state.builds[1].end();
        await ticks();
        prepare.changed(true);
        const answered = await ask();
        report(answered && state.builds.length === 2, "reported just after that one, it is taken for the build's own: no third build", `${state.builds.length} build(s)`);
        prepare.changed(true);
        await ask();
        report(state.builds.length === 2, 'nor for another report in the same moment');
        // A changed model in that same moment is no late report of a write.
        prepare.changed();
        await ask();
        report(state.builds.length === 3, 'a changed model in that moment is built all the same', `${state.builds.length} build(s)`);
        state.builds[2].end();
        await ticks();
        await sleep(200);
        prepare.changed(true);
        await ask();
        report(state.builds.length === 4, 'a file change that comes later is one made outside a build, and is built', `${state.builds.length} build(s)`);
        state.builds[3].end();
        await ticks();
        prepare.changed(true);
        await ask();
        state.builds[4]?.end();
        await ticks();
        prepare.changed(true);
        await ask();
        report(state.builds.length === 5, 'and a build that keeps writing after it again gets two builds, no more', `${state.builds.length} build(s)`);
    }

    console.log('no build to run');
    {
        const { state, prepare } = coordinator();
        state.command = undefined;
        const request = watch(prepare.prepare());
        await ticks();
        report(request.done && state.builds.length === 0, 'with no build to run (nothing selected) a request is answered at once');
        prepare.userEnded();
        await ticks();
        report(state.builds.length === 0 && state.looks === 0, "and a build of the user's asks nothing of the files, with nothing owed");
    }
    {
        const { state, prepare } = coordinator();
        state.firstLaunch = false;
        const request = watch(prepare.prepare());
        await ticks();
        report(request.done && state.builds.length === 0, "while Xcode's first launch is pending a request is answered at once without a build");
        prepare.changed();
        prepare.settle();
        await ticks();
        report(state.builds.length === 0, 'and nothing owed is built');
    }
    {
        const { state, prepare } = coordinator({ stamped: true, slowFirstLaunch: true });
        const request = watch(prepare.prepare());
        await ticks();
        report(request.done && state.firstLaunches.length === 1 && state.builds.length === 0, 'with a stamp, a request does not wait for a first-launch check that takes long');
        state.firstLaunches[0](true);
        await ticks();
        report(state.builds.length === 1, 'and the owed build starts after that check', `${state.builds.length} build(s)`);
    }
    {
        const { state, prepare } = coordinator({ stamped: true });
        const first = watch(prepare.prepare());
        const second = watch(prepare.prepare());
        await ticks();
        report(first.done && second.done && state.builds.length === 1, 'two requests answered in one moment start one owed build, not two', `${state.builds.length} build(s)`);
    }
    {
        const { state, prepare } = coordinator({ stamped: true, slowFirstLaunch: true });
        await prepare.prepare();
        await ticks();
        state.busy = true;
        state.firstLaunches[0](true);
        await ticks();
        report(state.builds.length === 0, "a build of the user's that begins while that check is open keeps the owed build from starting");
    }
    {
        const { state, prepare } = coordinator({ stamped: true, slowFirstLaunch: true });
        await prepare.prepare();
        await ticks();
        state.command = commandFor('the build for another destination');
        state.firstLaunches[0](true);
        await ticks();
        report(state.builds.length === 0 && state.firstLaunches.length === 2, 'a selection that changed while that check was open starts no build for the one before: the check is asked again, for the new one',
            `${state.builds.length} build(s), ${state.firstLaunches.length} check(s)`);
        state.firstLaunches[1](true);
        await ticks();
        report(state.builds.length === 1 && state.builds[0].commandLine === 'the build for another destination build-for-testing', 'and the build that was owed runs for the selection as it then is',
            state.builds.map((build) => build.commandLine).join(' | '));
        state.builds[0].end();
        await ticks();
        report(state.looks === 1 && prepare.current, 'after which open files are asked to look again, once', `${state.looks} look(s)`);
    }
    {
        const { state, prepare } = coordinator({ slowFirstLaunch: true });
        const request = watch(prepare.prepare());
        await ticks();
        state.command = commandFor('the build for another simulator', { scheme: 'the build' });
        state.firstLaunches[0](true);
        await ticks();
        report(!request.done && state.builds.length === 0 && state.firstLaunches.length === 2, 'without a stamp, a request whose check ends to find the selection changed is not answered with nothing built',
            `${request.done ? 'answered' : 'waiting'}, ${state.builds.length} build(s), ${state.firstLaunches.length} check(s)`);
        state.firstLaunches[1](true);
        await ticks();
        report(!request.done && state.builds.length === 1 && state.builds[0].commandLine === 'the build for another simulator build-for-testing', "it waits for the new selection's build, and none was started for the one before",
            state.builds.map((build) => build.commandLine).join(' | '));
        state.builds[0].end();
        await ticks();
        report(request.done && state.builds.length === 1, 'which answers it');
    }
    {
        const { state, prepare } = coordinator({ slowFirstLaunch: true });
        const request = watch(prepare.prepare());
        await ticks();
        report(!request.done && state.builds.length === 0, 'without a stamp, a request waits for the first-launch check');
        state.firstLaunches[0](true);
        await ticks();
        report(!request.done && state.builds.length === 1, 'and then for the build');
        state.builds[0].end();
        await ticks();
        report(request.done, 'which answers it');
    }

    console.log('what a build prints');
    {
        const { state, prepare } = coordinator({ reads: true });
        prepare.prepare();
        await ticks();
        state.builds[0].print(`${DRIVER('MyApp')}/w/A.swift:3:9: error: cannot find 'missing' in scope\n    let x = missing\n`);
        state.builds[0].print('/w/B.swift:1:1: error: second\nerror: third\nerror: fourth\n** BUILD FAILED **\n');
        state.builds[0].end(65);
        await ticks();
        const line = state.log.find((entry) => /background build ended/.test(entry)) || '';
        report(/ended: exit 65 after [\d.]+ s: \/w\/A\.swift:3:9: error: cannot find 'missing' in scope \| \/w\/B\.swift:1:1: error: second \| error: third$/.test(line),
            "a failed build's log line names the first lines of its output that name an error, three at most", line);
        report(state.readers.length === 1 && state.readers[0].ended === 1 && state.readers[0].reader.blocks.length === 1,
            'the build prints into a reader of its own, which is told once that the build has ended');
    }
    {
        const { state, prepare } = coordinator({ reads: true });
        prepare.prepare();
        await ticks();
        state.builds[0].print('warning: this line says error: in passing\n');
        state.builds[0].end(0);
        await ticks();
        const line = state.log.find((entry) => /background build ended/.test(entry)) || '';
        report(/ended: exit 0 after [\d.]+ s$/.test(line), 'a build that ends well names none', line);
    }
    {
        const { state, prepare } = coordinator({ reads: true, stamped: true });
        prepare.prepare();
        await ticks();
        state.builds[0].print(DRIVER('MyKit'));
        state.builds[0].print(DRIVER('MyApp').slice(0, 120));
        const started = prepare.userStarting();
        state.builds[0].gone();
        await started;
        await ticks();
        const line = state.log.find((entry) => /background build stopped/.test(entry)) || '';
        report(/stopped after [\d.]+ s: your build starts; 1 driver line\(s\) read$/.test(line) && state.readers[0].ended === 1,
            "a stopped build's log line counts the driver lines it had printed whole", line);
        prepare.userEnded();
        await ticks();
    }
    {
        // A line cut in two by the pipe, and one that only looks like a compiler's.
        const { state, prepare } = coordinator();
        const request = watch(prepare.prepare());
        await ticks();
        state.builds[0].print('note: SwiftDriver is mentioned here\nSwiftDr');
        state.builds[0].print("iver MyKit normal arm64 com.apple.xcode.tools.swift.compiler (in target 'MyKit' from project 'MyApp')\n");
        state.builds[0].end(65);
        await ticks();
        report(request.done && state.stamps.has(state.command.stamp), 'the coordinator reads the output itself for whether a compiler ran, also across the pieces it arrives in');
    }
    for (const [reads, label] of [
        ['failing', 'a reader that cannot be made keeps no build from running: the request is answered at its end and the next one builds nothing'],
        ['failing at the end', 'nor does one that fails when the build has ended']
    ]) {
        const { state, prepare } = coordinator({ reads });
        const waiting = watch(prepare.prepare());
        await ticks();
        const ran = state.builds.length;
        state.builds[0]?.print('a line\n');
        state.builds[0]?.end(0);
        await ticks();
        const next = watch(prepare.prepare());
        await ticks();
        report(ran === 1 && waiting.done && next.done && state.builds.length === 1 && /ended: exit 0 after [\d.]+ s$/.test(state.log.find((entry) => /background build ended/.test(entry)) || ''),
            label, `${state.builds.length} build(s)`);
    }

    console.log('the Mac');
    {
        const { state, prepare } = coordinator();
        state.command = commandFor('the build', { registeredApps: '/folder/registered-launchservices.txt' });
        const request = watch(prepare.prepare());
        await ticks();
        report(state.unregistered.length === 0, 'nothing is taken out of the registry while the build runs');
        state.builds[0].end();
        await ticks();
        report(request.done && state.unregistered.join() === '/folder/registered-launchservices.txt', "after a build for the Mac, what its record names is taken out of the system's registry", state.unregistered.join());
        prepare.changed();
        await prepare.prepare();
        await ticks();
        const started = prepare.userStarting();
        state.builds[1].gone();
        await started;
        report(state.unregistered.length === 2, 'and after one that was stopped as well', `${state.unregistered.length}`);
        prepare.userEnded();
        await ticks();
    }
    {
        // The system can finish registering an app after the build has exited: what is taken out is taken out once more a little later.
        const { state, prepare } = coordinator({ registeredLateMs: 30 });
        state.command = commandFor('the build', { registeredApps: '/folder/registered-launchservices.txt' });
        const request = watch(prepare.prepare());
        await ticks();
        state.builds[0].end();
        await ticks();
        report(request.done && state.unregistered.length === 1, 'the request is answered once the apps are taken out the first time', `${state.unregistered.length}`);
        await new Promise((resolve) => setTimeout(resolve, 80));
        report(state.unregistered.length === 2 && state.unregistered[1] === '/folder/registered-launchservices.txt', 'a little later they are taken out once more', `${state.unregistered.length}`);
        await new Promise((resolve) => setTimeout(resolve, 80));
        report(state.unregistered.length === 2, 'and no third time');
    }
    {
        // A stop before that second look: it is taken then, and no timer is left behind.
        const { state, prepare } = coordinator({ registeredLateMs: 60000 });
        state.command = commandFor('the build', { registeredApps: '/folder/registered-launchservices.txt' });
        const request = watch(prepare.prepare());
        await ticks();
        state.builds[0].end();
        await ticks();
        report(request.done && state.unregistered.length === 1, 'with the second look still to come', `${state.unregistered.length}`);
        await prepare.dispose();
        report(state.unregistered.length === 2, 'a coordinator that is disposed takes it then', `${state.unregistered.length}`);
    }

    console.log('the end');
    {
        const { state, prepare } = coordinator();
        const waiting = watch(prepare.prepare());
        await ticks();
        const disposed = watch(prepare.dispose());
        await ticks();
        report(state.builds[0].stopAsked && !disposed.done, 'dispose stops the build and waits while its process is still there');
        state.builds[0].gone();
        await ticks();
        report(disposed.done && waiting.done, 'it resolves once the build is gone, and the request that waited is answered');
        const later = watch(prepare.prepare());
        prepare.changed();
        prepare.settle();
        prepare.userEnded();
        await ticks();
        report(later.done && state.builds.length === 1 && state.looks === 0, 'afterwards requests are answered at once and nothing is built or asked');
    }
    {
        const { state, prepare } = coordinator();
        state.busy = true;
        const waiting = watch(prepare.prepare());
        await ticks();
        await prepare.dispose();
        await ticks();
        report(waiting.done && state.builds.length === 0, "a request that waited for a build of the user's to end is answered when the coordinator is disposed");
    }

    console.log('two commands: the selected scheme and one for the file in front');
    {
        const { state, prepare } = coordinator();
        const selected = commandFor('the build');
        const forFront = commandFor('the build of another scheme', { scheme: 'another scheme' });
        const request = watch(prepare.prepare());
        await ticks();
        report(prepare.building && state.builds.length === 1, 'while a build runs the coordinator says so');
        state.builds[0].end();
        await ticks();
        report(request.done && !prepare.building, 'and not once it has ended');
        state.command = forFront;
        prepare.settle();
        await ticks();
        report(state.builds.length === 2 && state.builds[1].commandLine === forFront.commandLine, 'the other command, settled, gets its build', `${state.builds.length} build(s)`);
        state.builds[1].end();
        await ticks();
        state.command = selected;
        prepare.settle();
        await ticks();
        state.command = forFront;
        prepare.settle();
        await ticks();
        report(state.builds.length === 2 && prepare.current, 'going from one command to the other and back with nothing changed builds nothing', `${state.builds.length} build(s)`);
        prepare.changed();
        prepare.settle();
        await ticks();
        report(state.builds.length === 3 && state.builds[2].commandLine === forFront.commandLine, 'after a change the command a build would run now is built', state.builds[2]?.commandLine);
        state.builds[2].end();
        await ticks();
        state.command = selected;
        prepare.settle();
        await ticks();
        report(state.builds.length === 4 && state.builds[3].commandLine === selected.commandLine, 'and the other when it is the command again, once', `${state.builds.length} build(s)`);
        state.builds[3].end();
        await ticks();
        prepare.settle();
        await ticks();
        report(state.builds.length === 4 && prepare.current, 'after which nothing more is built');
    }
    {
        // A build completes after the command changed, with no request in between: the build owed to the new one follows.
        const { state, prepare } = coordinator({ stamped: true });
        const forFront = commandFor('the build of another scheme', { scheme: 'another scheme', stamp: '/stamp of another scheme' });
        state.stamps.add(forFront.stamp);
        await prepare.prepare();
        await ticks();
        report(state.builds.length === 1, 'an owed build runs');
        state.command = forFront;
        state.builds[0].end();
        await ticks();
        report(state.builds.length === 2 && state.builds[1].commandLine === forFront.commandLine && state.looks === 1,
            'a build that completes after the command changed, with no request between, is followed by the build owed to the new command', `${state.builds.length} build(s), ${state.looks} look(s)`);
        state.builds[1].end();
        await ticks();
        report(state.looks === 2 && prepare.current, 'whose end asks open files to look again, as after every owed build', `${state.looks} look(s)`);
    }
    {
        // A stopped build owes nothing at its end: whatever stopped it takes over.
        const { state, prepare } = coordinator();
        const forFront = commandFor('the build of another scheme', { scheme: 'another scheme' });
        const first = watch(prepare.prepare());
        await ticks();
        state.builds[0].end();
        await ticks();
        state.command = forFront;
        const second = watch(prepare.prepare());
        await ticks();
        state.command = commandFor('the build');
        const third = watch(prepare.prepare());
        await ticks();
        report(first.done && state.builds[1].stopAsked, "a request for the command a build would run now stops a build under way for another command, as before");
        state.builds[1].gone();
        await ticks();
        report(third.done && second.done && state.builds.length === 3 && state.builds[2].commandLine === 'the build build-for-testing' && state.builds.every((build) => build.commandLine !== 'the build of another scheme build-for-testing' || build.stopAsked),
            "the stopped build owes nothing at its end: the request that stopped it starts the one build that follows", state.builds.map((build) => build.commandLine).join(' | '));
        state.builds[2].end();
        await ticks();
    }
    {
        // A change reported just after a follow-up build moves that build's command's count, and no other's.
        const { state, prepare } = coordinator({ lateReportMs: 1000 });
        const selected = commandFor('the build');
        const forFront = commandFor('the build of another scheme', { scheme: 'another scheme' });
        state.command = forFront;
        const first = watch(prepare.prepare());
        await ticks();
        state.builds[0].end();
        await ticks();
        state.command = selected;
        prepare.settle();
        await ticks();
        // A file saved while the selected command's first build runs: that build is no follow-up (the other command's completed before it).
        prepare.changed(true);
        state.builds[1].end();
        await ticks();
        prepare.settle();
        await ticks();
        report(first.done && state.builds.length === 3 && state.builds[2].commandLine === selected.commandLine,
            "a file saved while the selected command's build ran brings one more build of it, its follow-up", `${state.builds.length} build(s)`);
        state.builds[2].end();
        await ticks();
        // Reported just after the follow-up ended: taken for that build's own doing, for its command alone.
        prepare.changed(true);
        report(prepare.current && state.builds.length === 3, "a change reported just after that follow-up is taken for its own doing: the selected command's output is current", `${state.builds.length} build(s)`);
        state.command = forFront;
        report(!prepare.current, "while the other command's output is older than those changes");
    }

    console.log('the stored selection is checked before the first build');
    {
        const checked = word();
        const { state, prepare } = coordinator({ selectionChecked: checked.ask });
        const request = watch(prepare.prepare());
        await ticks();
        report(!request.done && state.builds.length === 0 && checked.asked === 1, "without a stamp, a request waits for its owner's word that the stored selection has been checked, and no build starts",
            `${request.done ? 'answered' : 'waiting'}, ${state.builds.length} build(s), asked ${checked.asked} time(s)`);
        checked.give();
        await ticks();
        report(!request.done && state.builds.length === 1, 'the build starts when the word comes');
        state.builds[0].end();
        await ticks();
        report(request.done, 'and answers the request');
        prepare.changed();
        const next = watch(prepare.prepare());
        await ticks();
        report(next.done && state.builds.length === 2 && checked.asked === 1, 'the word is asked for once: a later build does not ask again', `asked ${checked.asked} time(s)`);
        state.builds[1].end();
        await ticks();
    }
    {
        const checked = word();
        const { state, prepare } = coordinator({ stamped: true, selectionChecked: checked.ask });
        const request = watch(prepare.prepare());
        await ticks();
        report(request.done && state.builds.length === 0, 'with a stamp the request is answered at once, and the owed build waits for the word', `${state.builds.length} build(s)`);
        checked.give();
        await ticks();
        report(state.builds.length === 1, 'and starts when it comes');
        state.builds[0].end();
        await ticks();
    }
    {
        const checked = word();
        const { state, prepare } = coordinator({ selectionChecked: checked.ask });
        const request = watch(prepare.prepare());
        await ticks();
        checked.fail(new Error('the simulators could not be listed'));
        await ticks();
        report(!request.done && state.builds.length === 1, 'a word that comes with a failure lets the build start all the same', `${state.builds.length} build(s)`);
        state.builds[0].end();
        await ticks();
    }
    {
        const { state, prepare } = coordinator({ selectionChecked: () => { throw new Error('no word'); } });
        const request = watch(prepare.prepare());
        await ticks();
        report(!request.done && state.builds.length === 1, 'and so does a word that cannot be asked for', `${state.builds.length} build(s)`);
        state.builds[0].end();
        await ticks();
    }
    {
        // A listing that never answers: the limit, set short for the case.
        const never = word();
        const { state, prepare } = coordinator({ selectionChecked: never.ask, selectionCheckLimitMs: 40 });
        const request = watch(prepare.prepare());
        await ticks();
        report(!request.done && state.builds.length === 0, 'a word that never comes holds the first build back for a while', `${state.builds.length} build(s)`);
        await sleep(120);
        await ticks();
        report(!request.done && state.builds.length === 1, 'and the build starts once the limit has passed', `${state.builds.length} build(s)`);
        state.builds[0].end();
        await ticks();
        prepare.changed();
        const next = watch(prepare.prepare());
        await ticks();
        report(request.done && next.done && state.builds.length === 2 && never.asked === 1, 'after which no build waits for it again', `${state.builds.length} build(s), asked ${never.asked} time(s)`);
        state.builds[1].end();
        await ticks();
    }
    {
        const never = word();
        const { state, prepare } = coordinator({ stamped: true, selectionChecked: never.ask, selectionCheckLimitMs: 40 });
        const request = watch(prepare.prepare());
        await ticks();
        report(request.done && state.builds.length === 0, 'with a stamp and a word that never comes the request is answered at once', `${state.builds.length} build(s)`);
        await sleep(120);
        await ticks();
        report(state.builds.length === 1, 'and the owed build starts once the limit has passed', `${state.builds.length} build(s)`);
        state.builds[0].end();
        await ticks();
    }
    {
        const never = word();
        const { state, prepare } = coordinator({ selectionChecked: never.ask });
        const request = watch(prepare.prepare());
        await ticks();
        await prepare.dispose();
        await ticks();
        report(request.done && state.builds.length === 0, 'a request that waits for the word is answered when the coordinator is disposed, with no build', `${request.done ? 'answered' : 'waiting'}, ${state.builds.length} build(s)`);
    }
    {
        // The stored simulator is gone, nothing is built: SourceKit-LSP asks before the check has stored another.
        const checked = word();
        const { state, prepare } = coordinator({ selectionChecked: checked.ask });
        const request = watch(prepare.prepare());
        await ticks();
        state.command = commandFor('the build for the simulator that is there', { scheme: 'the build' });
        checked.give();
        await ticks();
        report(!request.done && state.builds.length === 1 && state.builds[0].commandLine === 'the build for the simulator that is there build-for-testing',
            'a selection the check replaced is the one the first build is for: none starts for the one before', state.builds.map((build) => build.commandLine).join(' | '));
        state.builds[0].end();
        await ticks();
        report(request.done && state.builds.length === 1 && prepare.current, 'and the request is answered at the end of that one build', `${state.builds.length} build(s)`);
    }
    {
        // The same with a stamp, which a scheme's builds for two simulators share.
        const checked = word();
        const { state, prepare } = coordinator({ stamped: true, selectionChecked: checked.ask });
        const request = watch(prepare.prepare());
        await ticks();
        state.command = commandFor('the build for the simulator that is there', { scheme: 'the build', stamp: '/stamp of the build' });
        checked.give();
        await ticks();
        report(request.done && state.builds.length === 1 && state.builds[0].commandLine === 'the build for the simulator that is there build-for-testing',
            'with a stamp the request is answered at once, and the one owed build is for the selection the check stored', state.builds.map((build) => build.commandLine).join(' | '));
        state.builds[0].end();
        await ticks();
        prepare.settle();
        await ticks();
        report(state.builds.length === 1 && state.looks === 1 && prepare.current, 'after it open files are asked to look again once, and nothing more is built', `${state.builds.length} build(s), ${state.looks} look(s)`);
    }

    console.log('the output is current for the command it was built by');
    {
        const { state, prepare } = coordinator();
        const first = commandFor('the build');
        const other = commandFor('the build for another simulator', { scheme: 'the build' });
        const request = watch(prepare.prepare());
        await ticks();
        state.builds[0].end();
        await ticks();
        report(request.done && prepare.current, 'after a build that completed the output is current');
        state.command = other;
        report(!prepare.current, 'another command makes it not current, with no change counted');
        state.command = first;
        const back = watch(prepare.prepare());
        await ticks();
        report(prepare.current && back.done && state.builds.length === 1, 'the first command again, with no build started for the other between, finds it current', `${state.builds.length} build(s)`);
        state.command = other;
        const forOther = watch(prepare.prepare());
        await ticks();
        report(!forOther.done && state.builds.length === 2 && state.builds[1].commandLine === other.commandLine, "a request for the other command waits for that command's build", state.builds[1]?.commandLine);
        state.builds[1].end();
        await ticks();
        report(forOther.done && prepare.current, 'which makes the output current for it');
        state.command = first;
        report(prepare.current, "and the first command's output is current still: each command keeps how new its output is");
        prepare.changed();
        state.command = other;
        report(!prepare.current, 'a change makes it not current for the other');
        state.command = first;
        report(!prepare.current, 'nor for the first');
        state.command = commandFor('a command that never built');
        report(!prepare.current, 'and a command that never completed a build never finds it current, whatever was built');
    }
    {
        const { state, prepare } = coordinator();
        const first = commandFor('the build');
        const other = commandFor('the build for the Mac');
        const request = watch(prepare.prepare());
        await ticks();
        state.builds[0].end();
        await ticks();
        state.command = other;
        const forOther = watch(prepare.prepare());
        await ticks();
        // The selection comes back while the other's build runs.
        state.command = first;
        const back = watch(prepare.prepare());
        await ticks();
        report(request.done && state.builds.length === 2 && state.builds[1].stopAsked, 'a build for another command that still runs when the selection comes back is stopped', `${state.builds.length} build(s)`);
        state.builds[1].gone();
        await ticks();
        report(back.done && forOther.done && state.builds.length === 3 && state.builds[2].commandLine === first.commandLine,
            'a build started for the other and stopped leaves the output current for neither: one build follows for the first', state.builds.map((build) => build.commandLine).join(' | '));
        state.builds[2].end();
        await ticks();
        report(prepare.current && state.builds.length === 3, 'which makes it current again');
    }
    {
        const { state, prepare } = coordinator();
        const other = commandFor('the build for another simulator', { scheme: 'the build' });
        const request = watch(prepare.prepare());
        await ticks();
        state.builds[0].end();
        await ticks();
        state.command = other;
        const forOther = watch(prepare.prepare());
        await ticks();
        // A file saved while the new command's first build runs.
        prepare.changed(true);
        state.builds[1].end();
        await ticks();
        report(request.done && forOther.done && state.builds.length === 3 && !/taken for the build's own doing/.test(state.log.join('\n')),
            "a change counted while a build by the new command runs is not taken for that build's own doing: it is no follow-up of the old command's", `${state.builds.length} build(s)`);
        state.builds[2].end();
        await ticks();
        report(prepare.current && state.builds.length === 3, 'and the build after it makes the output current');
    }
}

/** The decision of which scheme the editor builds for the file in front (src/buildServer/frontScheme.ts), with a listing the check stands in for. */
function frontFixture({ files = new Map(), dependencies = new Map(), holdAbort = false } = {}) {
    const state = { calls: [], learnt: [], log: [], mayList: true, abandoned: 0 };
    const front = createFrontScheme({
        list: (scheme, action, signal) => new Promise((resolve) => {
            const call = { scheme, action, aborted: false, answer: (run) => resolve(run) };
            // With `holdAbort` a stopped listing's process stays until the check answers for it.
            signal.addEventListener('abort', () => {
                call.aborted = true;
                if (!holdAbort) {
                    resolve({ exitCode: null, output: '', stopped: true });
                }
            });
            state.calls.push(call);
        }),
        mayList: () => state.mayList,
        schemeFiles: () => files,
        dependencies: () => dependencies,
        learnt: (scheme) => state.learnt.push(scheme),
        abandoned: () => { state.abandoned += 1; },
        log: (message) => state.log.push(message)
    });
    const asked = () => state.calls.map((call) => `${call.scheme} ${call.action}`);
    return { state, front, asked };
}
const listingOf = (targets) => ({ exitCode: 0, output: JSON.stringify(targets.map((target) => ({ target, action: 'build-for-testing', buildSettings: { TARGET_NAME: target } }))), stopped: false });
const nothingListed = (exitCode) => ({ exitCode, output: '', stopped: false });

async function checkFrontScheme() {
    console.log('the scheme for the file in front');
    const dependencies = new Map([['Main', ['Kit']], ['Tests', ['Main', 'Kit', 'Support']], ['Kit', []], ['Support', []], ['Far', ['FarKit']], ['FarKit', []], ['Mac', []], ['Probe', []]]);
    {
        const { state, front, asked } = frontFixture({ dependencies, files: new Map([['Elsewhere', new Set(['FarKit'])], ['Archive', new Set(['Probe'])]]) });
        report(front.schemeFor('Far', 'Main') === undefined && same(asked(), ['Main build-for-testing']) && front.selectedTargets('Main') === undefined,
            "while the selected scheme's targets are not known the selected scheme stays, and its listing is asked", asked().join(' | '));
        report(front.listing === true && front.schemeFor('Far', 'Main') === undefined && state.calls.length === 1, 'one listing at a time');
        let idled = false;
        void front.idle().then(() => { idled = true; });
        state.calls[0].answer(listingOf(['Tests', 'Main']));
        await ticks();
        report(idled && !front.listing && same([...front.selectedTargets('Main')].sort(), ['Kit', 'Main', 'Support', 'Tests']) && same(state.learnt, ['Main']),
            'its answer comes with the end of the listing: the targets it lists and what they depend on in the graph', [...(front.selectedTargets('Main') || [])].sort().join(', '));
        report(front.schemeFor('Kit', 'Main') === undefined && state.calls.length === 1, "a target the selected scheme builds, also as a dependency, asks for none and asks nothing");
        report(front.schemeFor('Far', 'Main') === undefined && same(asked().slice(1), ['Far build-for-testing']), 'a target outside: the scheme of its name is asked about, the selected scheme meanwhile', asked().join(' | '));
        state.calls[1].answer(listingOf(['Far']));
        await ticks();
        report(front.schemeFor('Far', 'Main') === 'Far' && state.calls.length === 2, 'once it lists the target, it is the scheme for that target, asked once');
        // A target only a target of another scheme depends on: a scheme whose file names it, listing a target that depends on it.
        report(front.schemeFor('FarKit', 'Main') === undefined && asked()[2] === 'FarKit build-for-testing', 'a target whose name is no scheme: that is asked first');
        state.calls[2].answer(nothingListed(65));
        await ticks();
        report(front.schemeFor('FarKit', 'Main') === undefined && asked()[3] === 'FarKit build', 'a scheme that lists nothing for testing is asked for the Build action', asked().join(' | '));
        state.calls[3].answer(nothingListed(65));
        await ticks();
        report(front.schemeFor('FarKit', 'Main') === undefined && asked()[4] === 'Elsewhere build-for-testing', 'one that lists nothing for either is passed by: the next is a scheme whose file names the target', asked().join(' | '));
        state.calls[4].answer(listingOf(['Far']));
        await ticks();
        report(front.schemeFor('FarKit', 'Main') === 'Elsewhere' && state.calls.length === 5, 'a scheme that lists a target depending on it counts');
        // A scheme refused for both actions (a file that names the target for archiving alone).
        report(front.schemeFor('Probe', 'Main') === undefined && asked()[5] === 'Probe build-for-testing', 'another target outside');
        state.calls[5].answer(nothingListed(65));
        await ticks();
        front.schemeFor('Probe', 'Main');
        state.calls[6].answer(nothingListed(65));
        await ticks();
        front.schemeFor('Probe', 'Main');
        state.calls[7].answer(nothingListed(64));
        await ticks();
        front.schemeFor('Probe', 'Main');
        state.calls[8].answer(nothingListed(64));
        await ticks();
        const decided = front.schemeFor('Probe', 'Main');
        const none = state.log.filter((line) => /no scheme builds Probe/.test(line));
        report(decided === undefined && none.length === 1 && state.calls.length === 9, 'with none found, the target is named once, and nothing more is asked', `${none.length} line(s), ${state.calls.length} listing(s)`);
        front.schemeFor('Probe', 'Main');
        report(state.log.filter((line) => /no scheme builds Probe/.test(line)).length === 1, 'and not named again however often it is looked at');
        // A scheme that built well and left no lines for the target.
        front.dropped('Far', 'Far');
        report(front.schemeFor('Far', 'Main') === undefined && state.log.some((line) => /Far built and left no lines for Far/.test(line)), 'a scheme that built and left no lines for its target is not taken for it again');
        // What is known is asked anew after a change: the old answers decide meanwhile.
        front.askAnew();
        report(front.schemeFor('FarKit', 'Main') === 'Elsewhere' && same(asked().slice(9), ['Main build-for-testing']) && same([...front.selectedTargets('Main')].sort(), ['Kit', 'Main', 'Support', 'Tests']),
            'after a change everything is asked anew, and until the new answer has come the old ones decide', asked().slice(9).join(' | '));
        state.calls[9].answer(listingOf(['Tests', 'Main', 'Far']));
        await ticks();
        report(front.schemeFor('FarKit', 'Main') === undefined && front.selectedTargets('Main').has('FarKit'), "the new answer replaces the old: a target the selected scheme now builds asks for none");
        report(front.schemeFor('Probe', 'Main') === undefined && asked()[10] === 'Probe build-for-testing', 'a scheme that listed nothing is asked again too', asked()[10]);
        const learntBefore = state.learnt.length;
        front.forget();
        state.calls[10].answer(listingOf(['Probe']));
        await ticks();
        report(front.selectedTargets('Main') === undefined && state.learnt.length === learntBefore && front.schemeFor('Probe', 'Main') === undefined,
            'another selected scheme forgets everything, and an answer that comes from before it is not taken', `${state.learnt.length - learntBefore} answer(s) taken`);
        await front.stop();
    }
    {
        // Failures: asked once more, then passed by until a build ends well.
        const { state, front, asked } = frontFixture({ dependencies });
        front.want('Main');
        state.calls[0].answer(listingOf(['Main']));
        await ticks();
        front.schemeFor('Mac', 'Main');
        state.calls[1].answer({ exitCode: 74, output: '', stopped: false });
        await ticks();
        report(front.schemeFor('Mac', 'Main') === undefined && asked()[2] === 'Mac build-for-testing', 'a listing that failed (exit 74) is asked once more at the next look', asked().join(' | '));
        state.calls[2].answer({ exitCode: null, output: '', stopped: false });
        await ticks();
        front.schemeFor('Mac', 'Main');
        report(state.calls.length === 3 && state.log.some((line) => /not asked again until something changes/.test(line)), 'after a second failure (here no exit code) it is passed by, not asked a third time', `${state.calls.length} listing(s)`);
        front.buildSucceeded();
        front.schemeFor('Mac', 'Main');
        report(state.calls.length === 4 && asked()[3] === 'Mac build-for-testing', 'a build of the editor\'s that ends well lets it be asked again (packages that could not be fetched may be now)');
        state.calls[3].answer({ exitCode: 0, output: 'not a list', stopped: false });
        await ticks();
        front.schemeFor('Mac', 'Main');
        state.calls[4].answer(listingOf(['Mac']));
        await ticks();
        report(front.schemeFor('Mac', 'Main') === 'Mac', 'an output that is no list is a failure, and the next answer is taken');
        await front.stop();
    }
    {
        // The selected scheme's answer that lists nothing: not known.
        const { state, front } = frontFixture({ dependencies });
        front.schemeFor('Kit', 'Main');
        state.calls[0].answer(nothingListed(64));
        await ticks();
        front.schemeFor('Kit', 'Main');
        state.calls[1].answer(nothingListed(64));
        await ticks();
        report(front.selectedTargets('Main') === undefined && front.schemeFor('Kit', 'Main') === undefined && state.calls.length === 2 && !state.log.some((line) => /no scheme builds/.test(line)),
            "the selected scheme's answer that lists no target for either action counts as not known: its own targets never count as outside, and nothing is named", `${state.calls.length} listing(s)`);
        await front.stop();
    }
    {
        // The gate, the yield and the stop.
        const { state, front } = frontFixture({ dependencies });
        state.mayList = false;
        front.want('Main');
        report(state.calls.length === 0 && !front.listing, 'no listing starts where none may (a build runs, something of the user\'s is under way, no stamp)');
        state.mayList = true;
        front.want('Main');
        report(state.calls.length === 1, 'and one starts at the next look once one may');
        const yielded = front.yield();
        await yielded;
        report(state.calls[0].aborted && !front.listing && state.learnt.length === 0, 'a yield stops the listing under way and resolves once it is over; nothing is taken from it');
        front.want('Main');
        report(state.calls.length === 2, 'it is asked again at the next look');
        await front.stop();
        report(state.calls[1].aborted, 'the stop ends a listing under way');
        front.want('Main');
        front.schemeFor('Far', 'Main');
        report(state.calls.length === 2, 'and nothing is listed after it');
    }
    {
        // Changes of the schemes while a listing runs: they come in bursts, so it runs to its end, which brings the next look.
        const { state, front } = frontFixture({ dependencies });
        front.want('Main');
        front.askAnew();
        front.askAnew();
        front.askAnew();
        front.want('Main');
        report(state.calls.length === 1 && !state.calls[0].aborted && front.listing && state.abandoned === 0,
            'changes of the schemes while a listing runs: it is not stopped, and no second listing starts beside it');
        state.calls[0].answer(listingOf(['Main']));
        await ticks();
        report(state.abandoned === 1 && state.learnt.length === 0 && front.selectedTargets('Main') === undefined,
            'its answer, made stale, is not taken, and its end brings one look however many changes came', `${state.abandoned} look(s)`);
        front.want('Main');
        state.calls[1]?.answer(listingOf(['Main']));
        await ticks();
        report(state.calls.length === 2 && state.abandoned === 1 && same([...(front.selectedTargets('Main') || [])].sort(), ['Kit', 'Main']),
            'that look starts the next listing, whose answer is taken', `${state.calls.length} listing(s)`);
        await front.stop();
    }
    {
        // Another scheme selected while a listing runs: it is stopped, and the look follows once its process is gone.
        const { state, front } = frontFixture({ dependencies, holdAbort: true });
        front.want('Main');
        front.forget();
        await ticks();
        report(state.calls[0].aborted && front.listing && state.abandoned === 0, 'another scheme selected while a listing runs: it is stopped, and nothing follows while its process is there');
        state.calls[0].answer({ exitCode: null, output: '', stopped: true });
        await ticks();
        front.want('Other');
        report(state.abandoned === 1 && state.learnt.length === 0 && state.calls.length === 2 && state.calls[1].scheme === 'Other',
            "once it is gone one look follows, which starts the new scheme's listing", state.calls.map((call) => call.scheme).join(' | '));
        const stopping = front.stop();
        state.calls[1].answer({ exitCode: null, output: '', stopped: true });
        await stopping;
    }
    {
        // A stale listing that ends after the stop.
        const { state, front } = frontFixture({ dependencies, holdAbort: true });
        front.want('Main');
        front.askAnew();
        const stopping = watch(front.stop());
        await ticks();
        report(!stopping.done && state.calls[0].aborted, 'the stop ends a stale listing and waits for its process');
        state.calls[0].answer({ exitCode: null, output: '', stopped: true });
        await ticks();
        report(stopping.done && state.abandoned === 0, 'and once it is gone nothing follows');
    }
    {
        // Candidates: the scheme of the target's name first, then the files' in the order of their names, the selected one never.
        const files = new Map([['Zed', new Set(['Far'])], ['Alpha', new Set(['Far'])], ['Far', new Set(['Far'])], ['Main', new Set(['Far'])]]);
        const { state, front, asked } = frontFixture({ dependencies, files });
        front.want('Main');
        state.calls[0].answer(listingOf(['Main']));
        await ticks();
        for (let turn = 1; turn <= 6; turn += 1) {
            front.schemeFor('Far', 'Main');
            const call = state.calls[turn];
            if (!call) { break; }
            call.answer(nothingListed(65));
            await ticks();
        }
        report(same(asked().slice(1).filter((line) => line.endsWith('build-for-testing')).map((line) => line.split(' ')[0]), ['Far', 'Alpha', 'Zed']),
            "the candidates: the scheme of the target's name, then those whose file names it in the order of their names, the selected one not among them", asked().slice(1).join(' | '));
        await front.stop();
    }
    {
        // What a decision comes to: the selected scheme, another, or pending while a listing it needs is to come.
        const { state, front } = frontFixture({ dependencies });
        report(front.decide('Kit', 'Main').kind === 'selected', 'with nothing known: the selected scheme');
        state.calls[0].answer(listingOf(['Main']));
        await ticks();
        report(front.decide('Kit', 'Main').kind === 'selected', "a target the selected scheme builds: the selected scheme");
        const pending = front.decide('Far', 'Main');
        report(pending.kind === 'pending' && state.calls.length === 2, "a target outside whose candidate's listing is to come: pending, which keeps the command as it is", JSON.stringify(pending));
        state.calls[1].answer(listingOf(['Far']));
        await ticks();
        const other = front.decide('Far', 'Main');
        report(other.kind === 'other' && other.scheme === 'Far', 'once it has come: that scheme', JSON.stringify(other));
        await front.stop();
    }
    {
        // The dwell.
        report(DWELL_MS === 2000 && !hasDwelt(1000, 2999) && hasDwelt(1000, 3000), 'a file is in front for the dwell after 2 s, not before');
    }

    console.log("the project's scheme files");
    {
        const scheme = `<?xml version="1.0" encoding="UTF-8"?>
<Scheme LastUpgradeVersion = "2720" version = "1.7">
   <BuildAction>
      <BuildActionEntries>
         <BuildActionEntry buildForTesting = "YES">
            <BuildableReference BuildableIdentifier = "primary" BlueprintIdentifier = "A1" BuildableName = "My App.app" BlueprintName = "My &amp; App" ReferencedContainer = "container:My.xcodeproj">
            </BuildableReference>
         </BuildActionEntry>
         <BuildActionEntry buildForTesting = "YES">
            <BuildableReference BuildableIdentifier = "primary" BlueprintIdentifier = "B1" BuildableName = "Lib.framework" BlueprintName = "Lib" ReferencedContainer = "container:Other.xcodeproj">
            </BuildableReference>
         </BuildActionEntry>
      </BuildActionEntries>
   </BuildAction>
   <TestAction>
      <TestPlans>
         <TestPlanReference reference = "container:Test Plans/All.xctestplan" default = "YES">
         </TestPlanReference>
      </TestPlans>
      <Testables>
         <TestableReference skipped = "NO">
            <BuildableReference BuildableIdentifier = "primary" BlueprintIdentifier = "C1" BuildableName = "Tests.xctest" BlueprintName = "Tests" ReferencedContainer = "container:My.xcodeproj">
            </BuildableReference>
         </TestableReference>
      </Testables>
   </TestAction>
</Scheme>
`;
        const named = schemeFileNames(scheme, 'My.xcodeproj');
        report(same(schemeFileNames('<BuildableReference BlueprintName = "A&#x110000;B&#65;" ReferencedContainer = "container:My.xcodeproj">', 'My.xcodeproj').targets, ['A&#x110000;BA']),
            'a numeric entity no character has stays as written, and nothing throws');
        report(same(named.targets, ['My & App', 'Tests']) && same(named.testPlans, ['Test Plans/All.xctestplan']),
            "a scheme file names the project's own targets, in build entries and testables, its entities read, another container's left out, and its test plans", JSON.stringify(named));
        const plan = JSON.stringify({ testTargets: [{ target: { containerPath: 'container:My.xcodeproj', identifier: 'D1', name: 'UITests' } }, { target: { containerPath: 'container:Other.xcodeproj', name: 'Elsewhere' } }] });
        report(same(testPlanTargets(plan, 'My.xcodeproj'), ['UITests']) && same(testPlanTargets('not json', 'My.xcodeproj'), []), "a test plan names the project's own targets; a file that is no plan names none");
        const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vsxcode-prepare-schemes-')));
        try {
            const bundle = path.join(root, 'My.xcodeproj');
            const write = (relative, contents) => { fs.mkdirSync(path.dirname(path.join(root, relative)), { recursive: true }); fs.writeFileSync(path.join(root, relative), contents); };
            write('My.xcodeproj/xcshareddata/xcschemes/Shared.xcscheme', scheme);
            write('Test Plans/All.xctestplan', plan);
            write('My.xcodeproj/xcuserdata/me.xcuserdatad/xcschemes/Mine.xcscheme', scheme.replace(/My &amp; App/g, 'Mine'));
            write('My.xcodeproj/xcuserdata/me.xcuserdatad/xcschemes/xcschememanagement.plist', '<plist/>');
            write('My.xcodeproj/xcuserdata/someone.xcuserdatad/xcschemes/Theirs.xcscheme', scheme);
            const files = readSchemeFiles(bundle, 'me');
            report(same([...files.keys()].sort(), ['Mine', 'Shared']) && same([...files.get('Shared')].sort(), ['My & App', 'Tests', 'UITests']),
                "the shared scheme files and the user's own are read, another user's are not, and a test plan's targets join its scheme's", JSON.stringify([...files].map(([name, targets]) => [name, [...targets].sort()])));

            // Only a regular file of at most 1 MiB is read, links followed: a scheme linked to one is read as before.
            const reference = (name) => `<BuildableReference BuildableIdentifier = "primary" BlueprintName = "${name}" ReferencedContainer = "container:My.xcodeproj"></BuildableReference>`;
            write('Elsewhere/Real.xcscheme', `<Scheme>${reference('Linked')}</Scheme>`);
            fs.symlinkSync(path.join(root, 'Elsewhere', 'Real.xcscheme'), path.join(bundle, 'xcshareddata', 'xcschemes', 'Linked.xcscheme'));
            report(same([...(readSchemeFiles(bundle, 'me').get('Linked') || [])], ['Linked']), 'a scheme file linked to a regular file is read');
            // Each read in a child that is killed after 2 s: on a device or a FIFO the read would never end.
            const readInChild = (folder) => {
                const ran = spawnSync(process.execPath, ['-e', `const { readSchemeFiles } = require(${JSON.stringify(path.join(OUT, 'parsers', 'schemes.js'))});`
                    + "console.log(JSON.stringify([...readSchemeFiles(process.argv[1], 'me')].map(([name, targets]) => [name, [...targets].sort()])));", folder],
                    { encoding: 'utf8', timeout: 2000, killSignal: 'SIGKILL' });
                let read;
                try { read = new Map(JSON.parse(ran.stdout.trim())); } catch { read = undefined; }
                return { killed: ran.signal === 'SIGKILL', read };
            };
            const odd = (name, make) => {
                const other = path.join(root, name, 'My.xcodeproj');
                const schemes = path.join(other, 'xcshareddata', 'xcschemes');
                fs.mkdirSync(schemes, { recursive: true });
                make(schemes);
                return readInChild(other);
            };
            const zero = odd('Zero', (schemes) => fs.symlinkSync('/dev/zero', path.join(schemes, 'Zero.xcscheme')));
            const fifo = odd('Fifo', (schemes) => spawnSync('mkfifo', [path.join(schemes, 'Fifo.xcscheme')]));
            const planZero = odd('PlanZero', (schemes) => fs.writeFileSync(path.join(schemes, 'PlanZero.xcscheme'),
                `<Scheme>${reference('PlanZeroTarget')}<TestPlanReference reference = "container:${'../'.repeat(40)}dev/zero" default = "YES"></TestPlanReference></Scheme>`));
            const huge = odd('Huge', (schemes) => fs.writeFileSync(path.join(schemes, 'Huge.xcscheme'), `<Scheme>${reference('Huge')}<!-- ${'x'.repeat(1024 * 1024)} --></Scheme>`));
            const shown = (outcome) => (outcome.killed ? 'killed after 2 s' : JSON.stringify(outcome.read ? [...outcome.read] : 'no answer'));
            report(!zero.killed && zero.read?.size === 0 && !fifo.killed && fifo.read?.size === 0,
                'a scheme file linked to /dev/zero, and one that is a FIFO, name nothing, and the read ends at once', `${shown(zero)}; ${shown(fifo)}`);
            report(!planZero.killed && same([...(planZero.read?.get('PlanZero') || [])], ['PlanZeroTarget']),
                'a test plan whose path reaches /dev/zero names nothing, and its scheme names its own targets', shown(planZero));
            report(!huge.killed && huge.read?.size === 0, 'a regular scheme file over 1 MiB names nothing', shown(huge));
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
        report(same(listedTargets(listingOf(['A', 'B', 'A']).output), ['A', 'B']) && listedTargets('warning: not json') === undefined && listedTargets('{}') === undefined
            && listedTargets('[{"action":"build"}]') === undefined && same(listedTargets('[]'), []),
            "xcodebuild's listing is read for its targets, each once; an output that is no such list is none");
        report(changesSchemes('/w/My.xcodeproj/xcshareddata/xcschemes/A.xcscheme') && changesSchemes('/w/My.xcodeproj/xcuserdata/me.xcuserdatad/xcschemes/B.xcscheme')
            && changesSchemes('/w/Test Plans/All.xctestplan') && changesSchemes('/w/My.xcodeproj/project.xcworkspace/xcshareddata/WorkspaceSettings.xcsettings')
            && changesSchemes('/w/My.xcodeproj/project.pbxproj') && changesSchemes('/w/My.xcodeproj/project.xcproj')
            && !changesSchemes('/w/My.xcodeproj/xcuserdata/me.xcuserdatad/xcschemes/xcschememanagement.plist') && !changesSchemes('/w/Main/App.swift'),
            "what makes the schemes be asked anew: a scheme file (also a user's own), a test plan, the shared settings, the project file; not xcschememanagement.plist, not a source");
    }
}

async function checkRunner() {
    console.log('the runner');
    const cwd = os.tmpdir();
    const ended = await runBackgroundBuild('exit 3', cwd, new AbortController().signal);
    report(ended.exitCode === 3 && ended.stopped === false, 'a build that ends gives its exit code', JSON.stringify(ended));

    // Numbers no other process sleeps for.
    for (const [label, commandLine, marker, atLeast] of [
        ['a stopped build is gone when the runner resolves', 'sleep 31.41592', 'sleep 31.41592', 0],
        ['also one that ignores SIGTERM, which is killed half a second later', "trap '' TERM; sleep 27.18281; true", 'sleep 27.18281', 400]
    ]) {
        const controller = new AbortController();
        const running = runBackgroundBuild(commandLine, cwd, controller.signal);
        await sleep(300);
        const before = processesNamed(marker);
        const from = Date.now();
        controller.abort();
        const result = await running;
        const took = Date.now() - from;
        report(before > 0 && result.stopped === true && processesNamed(marker) === 0 && took >= atLeast && took < 5000, label,
            `${before} process(es) before, ${processesNamed(marker)} after, ${took} ms`);
    }
    {
        // The signal a stop sends first: SIGTERM, or the one its caller names. The shell says which one it got.
        for (const [stopWith, expected] of [[undefined, 'TERM'], ['SIGINT', 'INT']]) {
            const said = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vsxcode-prepare-signal-')), 'signal');
            const controller = new AbortController();
            const running = runBackgroundBuild(`trap 'printf INT > ${said}; exit 0' INT; trap 'printf TERM > ${said}; exit 0' TERM; sleep 29.97924; true`, cwd, controller.signal, undefined, undefined, stopWith);
            await sleep(300);
            controller.abort();
            const result = await running;
            const got = fs.existsSync(said) ? fs.readFileSync(said, 'utf8') : 'nothing';
            report(result.stopped === true && got === expected && processesNamed('sleep 29.97924') === 0, `a stop sends ${expected === 'TERM' ? 'SIGTERM unless its caller names another signal' : 'the signal its caller names'}, and the group is gone when it resolves`, `the shell got ${got}`);
            fs.rmSync(path.dirname(said), { recursive: true, force: true });
        }
    }
    const chunks = [];
    const printing = await runBackgroundBuild("printf 'one\\n'; sleep 0.2; printf 'two\\n' >&2; sleep 0.2; printf 'three\\n'", cwd, new AbortController().signal, (bytes) => chunks.push(bytes));
    report(printing.exitCode === 0 && chunks.length > 0 && chunks.every((chunk) => Buffer.isBuffer(chunk)) && Buffer.concat(chunks).toString() === 'one\ntwo\nthree\n',
        'what a build prints is handed on as bytes, in order, what it prints as errors included', JSON.stringify(Buffer.concat(chunks).toString()));
    const unread = await runBackgroundBuild("printf 'x\\n'; exit 5", cwd, new AbortController().signal, () => { throw new Error('the reader failed'); });
    report(unread.exitCode === 5 && unread.stopped === false, 'a reader that fails does not stop the build', JSON.stringify(unread));

    const aborted = new AbortController();
    aborted.abort();
    const never = await runBackgroundBuild('sleep 23.14069', cwd, aborted.signal);
    report(never.stopped === true && processesNamed('sleep 23.14069') === 0, 'a build stopped before it starts is never started');

    // Without zsh's startup files: a .zshenv that prints and exports DEVELOPER_DIR (reached through ZDOTDIR, so the user's
    // own is never read) would come first in a listing's JSON and override the window's Xcode.
    const zdot = fs.mkdtempSync(path.join(os.tmpdir(), 'vsxcode-prepare-zdotdir-'));
    try {
        fs.writeFileSync(path.join(zdot, '.zshenv'), 'echo "from .zshenv"\nexport DEVELOPER_DIR=/other/Xcode.app/Contents/Developer\n');
        const pinned = { ...process.env, ZDOTDIR: zdot, DEVELOPER_DIR: '/the/window/Xcode' };
        const collect = async (commandLine) => {
            const chunks = [];
            await runBackgroundBuild(commandLine, zdot, new AbortController().signal, (bytes) => chunks.push(bytes), pinned);
            return Buffer.concat(chunks).toString('utf8');
        };
        const listing = await collect(`printf '%s' '[{"target":"App"}]'`);
        const developer = await collect('printf %s "$DEVELOPER_DIR"');
        report(listing === '[{"target":"App"}]' && JSON.stringify(listedTargets(listing)) === '["App"]' && developer === '/the/window/Xcode',
            "a .zshenv that prints and exports DEVELOPER_DIR changes neither a listing's JSON nor the window's Xcode",
            `${JSON.stringify(listing)} | ${JSON.stringify(developer)}`);
    } finally {
        fs.rmSync(zdot, { recursive: true, force: true });
    }
}

async function checkActivity() {
    console.log("what the user has under way");
    {
        const activity = new UserActivity();
        const bracket = activity.begin();
        report(bracket.ready === undefined && activity.active === true, 'with nothing listening there is nothing to wait for, and the activity counts');
        bracket.end();
        bracket.end();
        const second = activity.begin();
        report(activity.active === true, 'an end called twice counts once');
        second.end();
        report(activity.active === false, 'and nothing is under way after the last end');
    }
    {
        const activity = new UserActivity();
        const heard = [];
        let release;
        const listener = {
            starting: () => { heard.push('starting'); return new Promise((resolve) => { release = resolve; }); },
            ended: () => heard.push('ended')
        };
        const remove = activity.listen(listener);
        const bracket = activity.begin();
        const ready = watch(bracket.ready);
        await ticks();
        report(heard.join() === 'starting' && !ready.done && activity.active, 'a listener is asked before the activity starts, which waits for it');
        release();
        await ticks();
        bracket.end();
        report(ready.done && heard[1] === 'ended', 'and hears its end', heard[1]);

        // Whoever listens at the end hears it, so an owed build follows also an activity that began before its listener.
        const quiet = new UserActivity();
        const early = quiet.begin();
        quiet.listen(listener);
        early.end();
        report(heard[2] === 'ended', 'an activity that began before the listener tells it of its end all the same', heard[2]);
        const other = { starting: () => Promise.resolve(), ended: () => heard.push('the other heard the end') };
        const replaced = activity.begin();
        activity.listen(other);
        replaced.end();
        report(heard[3] === 'starting' && heard[4] === 'the other heard the end', 'and one whose listener was replaced meanwhile tells the one that is there', heard[4]);
        remove();
        const kept = activity.begin();
        kept.end();
        report(heard[5] === 'the other heard the end', 'a listener removes only itself', heard[5]);

        const failing = new UserActivity();
        failing.listen({ starting: () => { throw new Error('no'); }, ended: () => { throw new Error('no'); } });
        const held = failing.begin();
        held.end();
        report(held.ready === undefined && failing.active === false, "a listener that fails never holds the user's build");
    }
}

async function checkTerminal() {
    console.log('the task terminal');
    const cwd = os.tmpdir();
    const closed = (terminal) => new Promise((resolve) => terminal.onDidClose(resolve));
    {
        const terminal = new TaskTerminal('exit 4', cwd);
        const code = closed(terminal);
        terminal.open();
        report(terminal.process !== undefined, 'with nothing counted it starts its process in the step open is called in');
        report(await code === 4, 'and reports the exit code');
    }
    {
        const activity = new UserActivity();
        const terminal = new TaskTerminal('exit 0', cwd, { activity });
        const code = closed(terminal);
        terminal.open();
        report(terminal.process !== undefined && activity.active === true, 'with nothing listening it still starts in the same step, and counts');
        await code;
        report(activity.active === false, 'until its process ends');
    }
    {
        const activity = new UserActivity();
        const heard = [];
        let release;
        activity.listen({
            starting: () => new Promise((resolve) => { release = resolve; }),
            ended: () => heard.push('ended')
        });
        const terminal = new TaskTerminal('sleep 29.97924', cwd, { activity });
        const code = closed(terminal);
        terminal.open();
        await ticks();
        report(terminal.process === undefined, 'with a background build to wait for it does not start yet');
        terminal.close();
        release();
        report(await code === 0 && terminal.process === undefined && processesNamed('sleep 29.97924') === 0, 'closed during the wait, it never starts its process and reports as a killed one does');
        report(heard.join() === 'ended' && activity.active === false, 'and its activity ends once', heard.join());
    }
    {
        const activity = new UserActivity();
        const heard = [];
        activity.listen({ starting: () => Promise.resolve(), ended: () => heard.push('ended') });
        const terminal = new TaskTerminal('exit 0', cwd, { activity });
        const code = closed(terminal);
        terminal.open();
        await code;
        report(heard.length === 1 && activity.active === false, 'a process that ends by itself ends its activity', `${heard.length}`);

        const killed = new TaskTerminal('sleep 26.62607', cwd, { activity });
        const killedCode = closed(killed);
        killed.open();
        await sleep(300);
        killed.close();
        report(await killedCode === 0 && heard.length === 2 && activity.active === false, 'and so does a killed one', `${heard.length}`);

        // A process that can't be started must not leave its activity counted for the rest of the session.
        const failing = new TaskTerminal('exit 0', cwd, { activity });
        failing.start = () => { throw new Error('the process could not be started'); };
        const failingCode = closed(failing);
        failing.open();
        report(await failingCode === 1 && heard.length === 3 && activity.active === false,
            'a process that cannot be started after the wait ends its activity and the task as failed', `${heard.length}`);
    }
    {
        const activity = new UserActivity();
        const terminal = new TaskTerminal('exit 0', cwd, { activity });
        terminal.start = () => { throw new Error('the process could not be started'); };
        let thrown = false;
        try { terminal.open(); } catch { thrown = true; }
        report(thrown && activity.active === false, 'with nothing listening the failure reaches the caller as before, and nothing stays counted');
    }
    {
        const terminal = new TaskTerminal("printf 'one\\ntwo\\n'; sleep 0.2; printf 'three\\n' >&2; exit 6", cwd, { activity: new UserActivity() });
        const written = [];
        terminal.onDidWrite((text) => written.push(text));
        const code = closed(terminal);
        terminal.open();
        report(await code === 6 && written.join('') === 'one\r\ntwo\r\nthree\r\n', "what a task's process prints reaches the terminal with its line ends turned, and its exit code the task",
            JSON.stringify(written.join('')));
    }
    {
        // Node emits 'error' then 'close' for a cwd gone (ENOENT) or not enterable (EACCES); the close is awaited 5 s at most.
        const uncaught = [];
        const onUncaught = (error) => uncaught.push(String((error && error.message) || error));
        process.on('uncaughtException', onUncaught);
        const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vsxcode-prepare-spawn-'));
        const locked = path.join(base, 'locked');
        fs.mkdirSync(locked);
        fs.chmodSync(locked, 0o000);
        try {
            for (const [label, folder] of [['a folder that is gone', path.join(base, 'gone')], ['a folder it may not enter', locked]]) {
                for (const counted of [false, true]) {
                    const activity = new UserActivity();
                    const heard = [];
                    activity.listen({ starting: () => Promise.resolve(), ended: () => heard.push('ended') });
                    const terminal = new TaskTerminal('exit 0', folder, counted ? { activity } : undefined);
                    const written = [];
                    terminal.onDidWrite((text) => written.push(text));
                    const codes = [];
                    terminal.onDidClose((code) => codes.push(code));
                    const code = Promise.race([closed(terminal), sleep(5000).then(() => 'no close')]);
                    terminal.open();
                    const result = await code;
                    await sleep(100);
                    const shown = written.join('');
                    report(result === 1 && codes.length === 1 && /^VSXcode could not start the task's process in .+: .+\r\n$/.test(shown)
                        && (!counted || (heard.length === 1 && activity.active === false)) && uncaught.length === 0,
                    `${label}${counted ? ', its activity counted' : ''}: the task ends once with 1, the reason shown, nothing thrown`,
                    `close ${JSON.stringify(result)}, ${codes.length} close(s), ${JSON.stringify(shown)}, ${heard.length} end(s), uncaught ${JSON.stringify(uncaught)}`);
                }
            }
        } finally {
            process.removeListener('uncaughtException', onUncaught);
            fs.chmodSync(locked, 0o755);
            fs.rmSync(base, { recursive: true, force: true });
        }
    }
}

async function checkEditorBuild() {
    console.log("the editor's build");
    const base = { projectFile: "My App's.xcodeproj", schemeName: 'My App $x "q"', targetName: 'MyApp', productName: 'MyApp' };
    const simulator = { ...base, simulatorDevice: 'iPhone', simulatorUdid: '00000000-0000-0000-0000-000000000001', destinationType: 'simulator' };
    const device = { ...base, simulatorDevice: 'My iPhone', simulatorUdid: '00000000-0000000000000002', destinationType: 'device', isPhysicalDevice: true, deviceIdentifier: 'A0000000-0000-0000-0000-000000000002' };
    const mac = { ...base, simulatorDevice: 'My Mac', simulatorUdid: '', destinationType: 'mac' };
    const workspace = "/Users/me/work [a]{b}*c $x 'q' \"r\"";
    const folder = editorDerivedDataPath(workspace);
    report(folder === path.join(indexPathForWorkspace(workspace), 'DerivedData') && editorProductsRoot(workspace) === path.join(folder, 'Build', 'Products'),
        "its folder is the workspace's own, inside the folder VSXcode keeps the workspace's index in", folder);
    // What zsh makes of a command line: its words, one a line.
    const words = (line) => spawnSync('/bin/zsh', ['-c', `print -rl -- ${line.replace(/^set -eo pipefail; /, '').replace(/ 2>&1$/, '')}`], { encoding: 'utf8' }).stdout.replace(/\n$/, '').split('\n');
    for (const [label, config, destination] of [['a simulator', simulator, 'id=00000000-0000-0000-0000-000000000001'], ['a device', device, 'generic/platform=iOS'], ['My Mac', mac, 'platform=macOS']]) {
        const line = editorBuildCommandLine(config, folder, 'build-for-testing');
        const expected = ['xcodebuild', '-project', config.projectFile, '-scheme', config.schemeName, '-configuration', 'Debug', '-destination', destination, '-derivedDataPath', folder,
            'CODE_SIGNING_ALLOWED=NO', 'VSXCODE_EDITOR_BUILD=YES', '-IDEBuildingContinueBuildingAfterErrors=YES',
            '-enableCodeCoverage', 'NO', 'ENABLE_ADDRESS_SANITIZER=NO', 'ENABLE_THREAD_SANITIZER=NO', 'ENABLE_UNDEFINED_BEHAVIOR_SANITIZER=NO', 'build-for-testing'];
        report(JSON.stringify(words(line)) === JSON.stringify(expected) && line.startsWith('set -eo pipefail; xcodebuild ') && line.endsWith(' build-for-testing 2>&1'),
            `for ${label}: one shape, unsigned, into that folder, each argument reaching xcodebuild as it is whatever characters it holds`, JSON.stringify(words(line)));
        report(!/allowProvisioningUpdates|-sdk |PRODUCT_BUNDLE_IDENTIFIER|touch /.test(line), 'with no provisioning flag, no SDK, no bundle id override and nothing touched');
    }
    report(/ -destination 'generic\/platform=iOS' /.test(editorBuildCommandLine(device, folder, 'build-for-testing')), 'a device is any iOS device: no phone is named');
    // The editor follows the selected configuration; another one than Debug gets four settings after the sanitizers.
    const SETTINGS = ['ONLY_ACTIVE_ARCH=YES', 'ENABLE_TESTABILITY=YES', 'SWIFT_OPTIMIZATION_LEVEL=-Onone', 'SWIFT_COMPILATION_MODE=singlefile'];
    for (const [label, config] of [['a simulator', simulator], ['a device', device], ['My Mac', mac]]) {
        for (const action of ['build-for-testing', 'build']) {
            const debugWords = words(editorBuildCommandLine(config, folder, action));
            const releaseWords = words(editorBuildCommandLine({ ...config, buildConfiguration: 'App Store' }, folder, action));
            const at = debugWords.indexOf('ENABLE_UNDEFINED_BEHAVIOR_SANITIZER=NO') + 1;
            const expected = [...debugWords.slice(0, at), ...SETTINGS, ...debugWords.slice(at)].map((word) => (word === 'Debug' ? 'App Store' : word));
            report(JSON.stringify(releaseWords) === JSON.stringify(expected) && JSON.stringify(words(editorBuildCommandLine({ ...config, buildConfiguration: 'Debug' }, folder, action))) === JSON.stringify(debugWords),
                `for ${label}, ${action}: the selected configuration is the editor's, with the four settings for one other than Debug; Debug's words are as before`,
                releaseWords.slice(5, 7).concat(releaseWords.slice(at, at + 4)).join(' '));
        }
    }
    const releaseListing = editorListingCommandLine(simulator.projectFile, 'Other $x "q"', folder, 'build', 'App Store');
    report(JSON.stringify(words(releaseListing.replace(/ 2>\/dev\/null$/, ''))) === JSON.stringify(['xcodebuild', '-project', simulator.projectFile, '-scheme', 'Other $x "q"', '-configuration', 'App Store', '-derivedDataPath', folder, '-showBuildSettings', '-json', 'build']),
        "the listing of a scheme's targets names the selected configuration too", releaseListing.replace(folder, '<folder>'));
    report(editorBuildStampPath(workspace, 'My/App', 'simulator', 'App Store') === path.join(indexPathForWorkspace(workspace), 'Built', 'My%2FApp.App%20Store-iphonesimulator')
        && editorBuildStampPath(workspace, 'MyApp', 'simulator', 'Release') !== editorBuildStampPath(workspace, 'MyApp', 'simulator')
        && editorBuildStampPath(workspace, 'MyApp', 'mac', 'Debug') === editorBuildStampPath(workspace, 'MyApp', 'mac'),
        'the stamp is kept per configuration too, its folder encoded as the scheme is; Debug keeps its name', editorBuildStampPath(workspace, 'My/App', 'simulator', 'App Store').split(path.sep).pop());
    const plain = words(editorBuildCommandLine(simulator, folder, 'build'));
    const skipping = words(editorBuildCommandLine(simulator, folder, 'build', true));
    report(plain[plain.length - 1] === 'build' && !plain.includes('-skipPackageUpdates') && !plain.includes('-enableCodeCoverage')
        && plain.slice(-4, -1).join(' ') === 'ENABLE_ADDRESS_SANITIZER=NO ENABLE_THREAD_SANITIZER=NO ENABLE_UNDEFINED_BEHAVIOR_SANITIZER=NO',
        "the Build button's action is the same line with `build`, without the coverage switch, which it refuses, and with the sanitizers off", plain.slice(-5).join(' '));
    const listing = editorListingCommandLine(simulator.projectFile, 'Other $x "q"', folder, 'build');
    report(JSON.stringify(words(listing.replace(/ 2>\/dev\/null$/, ''))) === JSON.stringify(['xcodebuild', '-project', simulator.projectFile, '-scheme', 'Other $x "q"', '-configuration', 'Debug', '-derivedDataPath', folder, '-showBuildSettings', '-json', 'build'])
        && listing.endsWith(' build 2>/dev/null') && !/-destination|set -eo/.test(listing),
        "xcodebuild's listing of a scheme's targets: no destination, into the editor's folder, its standard error sent away", listing.replace(folder, '<folder>'));
    report(skipping[skipping.length - 1] === 'build' && skipping[skipping.length - 2] === '-skipPackageUpdates' && skipping.length === plain.length + 1, 'and the second try for the packages adds one switch to either');
    report(editorBuildStampPath(workspace, 'My/App', 'simulator') === path.join(indexPathForWorkspace(workspace), 'Built', 'My%2FApp.Debug-iphonesimulator')
        && editorBuildStampPath(workspace, 'MyApp', 'mac') !== editorBuildStampPath(workspace, 'MyApp', 'device'),
        'the stamp is a file beside the build folder, one per scheme and kind of destination', editorBuildStampPath(workspace, 'My/App', 'simulator'));
    report(registeredAppsRecordPath(folder) === path.join(folder, 'Build', 'Intermediates.noindex', 'XCBuildData', 'registered-launchservices.txt'), "a Mac build's record of what it registered is read where Xcode writes it");

    // The runner hands the build its environment.
    const seen = [];
    const result = await runBackgroundBuild('print -r -- "[$DEVELOPER_DIR]"', os.tmpdir(), new AbortController().signal, (bytes) => seen.push(bytes.toString()), { ...process.env, DEVELOPER_DIR: '/the/window/Xcode' });
    report(result.exitCode === 0 && seen.join('') === '[/the/window/Xcode]\n', 'the runner starts the build in the environment it is given', JSON.stringify(seen.join('')));
    // With no record there is nothing to take out of the registry, and nothing fails.
    const none = watch(unregisterApps(path.join(os.tmpdir(), 'vsxcode-prepare-check-no-such-record.txt')));
    await sleep(50);
    report(none.done, 'where a build left no record, taking its apps out of the registry does nothing');
}

// ── A module Xcode's build did not deliver ──────────────────────────────────────────────

/** What the coordinator tells a build's reader of its end, and when it says the output is current. */
async function checkWhatABuildSays() {
    console.log("what a build's reader is told, and when the output is current");
    {
        const { state, prepare } = coordinator({ reads: true });
        report(prepare.current === false, 'before a first build has ended the output is not current');
        const request = watch(prepare.prepare());
        await ticks();
        report(prepare.current === false, 'nor while a build runs');
        state.builds[0].print(DRIVER('App'));
        state.builds[0].end(65);
        await ticks();
        const told = state.readers[0].outcome;
        report(request.done && told !== undefined && told.stopped === false && told.exitCode === 65 && told.compiled === true,
            'a build that compiled and failed: its reader is told the exit code and that a compiler ran', JSON.stringify(told));
        report(prepare.current === true, 'once it has ended with nothing changed, the output is current and no build runs');
        prepare.changed();
        report(prepare.current === false, 'and not after a change');
    }
    {
        const { state, prepare } = coordinator({ reads: true });
        watch(prepare.prepare());
        await ticks();
        state.builds[0].print(PACKAGES_UNRESOLVED);
        state.builds[0].end(74);
        await ticks();
        state.builds[1].print(PACKAGES_UNRESOLVED);
        state.builds[1].end(74);
        await ticks();
        const told = state.readers[0].outcome;
        report(told !== undefined && told.stopped === false && told.exitCode === 74 && told.compiled === false && state.readers[0].ended === 1,
            'a build in which no compiler ran: told so once, after its second try', JSON.stringify(told));
    }
    {
        const { state, prepare } = coordinator({ reads: true });
        watch(prepare.prepare());
        await ticks();
        const ready = watch(prepare.userStarting());
        await ticks();
        state.builds[0].gone();
        await ticks();
        const told = state.readers[0].outcome;
        report(ready.done && told !== undefined && told.stopped === true, 'a stopped build: told that it was stopped', JSON.stringify(told));
    }
    {
        // Each try read on its own: refused for testing, then the packages unresolved twice.
        const { state, prepare } = coordinator({ reads: true });
        watch(prepare.prepare());
        await ticks();
        state.builds[0].print(REFUSED_FOR_TESTING);
        state.builds[0].end(70);
        await ticks();
        state.builds[1].print('xcodebuild: error: Could not resolve package dependencies:\n  the second try: error: offline\n');
        state.builds[1].end(74);
        await ticks();
        state.builds[2].print('xcodebuild: error: Could not resolve package dependencies:\n  the third try: error: offline\n');
        state.builds[2].end(74);
        await ticks();
        const read = state.readers[0];
        const ended = state.log.filter((line) => /background build ended/.test(line));
        report(state.builds.length === 3 && read.tries === 2 && read.ended === 1 && same(Object.entries(read.outcome || {}).sort(), [['compiled', false], ['exitCode', 74], ['refused', false], ['stopped', false]]),
            "before each second try the reader is told so; at the end, once, the last try's outcome: not refused, though the first try was", `${read.tries} try(ies), ${JSON.stringify(read.outcome)}`);
        report(ended.length === 1 && / exit 74 after [\d.]+ s: xcodebuild: error: Could not resolve package dependencies: \| the third try: error: offline$/.test(ended[0]),
            "the end says the last try's error lines alone", ended[0]);
    }
    {
        // Refused for both actions: the last try is refused too.
        const { state, prepare } = coordinator({ reads: true });
        watch(prepare.prepare());
        await ticks();
        state.builds[0].print(NOTHING_TO_TEST);
        state.builds[0].end(70);
        await ticks();
        state.builds[1].print(NOTHING_TO_TEST);
        state.builds[1].end(70);
        await ticks();
        const read = state.readers[0];
        report(state.builds.length === 2 && read.tries === 1 && read.outcome?.refused === true && read.outcome?.exitCode === 70,
            'refused for both actions: the outcome says refused', JSON.stringify(read.outcome));
    }
    {
        // Each of xcodebuild's refusals in a single try, a line ended or not; an error that is none.
        const single = async (text, exitCode) => {
            const { state, prepare } = coordinator({ reads: true });
            watch(prepare.prepare());
            await ticks();
            state.builds[0].print(text);
            state.builds[0].end(exitCode);
            await ticks();
            return { builds: state.builds.length, outcome: state.readers[0].outcome };
        };
        const notConfigured = await single('xcodebuild: error: Scheme Checks is not currently configured for the build-for-testing action.\n', 66);
        const noScheme = await single('note: something\n  xcodebuild: error: The project named "App" does not contain a scheme named "Checks". The "-list" option can be used.\n', 65);
        const unended = await single('xcodebuild: error: Scheme Checks is not currently configured for the build action.', 66);
        const noDevice = await single('xcodebuild: error: Unable to find a device matching the provided destination specifier:\n', 70);
        report(notConfigured.builds === 1 && notConfigured.outcome?.refused === true && noScheme.outcome?.refused === true && unended.outcome?.refused === true,
            "not configured for the action, no such scheme (its line indented), and a last line without its end: each is xcodebuild's refusal", JSON.stringify([notConfigured.outcome, noScheme.outcome, unended.outcome]));
        report(noDevice.builds === 1 && noDevice.outcome?.refused === false, 'a simulator that is no longer there is no refusal, and is not tried again', JSON.stringify(noDevice.outcome));
    }
}

/**
 * The modules VSXcode makes where Xcode's build delivered none (src/buildServer/standInModules.ts), with an emit the
 * check stands in for and folders in a temp folder. `auto` says how an emit ends by itself; with `null` the check
 * ends each one by hand.
 */
function standInsFixture({ limitMs, auto = 'module' } = {}) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vsxcode-prepare-modules-')));
    const FOLDER = 'Debug-iphonesimulator';
    const modulesRoot = path.join(root, 'dd', 'VSXcode', 'Modules');
    const productsRoot = path.join(root, 'dd', 'Build', 'Products');
    const state = { may: true, served: Promise.resolve(), servedAsked: 0, log: [], emits: [], auto, made: 0 };
    const standIns = createStandIns({
        modulesRoot, productsRoot, swiftc: '/no/compiler', cwd: root, limitMs,
        mayMake: () => state.may,
        served: () => { state.servedAsked += 1; return state.served; },
        log: (message) => state.log.push(message),
        emit: (responseFile, modulePath, signal) => new Promise((resolve) => {
            const emit = {
                target: path.basename(modulePath, '.swiftmodule'), stagingFolder: path.dirname(modulePath), response: fs.readFileSync(responseFile, 'utf8'), stopAsked: false, ended: false,
                give(what) {
                    emit.ended = true;
                    if (what === 'module') {
                        state.made += 1;
                        fs.writeFileSync(modulePath, `module ${state.made}`);
                        fs.writeFileSync(modulePath.replace(/\.swiftmodule$/, '.swiftdoc'), 'doc');
                        // As the driver leaves its temp folder in the one the emit runs with.
                        fs.mkdirSync(path.join(path.dirname(modulePath), 'tmp', 'TemporaryDirectory.abc'), { recursive: true });
                        resolve({ exitCode: 0, stopped: false });
                    } else {
                        resolve({ exitCode: 1, stopped: false, error: 'Kit.swift:1:1: error: it does not compile' });
                    }
                },
                gone() { emit.ended = true; resolve({ exitCode: null, stopped: true }); }
            };
            signal.addEventListener('abort', () => { emit.stopAsked = true; if (!state.holdStopped) { emit.gone(); } });
            state.emits.push(emit);
            if (state.auto) { emit.give(state.auto); }
        })
    });
    const write = (file, contents) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, contents); };
    /** A project target with one source, as it is served. */
    const target = (name, dependencies = [], extra = {}) => {
        const source = path.join(root, 'work', name, `${name}.swift`);
        write(source, `// ${name}\n`);
        return { name, moduleName: name, sources: [source], dependencies, compilerArguments: ['-I', path.join(modulesRoot, FOLDER), '-module-name', name, source], productsFolder: FOLDER, fromXcode: false, ...extra };
    };
    /** A package's target, named as the model names it, with a source that holds the given lines. */
    const packageTarget = (name, lines = '', extra = {}) => {
        const source = path.join(root, 'work', 'Package', name, `${name}.swift`);
        write(source, `${lines}\n// ${name}\n`);
        return { name: `Pkg/${name}`, moduleName: name, sources: [source], dependencies: [], compilerArguments: ['-I', path.join(modulesRoot, FOLDER), '-module-name', name, source], productsFolder: FOLDER, fromXcode: true, package: true, ...extra };
    };
    const products = path.join(productsRoot, FOLDER);
    /** Xcode's module of a target in the products folder: plain, inside a framework named otherwise, or behind the Mac's link. */
    const deliver = (name, how = 'plain', bytes = 'xcode') => {
        if (how === 'plain') {
            write(path.join(products, `${name}.swiftmodule`, 'arm64-apple-ios-simulator.swiftmodule'), bytes);
        } else if (how === 'framework') {
            write(path.join(products, `${name} Product.framework`, 'Modules', `${name}.swiftmodule`, 'arm64-apple-ios-simulator.swiftmodule'), bytes);
        } else if (how === 'linked') {
            write(path.join(products, `${name}.framework`, 'Versions', 'A', 'Modules', `${name}.swiftmodule`, 'arm64-apple-macos.swiftmodule'), bytes);
            fs.symlinkSync('A', path.join(products, `${name}.framework`, 'Versions', 'Current'));
            fs.symlinkSync(path.join('Versions', 'Current', 'Modules'), path.join(products, `${name}.framework`, 'Modules'));
        } else {
            fs.mkdirSync(path.join(products, `${name}.swiftmodule`), { recursive: true });
        }
    };
    const moduleOf = (name, folder = FOLDER) => path.join(modulesRoot, folder, `${name}.swiftmodule`);
    const made = (folder = FOLDER) => (fs.existsSync(path.join(modulesRoot, folder)) ? fs.readdirSync(path.join(modulesRoot, folder)).filter((entry) => entry.endsWith('.swiftmodule')).map((entry) => entry.replace('.swiftmodule', '')).sort() : []);
    const staging = () => (fs.existsSync(modulesRoot) ? fs.readdirSync(modulesRoot).filter((entry) => entry.startsWith('staging-')) : []);
    // A source as a save leaves it: another size, and the time of the save.
    const saved = (file) => fs.appendFileSync(file, '// saved\n');
    const madeFromOf = (name, folder = FOLDER) => path.join(modulesRoot, folder, `${name}.madefrom`);
    const emitted = () => state.emits.map((emit) => emit.target);
    return { root, FOLDER, modulesRoot, products, state, standIns, target, packageTarget, deliver, moduleOf, madeFromOf, made, staging, saved, emitted, write, remove: () => fs.rmSync(root, { recursive: true, force: true }) };
}

async function checkStandIns() {
    console.log("a module Xcode's build did not deliver");
    {
        // A response file's line: a backslash before each ASCII character outside the safe set and each separator and
        // control character, taken as whole code points; every other character as it is.
        const unescaped = (line) => line.replace(/\\([\s\S])/gu, '$1');
        const survives = (line) => Buffer.from(line, 'utf8').toString('utf8') === line;
        const cp = (...points) => String.fromCodePoint(...points);
        const rocket = '/w/' + cp(0x1f680) + 'App/Foo.swift';
        report(responseFileArgument(rocket) === rocket && survives(responseFileArgument(rocket)), 'a character outside the BMP stays whole: no lone surrogate, nothing in front of it', JSON.stringify(responseFileArgument(rocket)));
        const decomposed = '/w/U' + cp(0x308) + 'ber/Foo.swift';
        report(responseFileArgument(decomposed) === decomposed, 'a combining mark stays as it is: a backslash would join it and keep it from its letter', JSON.stringify(responseFileArgument(decomposed)));
        const escapedOnes = [['a b', 'a\\ b'], ["it's", "it\\'s"], ['a\tb', 'a\\\tb'], ...[0xa0, 0x85, 0x2028, 0x3000].map((point) => ['a' + cp(point) + 'b', 'a\\' + cp(point) + 'b'])];
        report(escapedOnes.every(([text, expected]) => responseFileArgument(text) === expected),
            'a space, a quote, a tab, a no-break space, a next-line control, a line separator and an ideographic space are each escaped', escapedOnes.map(([text]) => JSON.stringify(responseFileArgument(text))).join(' '));
        const kept = ['Zero' + cp(0x200b) + 'Width', 'Bom' + cp(0xfeff) + 'Mark'];
        report(kept.every((text) => responseFileArgument(text) === text), 'format characters (U+200B, U+FEFF) stay as they are: the reader splits on whitespace alone');
        const names = [cp(0x1f680) + 'App', 'U' + cp(0x308) + 'ber', 'No' + cp(0xa0) + 'Break', "it's dir", ...kept, 'Next' + cp(0x85) + 'Line', 'Line' + cp(0x2028) + 'Sep',
            'Wide' + cp(0x3000) + 'Space', "x'" + cp(0x308) + 'y', 'x ' + cp(0x308) + 'y'].map((name) => `/w/${name}/Foo.swift`);
        report(names.length === 11 && names.every((name) => survives(responseFileArgument(name)) && unescaped(responseFileArgument(name)) === name),
            "the eleven folder names swiftc was measured to read this way come back as they were, a backslash taking the next character");
    }
    const fixtures = [];
    const fixture = (options) => { const made = standInsFixture(options); fixtures.push(made); return made; };
    // How a build ended: one in which a compiler ran, one that failed before any did, one that ended well with nothing to compile.
    // A tried target is given by its name where its module is named alike and it is built for the simulator, else as a target.
    const triedOf = (entry, folder) => (typeof entry === 'string' ? { name: entry, moduleName: entry, productsFolder: folder } : { name: entry.name, moduleName: entry.moduleName, productsFolder: entry.productsFolder });
    const compiled = (tried, exitCode = 65, folder = 'Debug-iphonesimulator') => ({ compiled: true, exitCode, tried: tried.map((entry) => triedOf(entry, folder)) });
    const nothingCompiled = { compiled: false, exitCode: 74, tried: [] };
    const nothingToCompile = { compiled: false, exitCode: 0, tried: [] };
    try {
        {
            // What a build tried and left without a module is made, dependencies first.
            const f = fixture();
            const kit = f.target('Kit');
            const main = f.target('Main', ['Kit', 'Support', 'APackage/APackage']);
            const support = f.target('Support');
            const tests = f.target('Tests', ['Main', 'Support']);
            const all = [kit, main, support, tests];
            f.deliver('Support');
            f.deliver('Kit', 'empty');
            f.standIns.buildEnded(compiled(['Kit', 'Main', 'Support', 'Tests']), all);
            const left = await f.standIns.prepare(['Tests'], () => all);
            report(left === false && same(f.emitted(), ['Kit', 'Main']) && same(f.made(), ['Kit', 'Main']),
                "after a build that tried them and left no module, a look has the modules of the asked target's dependencies made, a dependency's dependency first",
                `${f.emitted().join(', ')}; ${f.state.log.filter((line) => /making/.test(line)).length} emit(s) logged`);
            const inFolder = fs.readdirSync(path.dirname(f.moduleOf('Kit'))).sort();
            report(same(inFolder, ['Kit.madefrom', 'Kit.swiftdoc', 'Kit.swiftmodule', 'Main.madefrom', 'Main.swiftdoc', 'Main.swiftmodule']) && f.staging().length === 0,
                'the module lies in the folder of its products folder with what the compiler wrote beside it and what it was made from, nothing else of the staging folder does, and no staging folder is left', inFolder.join(', '));
            report(!f.emitted().includes('Support') && !f.emitted().includes('Tests'),
                'none is made for a target the products folder holds a module of, nor for the asked target itself; a module\'s folder without a module file counts as none; a dependency that is no project target is passed by');
            const lines = f.state.emits[0].response.split('\n');
            report(same(lines.slice(0, 2), ['-emit-module', '-emit-module-path']) && lines[2] === responseFileArgument(path.join(f.state.emits[0].stagingFolder, 'Kit.swiftmodule'))
                && same(lines.slice(3, 7), ['-Xfrontend', '-experimental-skip-all-function-bodies', '-Xfrontend', '-experimental-allow-module-with-compiler-errors'])
                && same(lines.slice(7, -2), kit.compilerArguments.map(responseFileArgument)) && same(lines.slice(-2), ['-whole-module-optimization', ''])
                && path.basename(f.state.emits[0].stagingFolder).startsWith(`staging-${process.pid}-`),
                "the emit gets a response file in a staging folder named with the process: the module's path, the two flags, the target's arguments and, last, the flag for one job over the whole module, one to a line", `${lines.slice(0, 7).join(' ')} … ${lines.slice(-2, -1)}`);
            // Nothing changed: nothing is made again.
            await f.standIns.prepare(['Tests'], () => all);
            report(f.state.emits.length === 2, 'a module that is there and was made from what its target has and is served now is not made again', `${f.state.emits.length} emit(s)`);
            // A source of the lower one saved: it is made again, and what was made against it too.
            f.saved(kit.sources[0]);
            await f.standIns.prepare(['Tests'], () => all);
            report(same(f.emitted().slice(2), ['Kit', 'Main']), 'after a saved source the module is made again, and the module of the target that depends on it in the same look', f.emitted().slice(2).join(', '));
            // Other arguments for the upper one alone.
            const mainWithFlag = { ...main, compilerArguments: [...main.compilerArguments, '-DMORE'] };
            await f.standIns.prepare(['Tests'], () => [kit, mainWithFlag, support, tests]);
            report(same(f.emitted().slice(4), ['Main']), 'one made with other arguments than the target has now is made again', f.emitted().slice(4).join(', '));
            // The products folder's module of a dependency: other bytes, then the same bytes written anew.
            f.deliver('Support', 'plain', 'xcode, changed');
            await f.standIns.prepare(['Tests'], () => [kit, mainWithFlag, support, tests]);
            const afterBytes = f.emitted().slice(5);
            f.deliver('Support', 'plain', 'xcode, changed');
            await f.standIns.prepare(['Tests'], () => [kit, mainWithFlag, support, tests]);
            report(same(afterBytes, ['Main']) && f.state.emits.length === 6,
                "when the products folder's module of a target it depends on holds other bytes it is made again, and not when that module is only written anew", `${afterBytes.join(', ')}; ${f.state.emits.length} emit(s) in all`);
            // A build that delivers Kit, tries Main again and does not try Tests' other dependency.
            f.deliver('Kit');
            f.standIns.buildEnded(compiled(['Kit', 'Main']), all);
            report(same(f.made(), ['Main']) && f.state.log.some((line) => /removed the module made for Kit .*the build delivered the target's own/.test(line)),
                "a later build removes the module of a target the products folder now holds one of, and keeps that of a target it tried that is still missing", f.made().join(', '));
            f.standIns.buildEnded(compiled(['Kit'], 0), all);
            report(same(f.made(), []), 'and removes the module of a target it did not try', f.made().join(', ') || 'none left');
            const servedAsked = f.state.servedAsked;
            const quiet = await f.standIns.prepare(['Tests'], () => { throw new Error('the targets are not asked for'); });
            report(quiet === false && f.state.servedAsked === servedAsked && f.state.emits.length === 6,
                "after a build that left no target without a module, a look resolves without waiting for the build's lines and without asking for the targets");
        }
        {
            // Where modules count as there, and which targets get none.
            const f = fixture();
            const framework = f.target('Framed');
            const linked = f.target('Linked');
            const untried = f.target('Untried');
            const empty = { ...f.target('Empty'), sources: [] };
            const mixed = f.target('Mixed');
            mixed.compilerArguments.push('-import-underlying-module');
            const first = f.target('First', ['Second']);
            const second = f.target('Second', ['First']);
            const user = f.target('User', ['Framed', 'Linked', 'Untried', 'Empty', 'Mixed', 'First']);
            const all = [framework, linked, untried, empty, mixed, first, second, user];
            f.deliver('Framed', 'framework');
            f.deliver('Linked', 'linked');
            f.standIns.buildEnded(compiled(['Framed', 'Linked', 'Empty', 'Mixed', 'First', 'Second', 'User']), all);
            await f.standIns.prepare(['User'], () => all);
            report(same(f.emitted(), ['Second', 'First']),
                'two targets that depend on each other are each looked at once; none is made for a module inside a framework named otherwise, behind the link a Mac\'s framework has, for a target the build did not try, one without Swift sources, or one whose arguments import its own Objective-C module',
                f.emitted().join(', '));
        }
        {
            // An emit that gives no module, and one that is stopped.
            const f = fixture({ auto: 'none' });
            const kit = f.target('Kit');
            const main = f.target('Main', ['Kit']);
            const all = [kit, main];
            f.standIns.buildEnded(compiled(['Kit', 'Main']), all);
            await f.standIns.prepare(['Main'], () => all);
            await f.standIns.prepare(['Main'], () => all);
            report(f.state.emits.length === 1 && same(f.made(), []) && f.staging().length === 0 && f.state.log.some((line) => /no module for Kit: the compiler ended with exit 1.*it does not compile/.test(line)),
                'an emit that gives no module is logged with its first error, leaves no staging folder, and is not run again by a look with nothing changed', `${f.state.emits.length} emit(s)`);
            f.saved(kit.sources[0]);
            f.state.auto = 'module';
            await f.standIns.prepare(['Main'], () => all);
            report(f.state.emits.length === 2 && same(f.made(), ['Kit']), 'after a saved source it is run again', f.made().join(', '));
            // The module that is there stays when a later emit gives none.
            f.saved(kit.sources[0]);
            f.state.auto = 'none';
            const before = fs.readFileSync(f.moduleOf('Kit'), 'utf8');
            await f.standIns.prepare(['Main'], () => all);
            report(fs.readFileSync(f.moduleOf('Kit'), 'utf8') === before && f.state.emits.length === 3, 'an emit that gives no module leaves the one that was there');
        }
        {
            // Never beside a build.
            const f = fixture({ auto: null });
            const kit = f.target('Kit');
            const main = f.target('Main', ['Kit']);
            const all = [kit, main];
            f.standIns.buildEnded(compiled(['Kit', 'Main']), all);
            f.state.may = false;
            const left = await f.standIns.prepare(['Main'], () => all);
            report(left === true && f.state.emits.length === 0 && f.standIns.userEnded() === false,
                'where nothing may be made a look makes nothing, resolves and says that it left something; that alone asks for no new look while nothing may be made');
            f.state.may = true;
            report(f.standIns.userEnded() === true, "after the user's end, with something left and the output current, SourceKit-LSP is to be asked again");
            // An emit under way when a build starts.
            f.state.holdStopped = true;
            const look = watch(f.standIns.prepare(['Main'], () => all));
            await ticks();
            const yielded = watch(f.standIns.yield());
            await ticks();
            report(f.state.emits.length === 1 && f.state.emits[0].stopAsked && !yielded.done && !look.done, 'a yield stops the emit under way and waits while its process is still there');
            f.state.may = false;
            fs.writeFileSync(path.join(f.state.emits[0].stagingFolder, 'Kit.swiftmodule'), 'half made');
            f.state.emits[0].gone();
            await ticks();
            report(yielded.done && look.done && same(f.made(), []) && f.staging().length === 0 && f.state.log.some((line) => /the module for Kit was not finished/.test(line)),
                'once it is gone the yield resolves; its module is not moved into place and its staging folder is removed', f.made().join(', ') || 'nothing in the folder');
            f.state.holdStopped = false;
            f.state.may = true;
            report(f.standIns.userEnded() === true && f.standIns.userEnded() === false,
                "an emit the user's build stopped: at that build's end SourceKit-LSP is asked to prepare again, once");
            f.state.auto = 'module';
            await f.standIns.prepare(['Main'], () => all);
            report(same(f.made(), ['Kit']) && f.state.emits.length === 2, 'the next look makes what was left: an emit stopped for a build is run again', f.made().join(', '));
            report(f.standIns.userEnded() === false, "and with nothing left, the user's end asks for nothing");
            // A build's start stops an emit too, without waiting.
            f.saved(kit.sources[0]);
            f.state.auto = null;
            const second = watch(f.standIns.prepare(['Main'], () => all));
            await ticks();
            f.standIns.buildStarting();
            await ticks();
            report(f.state.emits.length === 3 && f.state.emits[2].stopAsked && second.done, "an editor build's start stops the emit under way");
            // The build's targets stay missing (its exit was 65): only what the looks did decides.
            f.state.auto = 'module';
            await f.standIns.prepare(['Main'], () => all);
            report(same(f.made(), ['Kit']) && f.state.emits.length === 4 && f.standIns.userEnded() === false,
                "the look after that build makes it, and the user's end then asks for nothing", f.made().join(', '));
            // A stopped emit whose target Xcode delivers since: the look that walks it finds it needs none.
            f.saved(kit.sources[0]);
            f.state.auto = null;
            const third = watch(f.standIns.prepare(['Main'], () => all));
            await ticks();
            f.standIns.buildStarting();
            await ticks();
            f.deliver('Kit');
            await f.standIns.prepare(['Main'], () => all);
            report(third.done && f.state.emits.length === 5 && same(f.made(), []) && f.standIns.userEnded() === false,
                "a stopped emit whose target Xcode then delivers: the look that walks it drops it, and the user's end asks for nothing", f.made().join(', ') || "none of VSXcode's");
        }
        {
            // One emit at a time, the wait for the build's lines, and the stop.
            const f = fixture({ auto: null });
            const kit = f.target('Kit');
            const other = f.target('Other');
            const main = f.target('Main', ['Kit']);
            const more = f.target('More', ['Other']);
            const all = [kit, other, main, more];
            f.standIns.buildEnded(compiled(['Kit', 'Other', 'Main', 'More']), all);
            let serve;
            f.state.served = new Promise((resolve) => { serve = resolve; });
            const first = watch(f.standIns.prepare(['Main'], () => all));
            const second = watch(f.standIns.prepare(['More'], () => all));
            await ticks();
            report(f.state.emits.length === 0 && !first.done, "with a target missing, a look waits until the build's lines are served");
            serve();
            await ticks();
            report(f.state.emits.length === 1 && f.state.emits[0].target === 'Kit' && !second.done, 'then makes; the second look waits for the first: one emit at a time');
            f.state.emits[0].give('module');
            await ticks();
            report(first.done && f.state.emits.length === 2 && f.state.emits[1].target === 'Other', 'and follows it');
            const stopping = watch(f.standIns.stop());
            await ticks();
            report(stopping.done && second.done && f.state.emits[1].stopAsked && same(f.made(), ['Kit']), 'a stop ends the emit under way and resolves once it is gone');
            f.state.auto = 'module';
            await f.standIns.prepare(['More'], () => all);
            report(f.state.emits.length === 2, 'and nothing is made afterwards');
        }
        {
            // Builds that compile nothing.
            const f = fixture();
            const kit = f.target('Kit');
            const support = f.target('Support');
            const main = f.target('Main', ['Kit', 'Support']);
            const all = [kit, support, main];
            f.deliver('Support');
            f.standIns.buildEnded(nothingCompiled, all);
            await f.standIns.prepare(['Main'], () => all);
            report(same(f.emitted(), ['Kit']) && same(f.made(), ['Kit']), 'after a build that failed before any compiler ran, a target with no module in the products folder gets one though no build tried it, and one that has a module gets none', f.emitted().join(', '));
            f.standIns.buildEnded(nothingCompiled, all);
            report(same(f.made(), ['Kit']), 'such a build removes nothing');
            f.saved(kit.sources[0]);
            await f.standIns.prepare(['Main'], () => all);
            report(f.state.emits.length === 2, 'and the module is made again after a saved source');
            f.standIns.buildEnded(compiled(['Support'], 0), all);
            report(same(f.made(), []), 'the first build that compiles something removes the module of a target it did not try');
            // A build that ends well with nothing to compile is no build that could not start.
            f.standIns.buildEnded(nothingCompiled, all);
            await f.standIns.prepare(['Main'], () => all);
            const untried = f.made();
            f.standIns.buildEnded(nothingToCompile, all);
            const servedAsked = f.state.servedAsked;
            const quiet = await f.standIns.prepare(['Main'], () => { throw new Error('the targets are not asked for'); });
            report(same(untried, ['Kit']) && same(f.made(), []) && quiet === false && f.state.servedAsked === servedAsked && f.state.emits.length === 3,
                "a build that ends well with nothing to compile tried nothing and left nothing missing: what was made while builds compiled nothing is removed, and a look resolves without waiting for the build's lines and without asking for the targets",
                `${untried.join(', ')} before, ${f.made().join(', ') || 'none'} after; ${f.state.emits.length} emit(s)`);
        }
        {
            // The same in a window that made nothing: the build a reopened folder gets.
            const f = fixture();
            const kit = f.target('Kit');
            const main = f.target('Main', ['Kit']);
            const all = [kit, main];
            f.standIns.buildEnded(nothingToCompile, all);
            const quiet = await f.standIns.prepare(['Main'], () => { throw new Error('the targets are not asked for'); });
            report(quiet === false && f.state.servedAsked === 0 && f.state.emits.length === 0 && !f.state.log.some((line) => /a look failed/.test(line)),
                'after a build with nothing to compile a look resolves from what the window holds, also for a target the products folder holds no module of', `${f.state.servedAsked} wait(s), ${f.state.emits.length} emit(s)`);
        }
        {
            // What a build for an earlier destination left missing, in a folder of its own.
            const f = fixture();
            const kit = f.target('Kit');
            const main = f.target('Main', ['Kit']);
            f.standIns.buildEnded(compiled(['Kit', 'Main']), [kit, main]);
            await f.standIns.prepare(['Main'], () => [kit, main]);
            const forTheMac = [f.target('Kit', [], { productsFolder: 'Debug' }), f.target('Main', ['Kit'], { productsFolder: 'Debug' })];
            f.standIns.buildEnded(nothingToCompile, forTheMac);
            const servedAsked = f.state.servedAsked;
            const quiet = await f.standIns.prepare(['Main'], () => { throw new Error('the targets are not asked for'); });
            report(quiet === false && f.state.servedAsked === servedAsked && same(f.made(), ['Kit']) && !f.state.log.some((line) => /a look failed/.test(line)),
                "after a build for another destination that left nothing missing, a look resolves from memory although an earlier destination's build left a target missing, whose module stays in its own folder", f.made().join(', '));
            // Back at the first destination: its first build says anew what is missing.
            f.standIns.buildEnded(compiled(['Kit', 'Main']), [kit, main]);
            f.saved(kit.sources[0]);
            await f.standIns.prepare(['Main'], () => [kit, main]);
            report(same(f.emitted(), ['Kit', 'Kit']), 'and the first build for the earlier destination says anew what is missing there', f.emitted().join(', '));
        }
        {
            // A source saved while its module is being made.
            const f = fixture({ auto: null });
            const kit = f.target('Kit');
            const main = f.target('Main', ['Kit']);
            const all = [kit, main];
            f.standIns.buildEnded(compiled(['Kit', 'Main']), all);
            const look = watch(f.standIns.prepare(['Main'], () => all));
            await ticks();
            const underWay = f.state.emits.length === 1 && !look.done;
            f.saved(kit.sources[0]);
            f.state.emits[0].give('module');
            await ticks();
            report(underWay && look.done && same(f.made(), ['Kit']), 'a module whose source was saved while it was being made is put in place', f.made().join(', '));
            f.state.auto = 'module';
            await f.standIns.prepare(['Main'], () => all);
            await f.standIns.prepare(['Main'], () => all);
            report(f.state.emits.length === 2, 'and the next look makes it again, once: what it was made from was read before the emit, and the module being newer than the source says nothing', `${f.state.emits.length} emit(s)`);
            fs.rmSync(f.madeFromOf('Kit'));
            await f.standIns.prepare(['Main'], () => all);
            report(f.state.emits.length === 3 && fs.existsSync(f.madeFromOf('Kit')), 'a module that does not say what it was made from is made again', `${f.state.emits.length} emit(s)`);
        }
        {
            // Xcode's own module, delivered by a build that said nothing at its end.
            const f = fixture();
            const kit = f.target('Kit');
            const main = f.target('Main', ['Kit']);
            const tests = f.target('Tests', ['Main']);
            const all = [kit, main, tests];
            f.standIns.buildEnded(compiled(['Kit', 'Main', 'Tests']), all);
            await f.standIns.prepare(['Tests'], () => all);
            const before = f.made();
            // As a build leaves it that compiled the target and was stopped after that.
            f.deliver('Kit');
            await f.standIns.prepare(['Tests'], () => all);
            report(same(before, ['Kit', 'Main']) && same(f.made(), ['Main']) && same(f.emitted().slice(2), ['Main']) && f.state.log.some((line) => /removed the module made for Kit .*the products folder holds Xcode's/.test(line)),
                "a module of VSXcode's that a look finds beside one Xcode has delivered since is removed there, and what was made against it is made again against Xcode's", `${f.made().join(', ')}; made again: ${f.emitted().slice(2).join(', ')}`);
            f.deliver('Main');
            f.state.may = false;
            const left = await f.standIns.prepare(['Tests'], () => all);
            report(same(f.made(), []) && left === false && f.state.emits.length === 3, 'also while nothing may be made, and nothing is left to make then', f.made().join(', ') || 'none left');
        }
        {
            // The limit.
            const f = fixture({ auto: null, limitMs: 40 });
            const kit = f.target('Kit');
            const main = f.target('Main', ['Kit']);
            const all = [kit, main];
            f.standIns.buildEnded(compiled(['Kit', 'Main']), all);
            await f.standIns.prepare(['Main'], () => all);
            await f.standIns.prepare(['Main'], () => all);
            report(f.state.emits.length === 1 && f.state.emits[0].stopAsked && f.state.log.some((line) => /no module for Kit: the emit was stopped after/.test(line)) && f.staging().length === 0,
                'an emit that does not end within its limit is stopped and logged, and not run again by a look with nothing changed', `${f.state.emits.length} emit(s)`);
        }
        {
            // A package's target: made before the project target whose sources import it.
            const f = fixture();
            const core = f.packageTarget('Core');
            const main = f.target('Main');
            f.write(main.sources[0], 'import Core\n');
            const tests = f.target('Tests', ['Main']);
            const all = [core, main, tests];
            f.standIns.buildEnded(compiled([core, main, tests]), all);
            await f.standIns.prepare(['Tests'], () => all);
            report(same(f.emitted(), ['Core', 'Main']) && same(f.made(), ['Core', 'Main']),
                "a package target a build tried and left without a module gets one before the project target that imports it, whose dependencies name no package target", f.emitted().join(', '));
            // A request for a package's own file.
            const upper = f.packageTarget('Upper', 'import Core');
            const withUpper = [core, upper, main, tests];
            fs.rmSync(f.moduleOf('Core'));
            f.standIns.buildEnded(compiled([core, upper, main, tests]), withUpper);
            const before = f.state.emits.length;
            await f.standIns.prepare(['Pkg/Upper'], () => withUpper);
            report(same(f.emitted().slice(before), ['Core']), 'a request for a package target makes what that target imports, and not the target itself', f.emitted().slice(before).join(', ') || 'nothing');
        }
        {
            // Which package target another imports is read off its import lines, whatever their form and however the names sort.
            const forms = ['import {M}', 'import {M}.Sub', 'import struct {M}.Thing', '@testable import {M}', '@_exported import struct {M}.Thing', 'public import {M}', 'internal import {M}',
                'package import {M}', 'private import {M}', 'fileprivate import {M}', '@preconcurrency import {M}', '@_spi(Internals) import {M}', '    import {M}', 'import Foundation; import {M}'];
            const wrong = [];
            for (const form of forms) {
                for (const [importer, imported] of [['Alpha', 'Zeta'], ['Zeta', 'Alpha']]) {
                    const f = fixture();
                    const one = f.packageTarget(importer, `import Foundation\nimport ${importer}\n${form.replace('{M}', imported)}`);
                    const other = f.packageTarget(imported);
                    const app = f.target('App');
                    f.write(app.sources[0], 'import Alpha\nimport Zeta\n');
                    const tests = f.target('Tests', ['App']);
                    const all = [one, other, app, tests];
                    f.standIns.buildEnded(compiled(all), all);
                    await f.standIns.prepare(['Tests'], () => all);
                    if (!same(f.emitted(), [imported, importer, 'App'])) { wrong.push(`${form} with ${importer} importing ${imported}: ${f.emitted().join(', ')}`); }
                }
            }
            report(wrong.length === 0, `of two package targets the one the other imports is made first, whichever way their names sort, for ${forms.length} forms of the line; an import of the target's own module and of a module that is no package's is passed by`, wrong.join(' | '));
            // A line that is commented out names no import: the names' order is all there is.
            const f = fixture();
            const alpha = f.packageTarget('Alpha', '// import Zeta\n    // import Zeta');
            const zeta = f.packageTarget('Zeta');
            const app = f.target('App');
            f.write(app.sources[0], 'import Alpha\nimport Zeta\n');
            const tests = f.target('Tests', ['App']);
            const all = [alpha, zeta, app, tests];
            f.standIns.buildEnded(compiled(all), all);
            await f.standIns.prepare(['Tests'], () => all);
            report(same(f.emitted(), ['Alpha', 'Zeta', 'App']), 'a line commented out is not read as an import', f.emitted().join(', '));
        }
        {
            // A module made again makes those that import it be made again; a file's imports are read again once it is saved.
            const f = fixture();
            const aaa = f.packageTarget('Aaa');
            const zzz = f.packageTarget('Zzz', 'import Aaa');
            const main = f.target('Main');
            f.write(main.sources[0], 'import Zzz\n');
            const tests = f.target('Tests', ['Main']);
            const all = [aaa, zzz, main, tests];
            f.standIns.buildEnded(compiled(all), all);
            await f.standIns.prepare(['Tests'], () => all);
            const first = f.emitted();
            f.saved(aaa.sources[0]);
            await f.standIns.prepare(['Tests'], () => all);
            report(same(first, ['Aaa', 'Zzz', 'Main']) && same(f.emitted().slice(3), ['Aaa', 'Zzz', 'Main']),
                "a module of the imported package target made again makes the importing package target's be made again in the same look, and the project target's that imports that one", f.emitted().slice(3).join(', '));
            // The other way round now: Aaa imports Zzz, and Zzz nothing.
            f.write(zzz.sources[0], '// nothing imported any more, and longer than before\n');
            f.write(aaa.sources[0], 'import Zzz\n// the import is new\n');
            f.write(main.sources[0], 'import Aaa\n');
            await f.standIns.prepare(['Tests'], () => all);
            report(same(f.emitted().slice(6), ['Zzz', 'Aaa', 'Main']), 'a file saved with another import is read again: the module it now imports is made first', f.emitted().slice(6).join(', '));
        }
        {
            // Behind a module Xcode delivered nothing is read: what such a target imports is not followed.
            const f = fixture();
            const hidden = f.packageTarget('Hidden');
            const kit = f.target('Kit');
            f.write(kit.sources[0], 'import Hidden\n');
            const main = f.target('Main', ['Kit']);
            const tests = f.target('Tests', ['Main']);
            const all = [hidden, kit, main, tests];
            f.deliver('Kit');
            f.standIns.buildEnded(compiled([hidden, kit, main, tests]), all);
            await f.standIns.prepare(['Tests'], () => all);
            report(same(f.emitted(), ['Main']), "what a target imports is read only where it needs a module: a package target that only a delivered target imports gets none on a request that reaches it through that target", f.emitted().join(', '));
        }
        {
            // A package target this build was the first to compile, and a build that ended well.
            const f = fixture();
            const main = f.target('Main');
            f.write(main.sources[0], 'import Core\n');
            const tests = f.target('Tests', ['Main']);
            const core = f.packageTarget('Core');
            const fromItsBlock = { name: 'Pkg/Core', moduleName: 'Core', productsFolder: f.FOLDER };
            f.standIns.buildEnded({ compiled: true, exitCode: 65, tried: [fromItsBlock, ...compiled([main, tests]).tried] }, [main, tests]);
            await f.standIns.prepare(['Tests'], () => [core, main, tests]);
            report(same(f.emitted(), ['Core', 'Main']), 'a target a failed build tried that the targets did not hold yet, given as its block names it, is a missing one: once the targets hold it, a look makes its module', f.emitted().join(', '));
            f.deliver('Core');
            f.standIns.buildEnded(compiled([core, main, tests]), [core, main, tests]);
            report(same(f.made(), ['Main']), "and a build that delivered it removes VSXcode's", f.made().join(', '));
            // A target of a kind that delivers no module where VSXcode looks, as a package's executable target is.
            const tool = f.packageTarget('Tool');
            const all = [core, tool, main, tests];
            f.write(main.sources[0], 'import Core\nimport Tool\n');
            f.deliver('Main');
            f.standIns.buildEnded(compiled([tool, main, tests], 0), all);
            const servedAsked = f.state.servedAsked;
            const quiet = await f.standIns.prepare(['Tests'], () => { throw new Error('the targets are not asked for'); });
            report(quiet === false && f.state.servedAsked === servedAsked && same(f.made(), []) && !f.state.log.some((line) => /a look failed/.test(line)),
                'a build that ended well leaves nothing missing though it tried a target the products folder holds no module of: a look after it resolves from memory', f.made().join(', ') || 'nothing made');
            f.standIns.buildEnded(compiled([tool, tests]), all);
            const emitsBefore = f.state.emits.length;
            await f.standIns.prepare(['Tests'], () => all);
            report(f.state.servedAsked === servedAsked + 1 && f.state.emits.length === emitsBefore, 'the same build with a failing exit code leaves that target missing: a look looks, and makes nothing while no target that needs a module imports it',
                `${f.state.servedAsked - servedAsked} wait(s), ${f.state.emits.length - emitsBefore} emit(s)`);
        }
        {
            // A project target built for another folder than the package target it imports.
            const f = fixture();
            const core = f.packageTarget('Core');
            const macMain = f.target('MacMain', [], { productsFolder: 'Debug' });
            f.write(macMain.sources[0], 'import Core\n');
            const macTests = f.target('MacTests', ['MacMain'], { productsFolder: 'Debug' });
            const all = [core, macMain, macTests];
            f.standIns.buildEnded(compiled([core, macMain, macTests]), all);
            await f.standIns.prepare(['MacTests'], () => all);
            report(same(f.emitted(), ['MacMain']) && same(f.made(), []) && same(f.made('Debug'), ['MacMain']),
                'an import is followed only to a package target built to the importer\'s own folder: nothing is made for the other on its account, in either folder', `${f.emitted().join(', ')}; ${f.made('Debug').join(', ')} in the Mac's folder`);
        }
        {
            // Which of the model's targets modules are made for, and what a build's end takes from its blocks.
            const app = { name: 'App', moduleName: 'App', sources: ['/w/App.swift'], dependencies: ['Kit', 'LocalKit/LocalKit', 'swift-syntax/SwiftSyntax'], compilerArguments: ['-module-name', 'App', '/w/App.swift'] };
            const macOnly = { name: 'MacOnly', moduleName: 'MacOnly', sources: ['/w/Mac.swift'], dependencies: [], compilerArguments: ['-module-name', 'MacOnly', '/w/Mac.swift'] };
            const localKit = { name: 'LocalKit/LocalKit', moduleName: 'LocalKit', sources: ['/w/LocalKit.swift'], dependencies: [], compilerArguments: ['-module-name', 'LocalKit', '/w/LocalKit.swift'], productsFolder: 'Debug-iphonesimulator' };
            const syntax = { name: 'swift-syntax/SwiftSyntax', moduleName: 'SwiftSyntax', sources: ['/c/Syntax.swift'], dependencies: [], compilerArguments: ['-module-name', 'SwiftSyntax', '/c/Syntax.swift'], productsFolder: 'Debug', dependency: true };
            const model = [app, macOnly, localKit, syntax];
            const options = {
                packageNames: new Set([localKit.name, syntax.name]), folderOf: (name) => ({ App: 'Debug-iphonesimulator', MacOnly: 'Debug' })[name],
                destinationFolder: 'Debug-iphonesimulator', fromXcode: new Set(['App']), folderFor: (folder) => `/modules/${folder}`
            };
            const served = withStandIns(model, options);
            const made = (name) => served.standIns.find((target) => target.name === name);
            const argumentsOf = (name) => served.targets.find((target) => target.name === name).compilerArguments;
            report(same(served.standIns.map((target) => target.name), ['App', 'MacOnly', 'LocalKit/LocalKit'])
                && same(argumentsOf('App').slice(0, 2), ['-I', '/modules/Debug-iphonesimulator']) && same(argumentsOf('MacOnly').slice(0, 2), ['-I', '/modules/Debug'])
                && same(argumentsOf('LocalKit/LocalKit').slice(0, 2), ['-I', '/modules/Debug-iphonesimulator']) && same(argumentsOf(syntax.name), syntax.compilerArguments),
                "modules are made for the project's targets, each with the folder of its own products folder first, and for the package target taken from the destination's folder; the one taken from the Mac's folder under a simulator is served as it is",
                served.standIns.map((target) => target.name).join(', '));
            report(same(made('App').dependencies, ['Kit']) && made('App').fromXcode === true && made('MacOnly').fromXcode === false && made('LocalKit/LocalKit').package === true
                && made('LocalKit/LocalKit').fromXcode === true && made('App').package === undefined && same(made('App').compilerArguments, argumentsOf('App')),
                "a project target's dependencies name no package target there, and a package target is marked as one, with Xcode's arguments", made('App').dependencies.join(', '));
            const forTheMac = withStandIns(model, { ...options, destinationFolder: 'Debug', folderOf: (name) => ({ App: 'Debug', MacOnly: 'Debug' })[name] });
            report(same(forTheMac.standIns.map((target) => target.name), ['App', 'MacOnly', 'swift-syntax/SwiftSyntax']) && same(forTheMac.targets.find((target) => target.name === syntax.name).compilerArguments.slice(0, 2), ['-I', '/modules/Debug']),
                "with the Mac's folder as the destination's, the package target taken from it is one of them", forTheMac.standIns.map((target) => target.name).join(', '));

            const block = (project, target, folder, moduleName = target) => ({ project, target, architecture: 'arm64', commandLine: ['/x/swiftc', '-module-name', moduleName, '-I', `/dd/Build/Products/${folder}`, '-target', 'arm64-apple-ios17.0-simulator'] });
            const blocks = [block('Graph', 'App', 'Debug-iphonesimulator', 'RenamedByXcode'), block('LocalKit', 'LocalKit', 'Debug-iphonesimulator'), block('Tools', 'Tool-product', 'Debug-iphonesimulator', 'Tool'),
                block('swift-syntax', 'SwiftSyntax', 'Debug'), block('swift-syntax', 'SwiftSyntax', 'Debug'), block('Graph', 'MacOnly', 'Debug')];
            const held = [{ ...made('App') }, { ...made('MacOnly') }];
            const tried = triedTargets(blocks, 'Graph', held, 'Debug-iphonesimulator');
            report(same(tried, [
                { name: 'App', moduleName: 'App', productsFolder: 'Debug-iphonesimulator' },
                { name: 'LocalKit/LocalKit', moduleName: 'LocalKit', productsFolder: 'Debug-iphonesimulator' },
                { name: 'Tools/Tool-product', moduleName: 'Tool', productsFolder: 'Debug-iphonesimulator' },
                { name: 'MacOnly', moduleName: 'MacOnly', productsFolder: 'Debug' }
            ]), "what a build's end takes from its blocks: for a target that is held its own module name and folder; for a package target that is not held, the module name and folder read off its block when that folder is the destination's, and nothing for one built to another folder, also where a Mac-only project target is built there",
                JSON.stringify(tried.map((entry) => `${entry.name} ${entry.moduleName} ${entry.productsFolder}`)));
        }
        {
            // What an earlier window left.
            const f = fixture();
            const kit = f.target('Kit');
            const main = f.target('Main', ['Kit']);
            const all = [kit, main];
            for (const name of ['Kit', 'Main', 'Gone']) {
                f.write(f.moduleOf(name), 'an earlier window\'s');
                f.write(f.moduleOf(name).replace('.swiftmodule', '.madefrom'), 'x');
            }
            f.write(f.moduleOf('Kit', 'Debug'), 'for the Mac');
            f.deliver('Kit');
            const dead = spawnSync('/usr/bin/true').pid;
            fs.mkdirSync(path.join(f.modulesRoot, `staging-${dead}-abcdef`), { recursive: true });
            fs.mkdirSync(path.join(f.modulesRoot, `staging-${process.pid}-abcdef`), { recursive: true });
            f.standIns.started(all);
            report(same(f.made(), ['Main']) && !fs.existsSync(f.moduleOf('Kit').replace('.swiftmodule', '.madefrom')),
                "at the start a module found for a target the products folder holds one of, and one that is no target's, are removed with what lies beside them; one for a target still missing stays", f.made().join(', '));
            report(same(f.made('Debug'), ['Kit']), 'the folder of another products folder is left as it is');
            report(same(f.staging(), [`staging-${process.pid}-abcdef`]), 'a staging folder of a process that is gone is removed, one of a live process stays', f.staging().join(', '));
        }
        {
            // Per scheme: one scheme's good build leaves what another's failed build left missing, and its modules.
            const f = fixture();
            const kit = f.target('Kit');
            const main = f.target('Main', ['Kit']);
            const far = f.target('Far');
            const all = [kit, main, far];
            f.standIns.buildEnded({ ...compiled(['Kit', 'Main']), scheme: 'Main' }, all);
            await f.standIns.prepare(['Main'], () => all);
            report(same(f.made(), ['Kit']), "the selected scheme's failed build leaves a target without a module, which is made", f.made().join(', '));
            f.standIns.buildEnded({ ...compiled(['Far'], 0), scheme: 'Far' }, all);
            report(same(f.made(), ['Kit']), "another scheme's build that ended well leaves it, and its module, where today it would remove both", f.made().join(', '));
            f.saved(kit.sources[0]);
            await f.standIns.prepare(['Main'], () => all);
            report(f.state.emits.length === 2, 'and the target is still taken for missing: a saved source makes its module again', `${f.state.emits.length} emit(s)`);
            f.standIns.buildEnded({ ...compiled(['Kit', 'Main'], 0), scheme: 'Main' }, all);
            report(same(f.made(), []), "the selected scheme's own build that ends well removes it: missing for no scheme any more", f.made().join(', '));
        }
        {
            // "Builds compile nothing", per scheme.
            const f = fixture();
            const kit = f.target('Kit');
            const main = f.target('Main', ['Kit']);
            const all = [kit, main];
            f.standIns.buildEnded({ ...nothingCompiled, scheme: 'Main' }, all);
            await f.standIns.prepare(['Main'], () => all);
            report(same(f.made(), ['Kit']), "where the selected scheme's builds compile nothing, a module is made for what its target depends on", f.made().join(', '));
            f.standIns.buildEnded({ ...compiled(['Other'], 0), scheme: 'Other' }, all);
            report(same(f.made(), ['Kit']), "another scheme's build that compiles leaves that state on, and the module made under it", f.made().join(', '));
            f.standIns.buildEnded({ compiled: false, exitCode: 70, tried: [], scheme: 'Other' }, all);
            f.standIns.buildEnded({ ...compiled(['Kit', 'Main'], 0), scheme: 'Main' }, all);
            report(same(f.made(), ['Kit']), "while another scheme's builds compile nothing, a good build of the selected one removes no module either", f.made().join(', '));
            f.standIns.buildEnded({ ...compiled(['Other'], 0), scheme: 'Other' }, all);
            f.standIns.buildEnded({ ...compiled(['Kit', 'Main'], 0), scheme: 'Main' }, all);
            report(same(f.made(), []), 'once each scheme has compiled again, the module goes', f.made().join(', '));
        }
        {
            // Another selected scheme: the other schemes' state is forgotten, and the new scheme's next build decides.
            const f = fixture();
            const kit = f.target('Kit');
            const main = f.target('Main', ['Kit']);
            const all = [kit, main];
            f.standIns.buildEnded({ ...nothingCompiled, scheme: 'Old' }, all);
            await f.standIns.prepare(['Main'], () => all);
            report(same(f.made(), ['Kit']), "where the scheme selected before builds nothing, a module is made", f.made().join(', '));
            f.standIns.keepSchemes(new Set(['New']));
            f.standIns.buildEnded({ ...compiled(['Kit', 'Main'], 0), scheme: 'New' }, all);
            report(same(f.made(), []), "another scheme selected: what the old one's builds left is forgotten, and the new one's good build removes the module", f.made().join(', '));
        }
        {
            // The modules' maker says when a scheme's builds come to compile nothing and when they compile again, once each.
            const f = fixture();
            const all = [f.target('Kit')];
            f.standIns.buildEnded({ ...nothingCompiled, scheme: 'App' }, all);
            f.standIns.buildEnded({ ...nothingCompiled, scheme: 'App' }, all);
            const nothingLines = f.state.log.filter((line) => /the builds of App compile nothing/.test(line)).length;
            f.standIns.buildEnded({ ...compiled(['Kit'], 0), scheme: 'App' }, all);
            f.standIns.buildEnded({ ...compiled(['Kit'], 0), scheme: 'App' }, all);
            const againLines = f.state.log.filter((line) => /the builds of App compile again/.test(line)).length;
            report(nothingLines === 1 && againLines === 1, "the modules' maker says once when a scheme's builds come to compile nothing, and once when they compile again",
                `${nothingLines}, ${againLines}`);
        }
        {
            // A build of the scheme selected before that ends after the switch: it puts nothing back.
            const f = fixture();
            const kit = f.target('Kit');
            const main = f.target('Main', ['Kit']);
            const all = [kit, main];
            const startedBefore = f.standIns.buildStarting();
            f.standIns.keepSchemes(new Set(['New']));
            f.standIns.buildEnded({ ...nothingCompiled, scheme: 'Old', epoch: startedBefore }, all);
            const left = await f.standIns.prepare(['Main'], () => all);
            report(left === false && f.state.emits.length === 0 && f.state.servedAsked === 0 && f.standIns.epoch === startedBefore + 1,
                "a build that started before another scheme was selected and ends after it says nothing: no state is put back, and a look answers from memory",
                `${f.state.emits.length} emit(s), served asked ${f.state.servedAsked} time(s)`);
            const startedAfter = f.standIns.buildStarting();
            f.standIns.buildEnded({ ...nothingCompiled, scheme: 'New', epoch: startedAfter }, all);
            await f.standIns.prepare(['Main'], () => all);
            report(same(f.made(), ['Kit']), "while one that started after it is taken in", f.made().join(', '));
        }
        {
            // Without a scheme, as every build was told before: one scheme, as today.
            const f = fixture();
            const kit = f.target('Kit');
            const main = f.target('Main', ['Kit']);
            const all = [kit, main];
            f.standIns.buildEnded(compiled(['Kit', 'Main']), all);
            await f.standIns.prepare(['Main'], () => all);
            f.standIns.buildEnded(compiled(['Kit', 'Main'], 0), all);
            report(same(f.made(), []), 'a build that names no scheme is one scheme, as before');
        }
    } finally {
        for (const made of fixtures) { made.remove(); }
    }
}

async function checkPackageSchemes() {
    console.log("a local package's own schemes for a file of it that nothing serves");
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vsxcode-prepare-packages-')));
    try {
        // The scheme files a package keeps: shared, the user's own, one of each name, only the package's own targets.
        const pkg = path.join(root, 'Workspace', 'Pkg');
        const shared = path.join(pkg, '.swiftpm', 'xcode', 'xcshareddata', 'xcschemes');
        const own = path.join(pkg, '.swiftpm', 'xcode', 'xcuserdata', 'me.xcuserdatad', 'xcschemes');
        fs.mkdirSync(shared, { recursive: true });
        fs.mkdirSync(own, { recursive: true });
        const reference = (name, container = 'container:') => `<BuildableReference BuildableIdentifier = "primary" BlueprintName = "${name}" ReferencedContainer = "${container}">`;
        fs.writeFileSync(path.join(shared, 'Checks.xcscheme'), `<Scheme>${reference('PkgTests')}${reference('App', 'container:App.xcodeproj')}</Scheme>`);
        fs.writeFileSync(path.join(shared, 'Plan.xcscheme'), '<Scheme><TestPlanReference reference = "container:../Plans/All.xctestplan" default = "YES"></TestPlanReference></Scheme>');
        fs.mkdirSync(path.join(root, 'Workspace', 'Plans'), { recursive: true });
        fs.writeFileSync(path.join(root, 'Workspace', 'Plans', 'All.xctestplan'), JSON.stringify({ testTargets: [{ target: { containerPath: 'container:', name: 'PlannedTests' } },
            { target: { containerPath: 'container:App.xcodeproj', name: 'AppTests' } }] }));
        fs.writeFileSync(path.join(own, 'Checks.xcscheme'), `<Scheme>${reference('MoreTests')}</Scheme>`);
        fs.writeFileSync(path.join(own, 'Mine.xcscheme'), `<Scheme>${reference('Pkg')}</Scheme>`);
        fs.mkdirSync(path.join(shared, 'Broken.xcscheme'));
        const read = readPackageSchemeFiles(pkg, 'me');
        const shown = Object.fromEntries([...read].sort(([left], [right]) => (left < right ? -1 : 1)).map(([name, targets]) => [name, [...targets].sort()]));
        report(same(shown, { Checks: ['MoreTests', 'PkgTests'], Mine: ['Pkg'], Plan: ['PlannedTests'] }),
            "a package's scheme files: shared and the user's own, one of each name, the package's own targets, a test plan's relative to the package (also one that climbs out of it), an unreadable file naming nothing",
            JSON.stringify(shown));
        report(readPackageSchemeFiles(path.join(root, 'Nothing'), 'me').size === 0, 'a package with no scheme files has none');

        // The package of a file.
        const key = (file) => file.normalize('NFC').toLowerCase();
        const workspace = '/w';
        const folders = ['/w/Pkg', '/w/Pkg/Nested', '/w/Pkg2', '/outside/Kit'];
        const of = (file) => packageOfFile(file, folders, workspace, key);
        report(same(of('/w/Pkg/Tests/PkgTests/A.swift'), { folder: '/w/Pkg', relative: 'Tests/PkgTests/A.swift' }), 'a file of a package: the package and its path within it');
        report(same(of('/w/Pkg/Nested/Sources/B.swift'), { folder: '/w/Pkg/Nested', relative: 'Sources/B.swift' }), 'the nearest package that holds it');
        report(same(of('/w/Pkg2/C.swift'), { folder: '/w/Pkg2', relative: 'C.swift' }), 'not a sibling folder whose name begins alike');
        report(of('/w/Pkg/Package.swift') === undefined && of('/w/Pkg/Package@swift-5.9.swift') === undefined && of('/w/Pkg/Sources/Package.swift') !== undefined,
            "not the package's manifest at its root, also one for a version of the tools; a source of that name below is one");
        report(of('/w/Pkg/.build/checkouts/D.swift') === undefined && of('/w/Pkg/.swiftpm/E.swift') === undefined, "not under the package's .build or .swiftpm");
        report(of('/w/Other/F.swift') === undefined && of('/outside/Kit/G.swift') === undefined && of('/w/Pkg/README.md') === undefined,
            'none outside every package, none outside the workspace folder, none for a file that is no Swift file');
        report(same(of('/W/pkg/Tests/H.swift'), { folder: '/w/Pkg', relative: 'Tests/H.swift' }), 'paths compared in the form given, the path within the package as the file spells it');
        report(isManifestName('Package.swift') && isManifestName('Package@swift-6.0.swift') && !isManifestName('Packages.swift'), 'which names are a manifest');

        // The candidates' order.
        const schemes = new Map([['Zed', new Set(['Checks'])], ['Alpha', new Set(['Lib'])], ['Empty', new Set()], ['Beta', new Set(['Other'])]]);
        report(same(packageSchemeCandidates(schemes, path.join('Checks', 'Sub', 'X.swift')), ['Zed', 'Alpha', 'Beta']),
            "a scheme naming a folder on the file's path first, then the others by name; one that names no target is none",
            JSON.stringify(packageSchemeCandidates(schemes, path.join('Checks', 'Sub', 'X.swift'))));
        report(same(packageSchemeCandidates(schemes, path.join('Sources', 'X.swift')), ['Alpha', 'Beta', 'Zed']), 'with no such folder, by name alone');

        // What a build said.
        // Of the build's last try: which lines are refusals is the coordinator's reading (checkWhatABuildSays).
        const verdict = (exitCode, compiled, refused = false) => packageBuildVerdict({ exitCode, compiled, refused });
        report(verdict(0, true) === 'built' && verdict(0, false) === 'built' && verdict(0, false, true) === 'built', 'a build that ended well built');
        report(verdict(66, false, true) === 'refused' && verdict(65, false, true) === 'refused' && verdict(70, false, true) === 'refused',
            'refused: xcodebuild refused the scheme and no compiler ran');
        report(verdict(65, true, true) === 'failed' && verdict(65, false) === 'failed' && verdict(74, false) === 'failed' && verdict(null, false) === 'failed'
            && verdict(null, false, true) === 'failed',
            'failed: a compile error (exit 65 with a compiler run), a failure at planning, packages, a signal');

        // The decisions.
        const log = [];
        let reads = 0;
        const decisions = createPackageSchemes({
            user: () => 'me', key, log: (message) => log.push(message),
            read: () => { reads += 1; return new Map([['A', new Set(['Lib'])], ['B', new Set(['Tests'])]]); }
        });
        const file = { folder: '/w/Pkg', relative: 'Checks/X.swift' };
        const first = decisions.decide(file, '/w/Pkg/Checks/X.swift', 'Pkg/Checks/X.swift');
        decisions.dropped('A', '/w/Pkg/Checks/X.swift', 'Pkg/Checks/X.swift');
        decisions.dropped('A', '/W/pkg/Checks/X.swift', 'Pkg/Checks/X.swift');
        const second = decisions.decide(file, '/w/Pkg/Checks/X.swift', 'Pkg/Checks/X.swift');
        const other = decisions.decide({ folder: '/w/Pkg', relative: 'Checks/Y.swift' }, '/w/Pkg/Checks/Y.swift', 'Pkg/Checks/Y.swift');
        decisions.dropped('B', '/w/Pkg/Checks/X.swift', 'Pkg/Checks/X.swift');
        const none = decisions.decide(file, '/w/Pkg/Checks/X.swift', 'Pkg/Checks/X.swift');
        decisions.decide(file, '/w/Pkg/Checks/X.swift', 'Pkg/Checks/X.swift');
        report(first === 'A' && second === 'B' && other === 'A' && none === undefined, 'the first candidate not dropped for the file; drops are per file', `${first} ${second} ${other} ${none}`);
        report(log.filter((line) => /left Pkg\/Checks\/X\.swift unserved/.test(line)).length === 2 && log.filter((line) => /no scheme of the package Pkg builds Pkg\/Checks\/X\.swift/.test(line)).length === 1,
            'a drop is said once per scheme and file, and that no scheme builds the file once', JSON.stringify(log));
        decisions.served('B', '/w/Pkg/Checks/Y.swift', 'Pkg/Checks/Y.swift');
        decisions.served('B', '/w/Pkg/Checks/Y.swift', 'Pkg/Checks/Y.swift');
        report(log.filter((line) => /Pkg\/Checks\/Y\.swift is served now, by B/.test(line)).length === 1, 'that a file is served now is said once');
        report(reads === 1, "a package's scheme files are read once until forgotten", `${reads}`);
        decisions.forget();
        const again = decisions.decide(file, '/w/Pkg/Checks/X.swift', 'Pkg/Checks/X.swift');
        decisions.dropped('A', '/w/Pkg/Checks/X.swift', 'Pkg/Checks/X.swift');
        decisions.dropped('B', '/w/Pkg/Checks/X.swift', 'Pkg/Checks/X.swift');
        decisions.decide(file, '/w/Pkg/Checks/X.swift', 'Pkg/Checks/X.swift');
        report(again === 'A' && reads === 2 && log.filter((line) => /no scheme of the package Pkg builds Pkg\/Checks\/X\.swift/.test(line)).length === 2,
            'forgotten: the files read anew, the candidates taken again, the line said again', `${again} ${reads}`);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }

    // Whether the output is current for a command that need not be the one a build would run now.
    {
        const { state, prepare } = coordinator();
        const first = state.command.commandLine;
        report(!prepare.currentFor(first), 'nothing built: the output is current for no command');
        const asked = watch(prepare.prepare());
        await ticks();
        report(!prepare.currentFor(first), 'not while a build of it runs');
        state.builds[0].end(0);
        await ticks();
        report(asked.done && prepare.currentFor(first) && !prepare.currentFor('another build-for-testing'), 'a completed build: current for its own command alone');
        state.command = commandFor('another');
        report(prepare.currentFor(first), 'also once the command a build would run is another');
        prepare.changed();
        report(!prepare.currentFor(first), 'not after a change');
        const refused = watch(prepare.prepare());
        await ticks();
        state.builds[1].end(66);
        await ticks();
        report(refused.done && prepare.currentFor('another build-for-testing'), 'a build refused before any compiler ran completes, and is current for its command');
    }
}

(async () => {
    await checkCoordinator();
    await checkWhatABuildSays();
    await checkStandIns();
    await checkFrontScheme();
    await checkPackageSchemes();
    await checkRunner();
    await checkActivity();
    await checkTerminal();
    await checkEditorBuild();
    if (failures > 0) {
        console.log(`\n${failures} prepare check failure(s).`);
        process.exit(1);
    }
    console.log('\nPrepare check OK.');
})().catch((error) => {
    console.error(error.stack || error);
    process.exit(1);
});
