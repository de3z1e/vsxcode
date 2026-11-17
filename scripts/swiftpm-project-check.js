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
 * Package mode also undoes what the in-memory mode may have written for it: where workspace state says VSXcode turned
 * the Swift extension's language server off (`swift.sourcekit-lsp.disable` in the workspace settings) and the entry
 * is still on, the pass writes the destination's arguments, then removes the entry, and restarts nothing; an entry
 * VSXcode did not write is left alone; a mark whose entry is gone or changed is only cleared; a removal VS Code
 * refuses keeps the mark.
 *
 * Usage: npm run test:swiftpm-project
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { runSteps, hashFiles, changedFiles, SYNC_WATCHERS } = require('./lib/extension-harness.js');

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
/** The Swift extension's switch for its language server, and the workspace state that says VSXcode wrote it (in in-memory mode). */
const SERVER_OFF = 'swift.sourcekit-lsp.disable';
const TURNED_OFF_KEY = 'swiftExtensionServerTurnedOff';

// ── Parent: fixtures and assertions ──────────────────────────────────────────────────

// SyncApp in the JSON format: Xcode's conversion of pbxproj/synchronized.txt.
const SYNC_APP_JSON = fs.readFileSync(path.join(FIXTURES, 'xcproj', 'synchronized.xcproj.txt'), 'utf8');
const SYNC_APP_PBXPROJ = fs.readFileSync(path.join(FIXTURES, 'pbxproj', 'synchronized.txt'), 'utf8');

