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
 * for another selection is stopped, not waited for. A scheme xcodebuild refuses for testing is built by the Build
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
 * The sections on the Build button's own background command and on the conditions for My Mac and a device check
 * code that is no longer called and goes with it.
 *
 * Needs no Xcode.
 *
 * Usage: npm run test:prepare
 */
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
const { createDriverReader } = require(path.join(OUT, 'buildServer/xcodeArguments.js'));
const { UserActivity } = require(path.join(OUT, 'utils/userActivity.js'));
const { TaskTerminal } = require(path.join(OUT, 'providers/taskProvider.js'));
const { backgroundBuildAllowed, backgroundBuildCommandLine, buildCommandLine, buildForTestingCommandLine, builtAppSignaturePath, editorBuildCommandLine } = require(path.join(OUT, 'generators/buildTasks.js'));
const { editorBuildStampPath, editorDerivedDataPath, editorProductsRoot, indexPathForWorkspace, registeredAppsRecordPath } = require(path.join(OUT, 'utils/destination.js'));

let failures = 0;
function report(ok, label, detail) {
    console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}${detail !== undefined && detail !== '' ? `  (${detail})` : ''}`);
    if (!ok) { failures += 1; }
}

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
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
function coordinator({ stamped = false, stamps = new Set(), lateReportMs = 0, reads = false, slowFirstLaunch = false, registeredLateMs = 3600000 } = {}) {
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
            const read = { reader: createDriverReader(), ended: 0 };
            state.readers.push(read);
            return {
                write: (bytes) => read.reader.write(bytes),
                ended: () => {
                    read.ended += 1;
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
        const started = prepare.userStarting();
        state.busy = false;
        prepare.userEnded('build', started.token, true);
        await ticks();
        report(state.builds.length === 1 && state.looks === 0, 'when it ends the owed build starts, and the files are not asked to look for the user\'s build alone',
            `${state.builds.length} build(s), ${state.looks} look(s)`);
        state.builds[0].end();
        await ticks();
        report(state.looks === 1, 'they look again when the owed build has ended');
        const again = prepare.userStarting();
        prepare.userEnded('build', again.token, true);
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
        prepare.userEnded('build', undefined, true);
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
        const started = prepare.userStarting();
        const ready = watch(started.ready);
        await ticks();
        report(state.builds[0].stopAsked && !ready.done && !request.done, "a build of the user's stops the running one, and waits while its process is still there");
        state.builds[0].gone();
        await ticks();
        report(ready.done && !request.done && state.builds.length === 1, 'once it is gone the user may start; the request that waited for the build still waits, for nothing is built', `${state.builds.length} build(s)`);
        report(/background build stopped after [\d.]+ s: your build starts/.test(state.log.join('\n')), 'the log says why it was stopped');
        report(!state.stamps.has(state.command.stamp), 'a stopped build leaves no stamp');
        state.busy = false;
        prepare.userEnded('build', started.token, true);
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
        const build = prepare.userStarting();
        prepare.userEnded('build', build.token, true);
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
        state.command = other;
        prepare.changed();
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
        prepare.changed();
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
        prepare.userEnded('build', undefined, true);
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
        report(state.builds.length === 0, 'a selection that changed while that check was open starts nothing: the next request asks for the new one');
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
        await started.ready;
        await ticks();
        const line = state.log.find((entry) => /background build stopped/.test(entry)) || '';
        report(/stopped after [\d.]+ s: your build starts; 1 driver line\(s\) read$/.test(line) && state.readers[0].ended === 1,
            "a stopped build's log line counts the driver lines it had printed whole", line);
        prepare.userEnded('build', started.token, true);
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
        await started.ready;
        report(state.unregistered.length === 2, 'and after one that was stopped as well', `${state.unregistered.length}`);
        prepare.userEnded('build', started.token, true);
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
        prepare.userEnded('build', undefined, true);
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
}

async function checkActivity() {
    console.log("what the user has under way");
    {
        const activity = new UserActivity();
        const bracket = activity.begin('build');
        report(bracket.ready === undefined && activity.active === true, 'with nothing listening there is nothing to wait for, and the activity counts');
        bracket.end(true);
        bracket.end(true);
        const second = activity.begin('use');
        report(activity.active === true, 'an end called twice counts once');
        second.end(true);
        report(activity.active === false, 'and nothing is under way after the last end');
    }
    {
        const activity = new UserActivity();
        const heard = [];
        let release;
        const listener = {
            starting: () => { heard.push('starting'); return { ready: new Promise((resolve) => { release = resolve; }), token: 7 }; },
            ended: (kind, token, ranToItsEnd) => heard.push(`ended ${kind} ${token} ${ranToItsEnd}`)
        };
        const remove = activity.listen(listener);
        const bracket = activity.begin('build-for-testing');
        const ready = watch(bracket.ready);
        await ticks();
        report(heard.join() === 'starting' && !ready.done && activity.active, 'a listener is asked before the activity starts, which waits for it');
        release();
        await ticks();
        bracket.end(false);
        report(ready.done && heard[1] === 'ended build-for-testing 7 false', 'and hears its end with the token it gave', heard[1]);

        // One that began before the listener, and one whose listener was replaced.
        const quiet = new UserActivity();
        const early = quiet.begin('build');
        quiet.listen(listener);
        early.end(true);
        report(heard[2] === 'ended build undefined true', 'an activity that began before the listener ends without a token', heard[2]);
        const other = { starting: () => ({ ready: Promise.resolve(), token: 1 }), ended: (kind, token) => heard.push(`other ${token}`) };
        const replaced = activity.begin('build');
        activity.listen(other);
        replaced.end(true);
        report(heard[4] === 'other undefined', 'and so does one whose listener was replaced meanwhile', heard[4]);
        remove();
        const kept = activity.begin('build');
        kept.end(true);
        report(heard[5] === 'other 1', 'a listener removes only itself', heard[5]);

        const failing = new UserActivity();
        failing.listen({ starting: () => { throw new Error('no'); }, ended: () => { throw new Error('no'); } });
        const held = failing.begin('build');
        held.end(true);
        report(held.ready === undefined && failing.active === false, "a listener that fails never holds the user's build");
    }
    {
        // What a build prints: only while something listens that reads it, and only for a build.
        const silent = new UserActivity();
        const unheard = silent.begin('build');
        report(unheard.output === undefined, 'with nothing listening a bracket takes no output');
        unheard.end(true);
        silent.listen({ starting: () => ({ ready: Promise.resolve(), token: 0 }), ended: () => undefined });
        const unread = silent.begin('build');
        report(unread.output === undefined, 'nor with a listener that reads none');
        unread.end(true);

        const activity = new UserActivity();
        const got = [];
        activity.listen({ starting: () => ({ ready: Promise.resolve(), token: 0, output: (bytes) => got.push(bytes) }), ended: () => undefined });
        const takes = ['build', 'build-for-testing', 'other-build', 'use'].map((kind) => {
            const bracket = activity.begin(kind);
            const taking = typeof bracket.output === 'function';
            bracket.end(true);
            return `${kind} ${taking}`;
        });
        report(takes.join(', ') === 'build true, build-for-testing true, other-build true, use false', "with one that reads, every build's bracket takes it and a run's does not", takes.join(', '));
        const bracket = activity.begin('build');
        const bytes = Buffer.from('a line\n');
        bracket.output(bytes);
        bracket.end(true);
        report(got.length === 1 && got[0] === bytes, 'the bytes reach the listener as they were given');

        const failing = new UserActivity();
        failing.listen({ starting: () => ({ ready: Promise.resolve(), token: 0, output: () => { throw new Error('the reader failed'); } }), ended: () => undefined });
        const held = failing.begin('build');
        let thrown = false;
        try { held.output(Buffer.from('x')); } catch { thrown = true; }
        held.end(true);
        report(!thrown && failing.active === false, 'a listener whose reader fails changes nothing for the caller');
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
        const terminal = new TaskTerminal('exit 0', cwd, { activity: { tracker: activity, kind: 'build' } });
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
            starting: () => ({ ready: new Promise((resolve) => { release = resolve; }), token: 0 }),
            ended: (kind, token, ranToItsEnd) => heard.push(`${kind} ${ranToItsEnd}`)
        });
        const terminal = new TaskTerminal('sleep 29.97924', cwd, { activity: { tracker: activity, kind: 'build' } });
        const code = closed(terminal);
        terminal.open();
        await ticks();
        report(terminal.process === undefined, 'with a background build to wait for it does not start yet');
        terminal.close();
        release();
        report(await code === 0 && terminal.process === undefined && processesNamed('sleep 29.97924') === 0, 'closed during the wait, it never starts its process and reports as a killed one does');
        report(heard.join() === 'build false' && activity.active === false, 'and its activity ends once, as not run', heard.join());
    }
    {
        const activity = new UserActivity();
        const heard = [];
        activity.listen({ starting: () => ({ ready: Promise.resolve(), token: 0 }), ended: (kind, token, ranToItsEnd) => heard.push(`${kind} ${ranToItsEnd}`) });
        const terminal = new TaskTerminal('exit 0', cwd, { activity: { tracker: activity, kind: 'other-build' } });
        const code = closed(terminal);
        terminal.open();
        await code;
        report(heard.join() === 'other-build true', 'a process that ends by itself ends its activity as run to its end', heard.join());

        const killed = new TaskTerminal('sleep 26.62607', cwd, { activity: { tracker: activity, kind: 'use' } });
        const killedCode = closed(killed);
        killed.open();
        await sleep(300);
        killed.close();
        report(await killedCode === 0 && heard[1] === 'use false', 'a killed one as not', heard[1]);

        // A process that can't be started must not leave its activity counted for the rest of the session.
        const failing = new TaskTerminal('exit 0', cwd, { activity: { tracker: activity, kind: 'build' } });
        failing.start = () => { throw new Error('the process could not be started'); };
        const failingCode = closed(failing);
        failing.open();
        report(await failingCode === 1 && heard[2] === 'build false' && activity.active === false,
            'a process that cannot be started after the wait ends its activity and the task as failed', heard[2]);
    }
    {
        const activity = new UserActivity();
        const terminal = new TaskTerminal('exit 0', cwd, { activity: { tracker: activity, kind: 'build' } });
        terminal.start = () => { throw new Error('the process could not be started'); };
        let thrown = false;
        try { terminal.open(); } catch { thrown = true; }
        report(thrown && activity.active === false, 'with nothing listening the failure reaches the caller as before, and nothing stays counted');
    }
    {
        // A build task's output: to the bracket as the process printed it, to the terminal as before.
        const activity = new UserActivity();
        const got = [];
        let fails = false;
        activity.listen({
            starting: () => ({ ready: Promise.resolve(), token: 0, output: (bytes) => { if (fails) { throw new Error('the reader failed'); } got.push(bytes); } }),
            ended: () => undefined
        });
        const run = async (commandLine, kind) => {
            const terminal = new TaskTerminal(commandLine, cwd, { activity: { tracker: activity, kind } });
            const written = [];
            terminal.onDidWrite((text) => written.push(text));
            const code = closed(terminal);
            terminal.open();
            return { code: await code, written: written.join('') };
        };
        const printing = "printf 'one\\ntwo\\n'; sleep 0.2; printf 'three\\n' >&2";
        const build = await run(printing, 'build');
        report(build.code === 0 && Buffer.concat(got).toString() === 'one\ntwo\nthree\n' && build.written === 'one\r\ntwo\r\nthree\r\n',
            "a build task's output reaches the bracket as the process printed it, and the terminal with its line ends turned as before",
            `${JSON.stringify(Buffer.concat(got).toString())}, ${JSON.stringify(build.written)}`);
        got.length = 0;
        const consoleRun = await run("printf 'the app says\\n'", 'use');
        report(consoleRun.code === 0 && got.length === 0 && consoleRun.written === 'the app says\r\n', "a run's console passes nothing on");
        fails = true;
        const unread = await run(`${printing}; exit 6`, 'build');
        report(unread.code === 6 && unread.written === 'one\r\ntwo\r\nthree\r\n', 'and a reader that fails changes neither the terminal\'s text nor the exit code', JSON.stringify(unread));
    }
}

function checkCommandLine() {
    console.log("the background build's command line");
    const simulator = {
        projectFile: 'MyApp.xcodeproj', schemeName: 'MyApp', targetName: 'MyApp', productName: 'MyApp',
        simulatorDevice: 'iPhone', simulatorUdid: '00000000-0000-0000-0000-000000000001', destinationType: 'simulator'
    };
    const app = backgroundBuildCommandLine(simulator, false);
    report(app?.commandLine === buildCommandLine(simulator) && app.action === 'build', "for a simulator it is the Build task's own", app?.commandLine);
    report(!/allowProvisioningUpdates|touch /.test(app?.commandLine || '-allowProvisioningUpdates'), 'which passes no provisioning updates and touches nothing');
    const tests = backgroundBuildCommandLine({ ...simulator, targetName: 'MyAppTests' }, true);
    report(tests?.commandLine === buildForTestingCommandLine({ ...simulator, targetName: 'MyAppTests' }) && tests.action === 'build-for-testing',
        "for a test target the Build for Testing task's own", tests?.commandLine);
    // My Mac and a physical device: the Build task's own without the flag that lets xcodebuild talk to the developer site.
    const FLAG = ' -allowProvisioningUpdates';
    const device = { ...simulator, simulatorDevice: 'My iPhone', simulatorUdid: '00000000-0000000000000002', destinationType: 'device', isPhysicalDevice: true, deviceIdentifier: 'A0000000-0000-0000-0000-000000000002' };
    const mac = { ...simulator, simulatorDevice: 'My Mac', simulatorUdid: '', destinationType: 'mac' };
    for (const [label, config] of [['a physical device', device], ['My Mac', mac]]) {
        const own = buildCommandLine(config);
        const background = backgroundBuildCommandLine(config, false);
        report(own.split(FLAG).length === 2 && background?.commandLine === own.replace(FLAG, '') && background.action === 'build',
            `for ${label} it is the Build task's own without the provisioning flag`, background?.commandLine);
        report(backgroundBuildCommandLine({ ...config, targetName: 'MyAppTests' }, true) === undefined, `and there is none for a test target on ${label}`);
    }
    report(/ -destination "id=00000000-0000000000000002" /.test(backgroundBuildCommandLine(device, false)?.commandLine || ''), 'a device is named as the Build task names it');
    report(/&& touch -c ".*\/Debug\/MyApp\.app"$/.test(backgroundBuildCommandLine(mac, false)?.commandLine || ''), "My Mac's keeps the touch of the built app");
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
            'CODE_SIGNING_ALLOWED=NO', 'VSXCODE_EDITOR_BUILD=YES', '-IDEBuildingContinueBuildingAfterErrors=YES', 'build-for-testing'];
        report(JSON.stringify(words(line)) === JSON.stringify(expected) && line.startsWith('set -eo pipefail; xcodebuild ') && line.endsWith(' build-for-testing 2>&1'),
            `for ${label}: one shape, unsigned, into that folder, each argument reaching xcodebuild as it is whatever characters it holds`, JSON.stringify(words(line)));
        report(!/allowProvisioningUpdates|-sdk |PRODUCT_BUNDLE_IDENTIFIER|touch /.test(line), 'with no provisioning flag, no SDK, no bundle id override and nothing touched');
    }
    report(/ -destination 'generic\/platform=iOS' /.test(editorBuildCommandLine(device, folder, 'build-for-testing')), 'a device is any iOS device: no phone is named');
    const plain = words(editorBuildCommandLine(simulator, folder, 'build'));
    const skipping = words(editorBuildCommandLine(simulator, folder, 'build', true));
    report(plain[plain.length - 1] === 'build' && !plain.includes('-skipPackageUpdates'), "the Build button's action is the same line with `build`");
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