/** `text` with `from` replaced by `to`, which must occur exactly once. */
function replaceOnce(text, from, to) {
    const count = text.split(from).length - 1;
    if (count !== 1) { throw new Error(`the fixture holds ${count} of ${JSON.stringify(from)}, not one`); }
    return text.replace(from, () => to);
}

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
    } else if (kind === 'ordinary') {
        write('SyncApp.xcodeproj/project.pbxproj', fs.readFileSync(path.join(FIXTURES, 'pbxproj', 'synchronized.txt'), 'utf8'));
        write('SyncApp/ContentView.swift', 'struct ContentView {}\n');
        write('Extras/Helper.swift', 'enum Helper {}\n');
        write('Package.swift', '// swift-tools-version:5.9\nimport PackageDescription\n\nlet package = Package(name: "SyncApp")\n');
        // With a config file the profile is set to local, a state update the check can see; the default, global, is a no-op.
        write('.vscode/.swift-format', '{\n    "version": 1,\n    "lineLength": 120\n}\n');
    } else {
        // No project yet; the scenario creates one. The config file makes the profile step visible, as above.
        write('.vscode/.swift-format', '{\n    "version": 1,\n    "lineLength": 120\n}\n');
    }
    return { root, statePath: path.join(root, '..', `${path.basename(root)}-state.json`) };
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
        name: 'ordinary project: no dialog, everything as before',
        run() {
            const workspace = makeWorkspace('ordinary');
            const [open] = runSteps(workspace, [{ kind: 'activate' }]);
            const expect = expectations('open');
            checkNoCrash(open, expect);
            expect.that(of(open, 'dialog').length === 0, 'showed the SwiftPM dialog');
            expect.that(SYNC_WATCHERS.every((glob) => syncWatchers(open).includes(glob)), `sync watchers not started (${syncWatchers(open)})`);
            expect.that(of(open, 'setting').some((event) => event.key === 'terminal.integrated.commandsToSkipShell'), 'terminal skip list not updated');
            expect.that(of(open, 'state').some((event) => event.key === 'buildTaskConfig'), 'build tasks not configured');
            expect.that(of(open, 'state').some((event) => event.key === 'swiftFormatProfileMode'), 'swift-format profile not set');
            expect.that(open.changed.includes('Package.swift'), 'Package.swift not regenerated');
            return { workspace, problems: expect.problems, logs: [open] };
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
            const [open] = runSteps(workspace, [{ kind: 'activate', answers: [null] }]);
            const [reopen] = runSteps(workspace, [{ kind: 'activate', answers: [null] }]);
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
            const [open, added] = runSteps(workspace, [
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
            const [reopen, generateFully, restore, generateKeep] = runSteps(workspace, [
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
            const [open] = runSteps(workspace, [{ kind: 'activate', answers: [FULLY] }]);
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
            const workspace = makeWorkspace('ordinary');
            // A block an earlier version wrote into the Swift extension's server arguments, which VSXcode moves out when it can.
            const developerDir = spawnSync('/usr/bin/xcode-select', ['-p'], { encoding: 'utf8' }).stdout.trim();
            const { sourceKitLSPArguments } = require(path.join(__dirname, '..', 'out', 'utils', 'sourceKitLSP.js'));
            fs.writeFileSync(path.join(workspace.root, '.vscode', 'settings.json'),
                JSON.stringify({ 'swift.sourcekit-lsp.serverArguments': [...sourceKitLSPArguments('simulator', developerDir, '17.0'), '--the-user-own'] }, null, 4));
            const simulator = availableSimulatorName();
            const expect = expectations('without');
            const [open, picked] = runSteps(workspace, [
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
            const withIt = makeWorkspace('ordinary');
            fs.copyFileSync(path.join(workspace.root, '.vscode', 'settings.json'), path.join(withIt.root, '.vscode', 'settings.json'));
            const [there] = runSteps(withIt, [{ kind: 'activate' }]);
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
            const workspace = makeWorkspace('ordinary');
            const globalStatePath = `${workspace.statePath}.global.json`;
            const expect = expectations('buttons');
            const options = { missingExtensions: [SWIFT_EXTENSION], globalStatePath };
            const [shown] = runSteps(workspace, [{ kind: 'activate', notices: [{ answer: SHOW_EXTENSION, when: 'Swift extension' }] }], options);
            const [dismissed] = runSteps(workspace, [{ kind: 'activate', notices: [{ answer: NOT_AGAIN, when: 'Swift extension' }] }], options);
            const [later] = runSteps(workspace, [{ kind: 'activate' }], options);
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
            const workspace = makeWorkspace('ordinary');
            const expect = expectations('appears');
            const [open, appeared, again] = runSteps(workspace, [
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
        name: "package mode after VSXcode turned the Swift extension's server off: the entry goes, after the arguments and with no restart",
        run() {
            const expect = expectations('server back');
            const made = [];
            const prepared = (settings, state) => {
                const workspace = makeWorkspace('ordinary');
                if (settings) { fs.writeFileSync(path.join(workspace.root, '.vscode', 'settings.json'), JSON.stringify(settings, null, 4)); }
                if (state) { fs.writeFileSync(workspace.statePath, JSON.stringify(state)); }
                made.push(workspace);
                return workspace;
            };
            const stored = (workspace) => { try { return JSON.parse(fs.readFileSync(workspace.statePath, 'utf8')); } catch { return {}; } };
            const serverWrites = (result) => of(result, 'setting').filter((event) => event.key === SERVER_OFF);
            const restarts = (result) => of(result, 'command').filter((event) => event.id === 'swift.restartLSPServer');

            // The entry and the mark, as the choice in in-memory mode left them.
            const marked = prepared({ [SERVER_OFF]: true }, { [TURNED_OFF_KEY]: true });
            const [back] = runSteps(marked, [{ kind: 'activate' }]);
            checkNoCrash(back, expect);
            const keys = swiftSettings(back);
            expect.that(serverWrites(back).length === 1 && serverWrites(back)[0].removed === true,
                `the entry was updated ${serverWrites(back).length} time(s): ${JSON.stringify(serverWrites(back))}`);
            expect.that(keys.includes('swift.buildArguments') && keys.indexOf('swift.buildArguments') < keys.indexOf(SERVER_OFF), `the settings were written in the order ${keys}`);
            expect.that(restarts(back).length === 0, `the language server was restarted ${restarts(back).length} time(s) by the pass that turned it back on`);
            expect.that(!(TURNED_OFF_KEY in stored(marked)), 'the mark was not cleared');
            expect.that(logLines(back, `removed ${SERVER_OFF}, which VSXcode wrote here`).length === 1, 'the log does not say once that the entry was removed');

            // The control: with neither, the pass writes the arguments and restarts, so a restart is something the check sees.
            const plain = prepared(undefined, undefined);
            const [usual] = runSteps(plain, [{ kind: 'activate' }]);
            checkNoCrash(usual, expect);
            expect.that(swiftSettings(usual).includes('swift.buildArguments') && serverWrites(usual).length === 0 && restarts(usual).length >= 1,
                `without the entry the pass wrote ${swiftSettings(usual)} and restarted ${restarts(usual).length} time(s)`);

            // The entry without the mark: the user's own, or one that came with the checkout.
            const theirs = prepared({ [SERVER_OFF]: true }, undefined);
            const [left] = runSteps(theirs, [{ kind: 'activate' }]);
            checkNoCrash(left, expect);
            expect.that(serverWrites(left).length === 0, 'an entry VSXcode did not write was updated');
            expect.that(logLines(left, `${SERVER_OFF} is on and VSXcode did not write it`).length === 1, 'the log does not say once that the language server stays off');

            // The mark without the entry, and with an entry the user changed: theirs now.
            const stale = [];
            for (const settings of [undefined, { [SERVER_OFF]: false }]) {
                const workspace = prepared(settings, { [TURNED_OFF_KEY]: true });
                const [forgot] = runSteps(workspace, [{ kind: 'activate' }]);
                checkNoCrash(forgot, expect);
                expect.that(serverWrites(forgot).length === 0, `with ${JSON.stringify(settings)} in the settings the entry was updated`);
                expect.that(!(TURNED_OFF_KEY in stored(workspace)), `with ${JSON.stringify(settings)} in the settings the mark was kept`);
                stale.push(forgot);
            }

            // A removal VS Code refuses: the mark stays, for the next pass.
            const refused = prepared({ [SERVER_OFF]: true }, { [TURNED_OFF_KEY]: true });
            const [kept] = runSteps(refused, [{ kind: 'activate' }], { failingSettings: [SERVER_OFF] });
            checkNoCrash(kept, expect);
            expect.that(serverWrites(kept).length === 0 && stored(refused)[TURNED_OFF_KEY] === true, 'a removal that was refused cleared the mark');
            expect.that(logLines(kept, `could not remove ${SERVER_OFF}`).length >= 1, 'the log does not say that the removal was refused');

            for (const workspace of made.slice(1)) {
                fs.rmSync(workspace.root, { recursive: true, force: true });
                fs.rmSync(workspace.statePath, { force: true });
            }
            return { workspace: made[0], problems: expect.problems, logs: [back, usual, left, ...stale, kept] };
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
            const workspace = makeWorkspace('ordinary');
            // The JSON file names another deployment version, so the regeneration after the switch shows in Package.swift.
            const json = replaceOnce(SYNC_APP_JSON, '"IPHONEOS_DEPLOYMENT_TARGET": "18.0"', '"IPHONEOS_DEPLOYMENT_TARGET": "16.0"');
            const [open, checkout, save, second, again, removed] = runSteps(workspace, [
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
    let failures = 0;
    for (const scenario of SCENARIOS) {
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
        if (outcome.workspace) {
            fs.rmSync(outcome.workspace.root, { recursive: true, force: true });
            fs.rmSync(outcome.workspace.statePath, { force: true });
        }
    }
    if (failures > 0) {
        console.log(`\n${failures} scenario(s) failed.`);
        process.exitCode = 1;
        return;
    }
    console.log('\nSwiftPM project check OK.');
}

main();