async function checkConditions() {
    console.log('whether a build may start for My Mac or a device');
    const base = { projectFile: 'MyApp.xcodeproj', schemeName: 'MyApp', targetName: 'MyApp', productName: 'MyApp' };
    const simulator = { ...base, simulatorDevice: 'iPhone', simulatorUdid: '00000000-0000-0000-0000-000000000001', destinationType: 'simulator' };
    const device = { ...base, simulatorDevice: 'My iPhone', simulatorUdid: '00000000-0000000000000002', destinationType: 'device', isPhysicalDevice: true, deviceIdentifier: 'A0000000-0000-0000-0000-000000000002' };
    const mac = { ...base, simulatorDevice: 'My Mac', simulatorUdid: '', destinationType: 'mac' };
    report(builtAppSignaturePath(simulator) === undefined
        && String(builtAppSignaturePath(mac)).endsWith('/MyApp/Build/Products/Debug/MyApp.app/Contents/_CodeSignature/CodeResources')
        && String(builtAppSignaturePath(device)).endsWith('/MyApp/Build/Products/Debug-iphoneos/MyApp.app/_CodeSignature/CodeResources'),
        "the signature is looked for in the built app: under Contents for My Mac, at the bundle's top for a device, nowhere for a simulator");
    /** What one decision asked, and its answer. */
    const decide = async (config, signed, usable) => {
        const asked = { files: [], devices: [] };
        const answer = await backgroundBuildAllowed(config, {
            exists: (file) => { asked.files.push(file); return signed; },
            servicesUsable: async (id) => { asked.devices.push(id); return usable; }
        });
        return { answer, asked };
    };
    const noWords = (why) => typeof why === 'string' && why.length > 0 && !/background build/.test(why);
    let { answer, asked } = await decide(simulator, false, false);
    report(answer.allowed === true && asked.files.length === 0 && asked.devices.length === 0, 'a simulator has no conditions, and nothing is asked');
    ({ answer, asked } = await decide(mac, false, true));
    report(answer.allowed === false && noWords(answer.why) && /My Mac/.test(answer.why) && asked.devices.length === 0,
        'My Mac with no signed app: no, with the reason', answer.why);
    ({ answer, asked } = await decide(mac, true, false));
    report(answer.allowed === true && asked.files.length === 1 && asked.files[0] === builtAppSignaturePath(mac) && asked.devices.length === 0,
        'My Mac with a signed app: yes, and no device is asked');
    ({ answer, asked } = await decide(device, false, true));
    report(answer.allowed === false && noWords(answer.why) && asked.devices.length === 0, 'a device with no signed app: no, and the device is not asked', answer.why);
    ({ answer, asked } = await decide(device, true, false));
    report(answer.allowed === false && noWords(answer.why) && /development services/.test(answer.why) && asked.devices.join() === 'A0000000-0000-0000-0000-000000000002',
        'a device with a signed app whose services are not usable: no, asked by its CoreDevice id', answer.why);
    ({ answer, asked } = await decide(device, true, true));
    report(answer.allowed === true && answer.why === undefined, 'a device with a signed app and usable services: yes');
    ({ answer, asked } = await decide({ ...device, deviceIdentifier: undefined }, true, true));
    report(answer.allowed === true && asked.devices.join() === '00000000-0000000000000002', 'a selection without a CoreDevice id is asked by its UDID');
}

(async () => {
    await checkCoordinator();
    await checkRunner();
    await checkActivity();
    await checkTerminal();
    checkCommandLine();
    await checkEditorBuild();
    await checkConditions();
    if (failures > 0) {
        console.log(`\n${failures} prepare check failure(s).`);
        process.exit(1);
    }
    console.log('\nPrepare check OK.');
})().catch((error) => {
    console.error(error.stack || error);
    process.exit(1);
});
