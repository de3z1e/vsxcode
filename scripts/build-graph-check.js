#!/usr/bin/env node
/**
 * Build graph check: does the build graph (src/buildServer/buildGraph.ts) give each target the module name, the
 * Swift source files and the compiler arguments Xcode itself uses?
 *
 * The graph is computed from the project file alone, so every rule in it is a transcription of what Xcode does and
 * rots with Xcode. This check asks Xcode:
 *
 *  - Builds. The fixtures are built for testing with signing off, each into its own DerivedData: the build-graph
 *    fixture (scripts/fixtures/build-graph/: an app, four frameworks, unit tests and a local package) for a
 *    simulator, for a generic iOS device and, through its multi-platform framework, for My Mac; the SwiftUI
 *    fixture, laid out under `SwiftUI Sample` with list items Xcode splits into words (a two-word Swift flag, a
 *    folder with a space referenced bare and quoted), for a simulator and for My Mac; the flag-parity fixture at
 *    Swift 6.0 and 5.0. For every target of
 *    the project Xcode compiled, its Swift driver line and file list must agree with the graph on the module
 *    name, the source set, the semantic flags, the SDK, the triple and every search path. The fixture's recursive
 *    header search path gets more folders under it than the 1,024 Xcode takes from one.
 *    The fixture holds Core Data model bundles in four places (a folder its target owns, the same but excluded,
 *    another target's folder that lists it, a version group in the Sources phase): for each target the bundles
 *    Xcode compiles must be the graph's, momc must get the graph's module name, VSXcode's own momc run must generate
 *    the files Xcode's did, and a file using a generated class must type-check with them and not without.
 *  - Type check. `swiftc -typecheck` with the graph's arguments must pass for each of those targets. The fixture's
 *    files don't compile when a file Xcode leaves out is added or a condition is missing.
 *  - Both formats. Xcode's own conversion of the JSON fixture to a pbxproj must give the same graph.
 *  - Folder types. The folders Xcode treats as one item inside a synchronized folder: the module's list must be
 *    the folder-like types of the selected Xcode's file-type specs plus three measured ones, and with one probe
 *    folder per type, `xcodebuild -dumpPIF` must give the app target the sources the graph gives it.
 *  - Module names. Xcode's `c99extidentifier`, asked for a list of product names and for the edges of every range
 *    of the character table (src/utils/c99Identifier.ts), must equal the module's.
 *  - Package.swift's settings. `generateTargetSettings`' Swift and C entries and log lines for every fixture target,
 *    and for derived projects that hold definitions with values and list items of several words, must equal
 *    scripts/fixtures/build-graph/swift-settings.json.
 *  - List settings as Xcode splits them (no Xcode). The graph's header search paths and Swift flags for a project
 *    whose target, project and configuration names hold spaces, laid out under `List Items/`, must be Xcode 27.2's
 *    recorded answers: words split at spaces outside quotes, quotes and backslashes read, a referenced setting's
 *    words spliced (its `$(inherited)` the level below), a name Xcode sets one word, `**`, `dir/**` and `dir/**\/`
 *    walked, a missing base listed.
 *  - Local projects, when asked for. With VSXCODE_BUILD_GRAPH_CORPUS naming a file whose lines each hold a project
 *    bundle's absolute path, a tab and a scheme (blank and `#` lines skipped), each project is copied without `.git`
 *    into the check's temp folder, so that what the build and the generation write stays out of the project (a link
 *    to a place outside the bundle's folder still leads there), and built there for testing (with `build` where
 *    xcodebuild refuses the scheme for testing, as the editor's builds do), unsigned, for the simulator. Every project
 *    target Xcode compiled must be the graph's on module name, sources, semantic flags, SDK, triple and main file: the
 *    file a module runs from, in place of `-parse-as-library` itself, since Xcode counts the files it generates (asset
 *    symbols beside a lone source make two files and no main file, which the graph gives the one file it serves by
 *    passing `-parse-as-library`). SwiftPM must load the Package.swift package mode generates for the copy, and that
 *    open of the copy must leave its project file byte for byte as it was. The copy,
 *    its DerivedData and its Core Data classes go when the line is done; a failed build's output stays in the temp
 *    folder. Such projects are private: only counts and line numbers are printed. A project whose packages or sources
 *    lie above the bundle's folder, or whose script phase runs git, fails to build in the copy.
 *
 * Usage: npm run test:build-graph          needs a full Xcode 27.2 or later and a simulator on iOS 27 or later
 *        npm run test:build-graph -- --update    rewrites swift-settings.json and stops; review that diff
 *        VSXCODE_BUILD_GRAPH_CORPUS=<file> npm run test:build-graph    also checks the local projects the file lists
 */
// What this check covers, in full (moved from CLAUDE.md):
// `npm run test:build-graph` — Check that the build graph (`src/buildServer/buildGraph.ts`) gives each target the
// module name, Swift sources and compiler arguments Xcode itself uses. It builds for testing, with signing off: the
// fixture in `scripts/fixtures/build-graph/` (an app, four frameworks, unit tests and a local package, in the JSON
// format) for a simulator, for a generic iOS device and, through its multi-platform framework, for My Mac; the SwiftUI
// fixture, laid out under `SwiftUI Sample` with list items Xcode splits into words, for a simulator and for My Mac; the
// flag-parity fixture at Swift 6.0 and 5.0. For every target of the project
// Xcode compiled, its Swift driver line and file list must agree with the graph on the module name, the source set, the
// semantic flags (flag parity's families plus `-parse-as-library` and `-enable-testing`), the SDK, the triple and every
// search path, and `swiftc -typecheck` must pass with the graph's arguments; the fixture's files don't compile when a
// file Xcode leaves out is added or a condition is missing. The fixture's recursive header search path is given more
// folders than the 1,024 Xcode takes from one. It also holds Core Data model bundles in four places (a synchronized
// folder its target owns, the same but in the target's exclusions, another target's folder that lists it for this one,
// a version group in the Sources phase): for each target Xcode built, the bundles its log names in `DataModelCompile`
// must be the graph's `dataModels`, momc must get the graph's module name, VSXcode's own momc run must generate the
// files Xcode's did, and a file using a generated class must type-check with them and not without. Each target's
// `synchronizedFolders` must be the folders it owns or is listed in. Then: Xcode's own conversion of the fixture to a
// pbxproj must give the same graph; a target's dependencies must hold the targets whose product it uses without naming
// them: on the converted fixture with no target naming three of its frameworks, built twice from nothing, Xcode must
// build all three before their users where the app links two of them and one of those copies the third, and the graph
// must give those edges after the named ones, while without the uses Xcode must fail to resolve the app's import and
// the graph give none; and without a build, a product linked and copied is one dependency, a target's own product and a
// reference no target makes give none, a target named and used is given once, a use that would close a circle is left
// out and logged (the first target by name keeps its edge), and a product's membership of a Frameworks phase in the
// JSON format gives the same edge; the module's list of folders that are one item to Xcode must be the folder-like
// types of the selected Xcode's file-type specs plus three measured ones, and with a probe folder of every type
// `xcodebuild -dumpPIF` must give the app target the graph's sources; Xcode's `c99extidentifier`, asked through
// `-showBuildSettings` for a list of product names and for the edges of every range of the character table
// (`src/utils/c99Identifier.ts`), must equal the module's; and `generateTargetSettings`' Swift and C entries and log
// lines for every fixture target, for Debug and Release at three tools versions, with a fixed project, target and SDK
// folder, must equal `scripts/fixtures/build-graph/swift-settings.json`; so must those of a derived project, the
// SwiftUI fixture's with definitions that have values (plain, with an equals sign, with a quote, with a backslash, with
// a nested reference), which no fixture holds, and the same with list items of several words. With no Xcode, the
// graph's header search paths and Swift flags for list items must be Xcode 27.2's recorded answers (quotes, backslashes,
// spliced settings, names Xcode sets, `**`, a missing base) under a folder, target, project and configuration whose
// names hold spaces. `npm run test:build-graph -- --update` rewrites that file and stops —
// review that diff. Setting `VSXCODE_BUILD_GRAPH_CORPUS=<file>`, whose lines each name a project bundle's absolute
// path, a tab and a scheme, also compares the graph with Xcode on those local projects: each is copied without `.git`
// into the temp folder and built there for testing (with `build` where xcodebuild refuses the scheme for testing),
// every project target Xcode compiled must be the graph's on module name, sources, semantic flags, SDK, triple and main
// file, SwiftPM must load the package package mode generates for the copy, and opening the copy must leave its project
// file as it was; only counts and line numbers are
// printed, since such projects are private. Requires a full Xcode 27.2 or later and a simulator on iOS 27 or later;
// **re-run after every Xcode upgrade**. The checks share `scripts/lib/xcodebuild.js`: how a Swift driver line is split
// and which flags count as semantic, the simulator pick, and the reader of Xcode's file-type specs.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const REPO = path.resolve(__dirname, '..');
const OUT = path.join(REPO, 'out');
const FIXTURES = path.join(__dirname, 'fixtures');
const GRAPH_FIXTURE = path.join(FIXTURES, 'build-graph');
const GOLDEN = path.join(GRAPH_FIXTURE, 'swift-settings.json');
const UPDATE = process.argv.includes('--update');

const {
    canonicalFlagsOf, shellWords, driverInvocations, compareVersions, pickSimulator, folderLikeExtensions
} = require('./lib/xcodebuild.js');

const compiled = (name) => require(path.join(OUT, name));

let failures = 0;
function report(ok, label, detail) {
    console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}${detail !== undefined && detail !== '' ? `  (${detail})` : ''}`);
    if (!ok) { failures += 1; }
}

/** The members of one set the other lacks, both ways, as text; empty when the sets are equal. */
function difference(expectedName, expected, actualName, actual) {
    const missing = [...expected].filter((item) => !actual.has(item)).sort();
    const extra = [...actual].filter((item) => !expected.has(item)).sort();
    return [
        missing.length > 0 ? `only ${expectedName}: ${missing.join(' | ')}` : '',
        extra.length > 0 ? `only ${actualName}: ${extra.join(' | ')}` : ''
    ].filter(Boolean).join('; ');
}

// ── Fixtures ─────────────────────────────────────────────────────────────────────────

const SWIFTUI_FILES = {
    'SwiftUISample/SwiftUISampleApp.swift': 'import SwiftUI\n\n@main\nstruct SwiftUISampleApp: App {\n    var body: some Scene {\n        WindowGroup {\n            ContentView()\n        }\n    }\n}\n',
    'SwiftUISample/ContentView.swift': 'import SwiftUI\n\nstruct ContentView: View {\n    var body: some View {\n        Text("Hello")\n    }\n}\n'
};
const FLAG_PARITY_FILES = {
    'Shared.xcconfig': '// Contents intentionally unread; only the pbxproj is parsed.\n',
    'FlagParityTarget/Covered.swift': 'public struct Covered: Sendable { public init() {} }\n',
    'FlagParityInherited/Inherited.swift': 'public struct Inherited: Sendable { public init() {} }\n'
};

function graphFixture() {
    return {
        name: 'Graph', bundle: 'Graph.xcodeproj', file: 'project.xcproj',
        text: fs.readFileSync(path.join(GRAPH_FIXTURE, 'Graph.xcproj.txt'), 'utf8'),
        files: JSON.parse(fs.readFileSync(path.join(GRAPH_FIXTURE, 'sources.json'), 'utf8')).files,
        // Targets with a file that needs a class momc generates from one of their model bundles.
        usesGeneratedClasses: ['App'],
        // The synchronized folders each target gets files from: its own, and Kit's, which lists some for App.
        synchronizedFolders: { App: ['App', 'Kit'], AppTests: ['AppTests'], Both: ['Both'], Kit: ['Kit'], MacOnly: ['MacOnly'], Solo: ['Solo'] }
    };
}

function swiftUIFixture() {
    return {
        name: 'SwiftUISample', bundle: 'SwiftUISample.xcodeproj', file: 'project.pbxproj',
        text: fs.readFileSync(path.join(FIXTURES, 'pbxproj', 'xcode27-swiftui.txt'), 'utf8'),
        files: SWIFTUI_FILES
    };
}

function flagParityFixture(languageMode) {
    return {
        name: 'FlagParity', bundle: 'FlagParity.xcodeproj', file: 'project.pbxproj',
        text: fs.readFileSync(path.join(FIXTURES, 'flag-parity-pbxproj.txt'), 'utf8')
            .replace(/SWIFT_VERSION = [^;]+;/g, `SWIFT_VERSION = ${languageMode};`),
        files: FLAG_PARITY_FILES
    };
}

/** Lay a fixture out in a new folder and return it. */
function layOut(root, folderName, fixture) {
    const work = path.join(root, folderName);
    fs.mkdirSync(path.join(work, fixture.bundle), { recursive: true });
    fs.writeFileSync(path.join(work, fixture.bundle, fixture.file), fixture.text);
    for (const [relative, text] of Object.entries(fixture.files)) {
        const file = path.join(work, relative);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, text);
    }
    return work;
}

// ── Package.swift's settings ─────────────────────────────────────────────────────────

/**
 * The SwiftUI fixture's project with more definitions in its Debug list: no fixture holds one with a value besides
 * `DEBUG=1`, nor a nested reference. Two settings beside the list give the nested reference whose names are defined.
 */
function withDefinitions(text) {
    const list = '\t\t\t\tGCC_PREPROCESSOR_DEFINITIONS = (\n\t\t\t\t\t"DEBUG=1",\n';
    if (text.split(list).length !== 2) { throw new Error('the SwiftUI fixture does not hold its list of definitions once'); }
    // Nested references, as Xcode 27.2 evaluates them: NESTED's outer name is `$()`, empty (`NESTED=`); FOLLOWED's is
    // LEVEL_TOP, 9.
    const more = ['"LEVEL=3"', '"PAIR=A=B"', '"QUOTED=\\"x\\""', '"ESCAPED=\\\\\\"y\\\\\\""', 'PLAIN_FLAG', '"NESTED=$($(LEVEL_NAME))"', '"FOLLOWED=$(LEVEL_$(KIND))"'];
    return text.replace(list, () => `\t\t\t\tKIND = TOP;\n\t\t\t\tLEVEL_TOP = 9;\n${list}${more.map((item) => `\t\t\t\t\t${item},\n`).join('')}`);
}

/**
 * The SwiftUI fixture's project with list items Xcode splits into words, in both of the target's configurations: a
 * Swift flag of two words, and a folder with a space referenced bare (two words: `<root>/a`, `b`) and quoted (one).
 * Measured with Xcode 27.2 on 2026-12-02, which builds it.
 */
function withListItems(text) {
    const line = 'PRODUCT_NAME = "$(TARGET_NAME)";';
    if (text.split(line).length !== 3) { throw new Error("the SwiftUI fixture does not hold its target's PRODUCT_NAME twice"); }
    const T = '\t\t\t\t';
    const list = (key, items) => `${key} = (\n${items.map((item) => `${T}\t${JSON.stringify(item)},\n`).join('')}${T});`;
    return text.split(line).join([
        `MY_DIR = ${JSON.stringify('$(SRCROOT)/a b')};`,
        list('HEADER_SEARCH_PATHS', ['$(inherited)', '$(MY_DIR)', '"$(MY_DIR)"']),
        list('OTHER_SWIFT_FLAGS', ['$(inherited)', '-Xfrontend -warn-long-function-bodies=100']),
        line
    ].join(`\n${T}`));
}

/**
 * `generateTargetSettings`' Swift and C entries and log lines for every target of every fixture, by case, with fixed
 * folders so that the record is the same on every Mac. A case holds `cSettings` only when there are some.
 */
function swiftSettingsCases() {
    const { generateTargetSettings } = compiled('generators/swiftSettings.js');
    const { parseNativeTargets } = compiled('parsers/targets.js');
    const { getProjectBuildSettings, getBuildSettingsForTarget } = compiled('parsers/buildSettings.js');

    const texts = [
        ['build-graph', graphFixture().text],
        ['flag-parity@6.0', flagParityFixture('6.0').text],
        ['flag-parity@5.0', flagParityFixture('5.0').text]
    ];
    for (const name of fs.readdirSync(path.join(FIXTURES, 'pbxproj')).filter((entry) => entry.endsWith('.txt')).sort()) {
        texts.push([`pbxproj/${name}`, fs.readFileSync(path.join(FIXTURES, 'pbxproj', name), 'utf8')]);
    }
    texts.push(['derived: definitions', withDefinitions(fs.readFileSync(path.join(FIXTURES, 'pbxproj', 'xcode27-swiftui.txt'), 'utf8'))]);
    texts.push(['derived: list items', withListItems(fs.readFileSync(path.join(FIXTURES, 'pbxproj', 'xcode27-swiftui.txt'), 'utf8'))]);

    const cases = {};
    for (const [label, text] of texts) {
        for (const target of parseNativeTargets(text)) {
            for (const configurationName of ['Debug', 'Release']) {
                for (const toolsVersion of ['5.9', '6.2', '6.4']) {
                    const log = [];
                    const { swiftSettings: settings, cSettings } = generateTargetSettings({
                        projectSettings: getProjectBuildSettings(text, configurationName),
                        targetSettings: target.buildConfigurationListId
                            ? getBuildSettingsForTarget(text, target.buildConfigurationListId, configurationName)
                            : null,
                        configurationName, fallbackSwiftVersion: toolsVersion, toolsVersion,
                        logger: (message) => log.push(message),
                        targetName: target.name, projectDir: '/project', sdkPath: '/sdk', targetDir: `/project/${target.name}`
                    });
                    cases[`${label} / ${target.name} / ${configurationName} / tools ${toolsVersion}`] =
                        { settings, ...(cSettings.length > 0 ? { cSettings } : {}), log };
                }
            }
        }
    }
    return cases;
}

function checkSwiftSettings() {
    console.log("Package.swift's settings");
    const cases = swiftSettingsCases();
    const recorded = JSON.parse(fs.readFileSync(GOLDEN, 'utf8'));
    const names = new Set([...Object.keys(cases), ...Object.keys(recorded)]);
    const differing = [...names].filter((name) => JSON.stringify(cases[name]) !== JSON.stringify(recorded[name])).sort();
    report(differing.length === 0, `generateTargetSettings gives the recorded Swift and C entries and log lines for ${names.size} cases`,
        differing.length > 0 ? `${differing.length} differ, first: ${differing[0]}` : undefined);
    if (differing.length > 0) {
        console.log(`        recorded: ${JSON.stringify(recorded[differing[0]])}`);
        console.log(`        now:      ${JSON.stringify(cases[differing[0]])}`);
    }
}

// ── List settings as Xcode splits them ───────────────────────────────────────────────

/**
 * The SwiftUI fixture's project with the target's settings `settings` (both configurations) and the project's
 * `projectSettings`, the target renamed `My App`, and a third configuration, `My Debug`, a copy of Debug: names with
 * spaces for `$(TARGET_NAME)` and `$(CONFIGURATION)`.
 */
function asMyApp(text, settings, projectSettings = []) {
    const T = '\t\t\t\t';
    const each = (source, from, to, times) => {
        if (source.split(from).length - 1 !== times) { throw new Error(`the SwiftUI fixture does not hold ${JSON.stringify(from)} ${times} time(s)`); }
        return source.split(from).join(to);
    };
    const line = 'PRODUCT_NAME = "$(TARGET_NAME)";';
    let out = each(text, line, [...settings, line].join(`\n${T}`), 2);
    if (projectSettings.length > 0) {
        out = each(out, `${T}GCC_NO_COMMON_BLOCKS = YES;\n`, `${T}GCC_NO_COMMON_BLOCKS = YES;\n${projectSettings.map((entry) => `${T}${entry}\n`).join('')}`, 2);
    }
    out = each(out, 'name = "SwiftUISample";', 'name = "My App";', 1);
    // The project's and the target's Debug, each copied under a new id and listed after the original.
    for (const [id, copyId] of [['000000000000000011000000', '000000000000000013000000'], ['000000000000000111000000', '000000000000000113000000']]) {
        const start = out.indexOf(`\t\t${id} /* Debug configuration`);
        const end = out.indexOf('\n\t\t};\n', start);
        const listed = out.indexOf(`\t\t\t\t${id} /* Debug configuration`);
        if (start < 0 || end < 0 || listed < 0) { throw new Error(`the SwiftUI fixture has no Debug configuration ${id}`); }
        const block = out.slice(start, end + '\n\t\t};\n'.length);
        const copy = each(each(block, id, copyId, 1), 'name = Debug;', 'name = "My Debug";', 1);
        const lineEnd = out.indexOf('\n', listed) + 1;
        out = `${out.slice(0, lineEnd)}\t\t\t\t${copyId} /* My Debug configuration */,\n${out.slice(lineEnd)}`;
        const at = out.indexOf(block) + block.length;
        out = `${out.slice(0, at)}${copy}${out.slice(at)}`;
    }
    return out;
}

/** A pbxproj setting line: the value quoted as the project file quotes it. */
const settingLine = (key, value) => (Array.isArray(value)
    ? `${key} = (\n${value.map((item) => `\t\t\t\t\t${JSON.stringify(item)},\n`).join('')}\t\t\t\t);`
    : `${key} = ${JSON.stringify(value)};`);

/**
 * The graph's search paths and flags for list items, against Xcode 27.2's answers (2026-12-01 and 2026-12-02), with
 * no Xcode: the SwiftUI fixture's project as `My App` in `My Debug`, laid out under `List Items/` (the space is the
 * point), its products root outside, so that `**` walks only the laid-out tree. Xcode passes the folders relative to
 * the project's folder; the graph passes them absolute.
 */
function checkListItems() {
    console.log('list settings as Xcode splits them');
    const { buildGraph } = compiled('buildServer/buildGraph.js');
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vsxcode-list-items-')));
    try {
        const productsRoot = path.join(base, 'Products');
        const graphOf = (root, contents) => buildGraph({
            contents, projectDir: root, projectName: 'My Project', configurationName: 'My Debug', destination: 'simulator',
            developerDir: path.join(base, 'NoXcode'), productsRoot, moduleCachePath: path.join(base, 'ModuleCache'),
            toolchainSwiftVersion: '6.4', hostArchitecture: 'arm64'
        });
        const argumentsOf = (graph) => (Array.isArray(graph) ? (graph.find((target) => target.name === 'My App') || {}).compilerArguments || [] : []);
        const swiftUI = swiftUIFixture().text;

        const contents = asMyApp(swiftUI, [
            settingLine('MY_DIR', '$(SRCROOT)/a b'),
            settingLine('MY_WORDS', 'one two'),
            settingLine('MY_FLAGS', '-DALPHA -DBETA'),
            settingLine('MY_LIST', ['$(SRCROOT)/x y', 'z']),
            settingLine('MY_Q', '"q r"'),
            settingLine('MY_INH', '$(inherited) -DX'),
            settingLine('HEADER_SEARCH_PATHS', [
                '"$(MY_WORDS)"', '"$(MY_DIR)"', '$(MY_DIR)', '$(PROJECT_DIR)', '**', 'Vendor/**/', 'Lib/**', 'AFile.h/**',
                'Missing/**', '$(MY_WORDS)', '$(TARGET_NAME)', '$(PROJECT_NAME)', '$(CONFIGURATION)', '$(BUILT_PRODUCTS_DIR)',
                "'$(MY_DIR)'", 'a\\ b', 'a"b c"d', '$(MY_LIST)', '$(MY_Q)'
            ]),
            settingLine('OTHER_SWIFT_FLAGS', ['$(inherited)', '-Xfrontend -warn-long-function-bodies=100', '$(MY_FLAGS)', '$(MY_INH)'])
        ], [settingLine('MY_INH', '-DY')]);
        const root = layOut(base, 'List Items', { bundle: 'My Project.xcodeproj', file: 'project.pbxproj', text: contents, files: SWIFTUI_FILES });
        for (const folder of ['a b', 'one', 'Lib/m', 'Vendor/x/y', 'x y', 'z', 'q r']) {
            fs.mkdirSync(path.join(root, folder), { recursive: true });
        }
        fs.writeFileSync(path.join(root, 'AFile.h'), '');

        const args = argumentsOf(graphOf(root, contents));
        const folders = [];
        for (let index = 0; index < args.length - 1; index += 1) {
            if (args[index] === '-Xcc' && args[index + 1].startsWith('-I')) { folders.push(args[index + 1].slice(2)); }
        }
        const at = (relative) => (relative === '' ? root : path.join(root, relative));
        const products = path.join(productsRoot, 'My Debug-iphonesimulator');
        const expected = [
            at('one two'), at('a b'), at('a'), at('b'), at(''),
            // `**`: the folder, then level by level in code-point order, the project bundle left out (`*.xcode*`).
            at(''), at('Lib'), at('SwiftUISample'), at('Vendor'), at('a b'), at('one'), at('q r'), at('x y'), at('z'),
            at('Lib/m'), at('Vendor/x'), at('Vendor/x/y'),
            at('Vendor'), at('Vendor/x'), at('Vendor/x/y'),
            at('Lib'), at('Lib/m'),
            at('AFile.h'), at('Missing'), at('one'), at('two'),
            at('My App'), at('My Project'), at('My Debug'), products,
            at('a b'), at('a b'), at('ab cd'), at('x'), at('y'), at('z'), at('q r')
        ];
        const shown = (list) => list.map((folder) => (folder.startsWith(base) ? `<tmp>${folder.slice(base.length)}` : folder)).join(' | ');
        report(folders[0] === path.join(products, 'include') && JSON.stringify(folders.slice(1)) === JSON.stringify(expected),
            'header search paths: words, quotes, backslashes, known names, a spliced list, `**`, `dir/**/` and a missing base as Xcode has them',
            JSON.stringify(folders.slice(1)) === JSON.stringify(expected) ? undefined : `graph ${shown(folders.slice(1))}`);
        const xfrontend = args.indexOf('-Xfrontend');
        report(xfrontend >= 0 && args[xfrontend + 1] === '-warn-long-function-bodies=100'
            && ['-DALPHA', '-DBETA', '-DY', '-DX'].every((flag) => args.includes(flag)) && !args.some((word) => /["']/.test(word)),
        'Swift flags: a two-word item is two arguments, a referenced list splices its words, `$(inherited)` in it is the level below, no quote is left',
        args.filter((word) => /-Xfrontend|warn-long|-D|["']/.test(word)).join(' '));

        const quotedFlags = asMyApp(swiftUI, [
            settingLine('OTHER_SWIFT_FLAGS', '$(inherited) "-D" "SAMPLE_FLAG"'),
            settingLine('SWIFT_ACTIVE_COMPILATION_CONDITIONS', '$(inherited) "COND_A" COND_B')
        ]);
        const quoted = argumentsOf(graphOf(root, quotedFlags));
        const dash = quoted.indexOf('-D');
        report(dash >= 0 && quoted[dash + 1] === 'SAMPLE_FLAG' && quoted.includes('-DCOND_A') && quoted.includes('-DCOND_B')
            && !quoted.some((word) => /["']/.test(word)),
        'quoted words in the string form of OTHER_SWIFT_FLAGS and SWIFT_ACTIVE_COMPILATION_CONDITIONS lose their quotes',
        quoted.filter((word) => /-D|SAMPLE|COND|["']/.test(word)).join(' '));

        const nestedAndInherited = asMyApp(swiftUI, [
            settingLine('WHICH', 'DEBUG'),
            settingLine('EXTRA_FLAGS_DEBUG', ['-Xfrontend', '-warn-long-function-bodies=100']),
            settingLine('EXTRA_HDR_DEBUG', ['$(SRCROOT)/a b', 'z']),
            settingLine('OTHER_SWIFT_FLAGS', '$(inherited) $(EXTRA_FLAGS_$(WHICH))'),
            settingLine('MY_SUB', '$(inherited)/sub'),
            settingLine('MY_QUOTED_SUB', '"$(inherited)/sub"'),
            settingLine('HEADER_SEARCH_PATHS', ['$(MY_SUB)', '$(MY_QUOTED_SUB)', '$(EXTRA_HDR_$(WHICH))'])
        ], [
            settingLine('MY_SUB', '/base/path'),
            settingLine('MY_QUOTED_SUB', '/base with space')
        ]);
        const nestedArgs = argumentsOf(graphOf(root, nestedAndInherited));
        const nestedXfrontend = nestedArgs.indexOf('-Xfrontend');
        const nestedFolders = [];
        for (let index = 0; index < nestedArgs.length - 1; index += 1) {
            if (nestedArgs[index] === '-Xcc' && nestedArgs[index + 1].startsWith('-I')) { nestedFolders.push(nestedArgs[index + 1].slice(2)); }
        }
        const expectedNestedFolders = ['/base/path/sub', '/base with space/sub', at('a'), at('b'), at('z')];
        report(nestedXfrontend >= 0 && nestedArgs[nestedXfrontend + 1] === '-warn-long-function-bodies=100'
            && JSON.stringify(nestedFolders.slice(1)) === JSON.stringify(expectedNestedFolders),
        'a nested whole reference splices its list words, and compound $(inherited) in a referenced setting resolves from the level below',
        `flags: ${nestedArgs.filter((word) => /-Xfrontend|warn-long/.test(word)).join(' ')}; paths: ${shown(nestedFolders.slice(1))}`);
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
    }
}

// ── Reading Xcode's side ─────────────────────────────────────────────────────────────

function run(command, args, options = {}) {
    return execFileSync(command, args, { encoding: 'utf8', maxBuffer: 512 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], ...options });
}

/** A path with its existing part resolved through links, so `/var/…` and `/private/var/…` compare equal also for a folder not made yet. */
function real(target) {
    const absolute = path.resolve(target);
    let existing = absolute;
    const rest = [];
    while (!fs.existsSync(existing) && path.dirname(existing) !== existing) {
        rest.unshift(path.basename(existing));
        existing = path.dirname(existing);
    }
    return path.join(fs.realpathSync(existing), ...rest);
}

function valueOf(words, flag) {
    const index = words.indexOf(flag);
    return index >= 0 ? words[index + 1] : undefined;
}

/** The flags compared with Xcode's: the families flag parity compares, plus the two the build graph decides itself. */
function semanticFlags(words) {
    const { semantic } = canonicalFlagsOf(words);
    for (const flag of ['-parse-as-library', '-enable-testing']) {
        if (words.includes(flag)) { semantic.add(flag); }
    }
    return semantic;
}

/**
 * Every search path of a command line as `<flag> <place>`: a real path outside DerivedData, `products:<path>` under
 * the products root, nothing for the rest of DerivedData (header maps and derived sources in the intermediates).
 */
function searchPaths(words, workingDirectory, derivedData) {
    const found = new Set();
    const derived = real(derivedData);
    const products = path.join(derived, 'Build', 'Products');
    const add = (flag, value) => {
        const place = real(path.resolve(workingDirectory, value));
        if (place === products || place.startsWith(products + path.sep)) {
            found.add(`${flag} products:${path.relative(products, place)}`);
        } else if (place !== derived && !place.startsWith(derived + path.sep)) {
            found.add(`${flag} ${place}`);
        }
    };
    for (let index = 0; index < words.length; index += 1) {
        const word = words[index];
        if (['-I', '-Isystem', '-F', '-plugin-path'].includes(word)) {
            add(word, words[index += 1]);
        } else if (word === '-Xcc' && (words[index + 1] || '').startsWith('-I')) {
            add('-Xcc -I', words[index += 1].slice(2));
        } else if (word === '-Xcc') {
            index += 1;
        }
    }
    return found;
}

/** The Swift files of a `.SwiftFileList` outside DerivedData, as real paths: Xcode also lists the files it generates there. */
function listedSources(fileList, derivedData) {
    const derived = real(derivedData);
    return new Set(fs.readFileSync(fileList, 'utf8').split('\n').filter(Boolean)
        .map((line) => real(shellWords(line).join(' ')))
        .filter((file) => !file.startsWith(derived + path.sep)));
}

// ── Builds ───────────────────────────────────────────────────────────────────────────

/**
 * Build a laid-out fixture for testing with signing off, into a DerivedData of its own; the log is kept beside it. The
 * configuration and the settings given on the command line are those of the build compared with.
 */
function buildForTesting(work, fixture, scheme, destination, derivedData, configuration = 'Debug', settings = []) {
    const commandLine = [
        'xcodebuild', `-project "${fixture.bundle}"`, `-scheme "${scheme}"`, `-configuration '${configuration}'`, destination,
        `-derivedDataPath "${derivedData}"`, 'CODE_SIGNING_ALLOWED=NO', ...settings, 'build-for-testing 2>&1'
    ].join(' ');
    const result = spawnSync('/bin/zsh', ['-c', commandLine], { cwd: work, encoding: 'utf8', maxBuffer: 512 * 1024 * 1024 });
    fs.writeFileSync(`${derivedData}.log`, result.stdout || '');
    return { status: result.status, log: result.stdout || '' };
}

/** The files under a folder, as full paths. */
function filesUnder(folder, found = []) {
    let entries = [];
    try { entries = fs.readdirSync(folder, { withFileTypes: true }); } catch { /* not there */ }
    for (const entry of entries) {
        const full = path.join(folder, entry.name);
        if (entry.isDirectory()) { filesUnder(full, found); } else { found.push(full); }
    }
    return found;
}

/**
 * Core Data, for the targets Xcode built (`graph`) that have model bundles: the bundles Xcode compiles for each must
 * be the graph's, momc must get the graph's module name, and VSXcode's own momc run must generate the files Xcode's
 * did. Returns the whole graph computed with those files, which is what type-checks.
 */
async function checkModels(built, graph, graphWith, { work, fixture, derivedData }) {
    const { generateCoreDataClasses } = compiled('utils/coreDataCodegen.js');
    const compiledFor = new Map();
    const moduleFor = new Map();
    let generating;
    for (const line of built.log.split('\n').map((entry) => entry.trim())) {
        const model = /^DataModelCompile \S.* (\S+\.xcdatamodeld) \(in target '([^']+)' from project/.exec(line);
        if (model) { compiledFor.set(model[2], (compiledFor.get(model[2]) || new Set()).add(real(model[1]))); }
        // The codegen step is named first, its momc command line follows.
        const codegen = /^DataModelCodegen \S.* \(in target '([^']+)' from project/.exec(line);
        if (codegen) { generating = codegen[1]; }
        const momc = /momc --action generate .*--module (\S+)/.exec(line);
        if (momc && generating) { moduleFor.set(generating, momc[1]); }
    }
    const withModels = graph.filter((target) => target.dataModels.length > 0);
    if (withModels.length === 0 && compiledFor.size === 0) { return graphWith(); }

    for (const name of [...new Set([...compiledFor.keys(), ...withModels.map((target) => target.name)])].sort()) {
        const target = graph.find((entry) => entry.name === name);
        const models = difference('Xcode', compiledFor.get(name) || new Set(), 'graph', new Set((target ? target.dataModels : []).map(real)));
        report(!models, `${name}: Xcode compiles the model bundles the graph names`,
            models || (target ? target.dataModels.map((model) => path.relative(work, model)).join(', ') : ''));
        report(target !== undefined && moduleFor.get(name) === target.moduleName, `${name}: momc gets the graph's module name`, `Xcode ${moduleFor.get(name)}, graph ${target && target.moduleName}`);
    }

    const generated = await generateCoreDataClasses(work, withModels.map((target) => ({
        name: target.name, moduleName: target.moduleName, modelPaths: target.dataModels, platform: target.platform,
        deploymentTarget: target.deploymentTarget, swiftVersion: (target.swiftLanguageVersion || '5').split('.')[0]
    })), (message) => console.log(`        ${message}`));
    const intermediates = path.join(derivedData, 'Build', 'Intermediates.noindex', `${fixture.name}.build`);
    for (const target of withModels) {
        const inXcode = new Set(filesUnder(intermediates)
            .filter((file) => file.includes(`${path.sep}${target.name}.build${path.sep}DerivedSources${path.sep}CoreDataGenerated${path.sep}`) && file.endsWith('.swift'))
            .map((file) => path.basename(file)));
        const names = difference('Xcode', inXcode, 'VSXcode', new Set((generated.get(target.name) || []).map((file) => path.basename(file))));
        report(!names && inXcode.size > 0, `${target.name}: VSXcode's momc run generates the files Xcode's did`, names || `${inXcode.size} file(s)`);
    }
    return graphWith(generated);
}

/**
 * One build against the graph: every target of the project Xcode compiled must agree with the graph, and the graph's
 * arguments must type-check.
 */
async function checkBuild(label, environment, { work, fixture, scheme, destination, graphDestination, configuration = 'Debug', settings = [], commandLineSettings }) {
    console.log(`${label}`);
    const { buildGraph } = compiled('buildServer/buildGraph.js');
    const derivedData = path.join(environment.root, `DerivedData-${label.replace(/[^A-Za-z0-9.]+/g, '-')}`);
    const built = buildForTesting(work, fixture, scheme, destination, derivedData, configuration, settings);
    report(built.status === 0, 'Xcode builds it', `exit ${built.status}`);
    if (built.status !== 0) {
        console.log(built.log.split('\n').filter((line) => /error:/.test(line)).slice(0, 6).map((line) => `        ${line}`).join('\n'));
        return;
    }

    const graphWith = (generatedSources, level = commandLineSettings) => buildGraph({
        contents: fixture.text, projectDir: work, configurationName: configuration, commandLineSettings: level, destination: graphDestination,
        developerDir: environment.developerDir, productsRoot: path.join(derivedData, 'Build', 'Products'),
        moduleCachePath: path.join(environment.root, 'ModuleCache'), toolchainSwiftVersion: environment.swiftVersion,
        hostArchitecture: environment.architecture, generatedSources
    });
    // Sources and flags are compared on the graph without generated files: those have VSXcode's own paths.
    const graph = graphWith();
    if (typeof graph === 'string') {
        report(false, 'the graph reads the project', graph);
        return;
    }

    // Package targets have their own intermediates folder; the project's sit in `<project>.build`.
    const ownIntermediates = `${path.sep}Build${path.sep}Intermediates.noindex${path.sep}${fixture.name}.build${path.sep}`;
    const byModule = new Map();
    for (const words of driverInvocations(built.log)) {
        const fileList = words.find((word) => word.startsWith('@') && word.endsWith('.SwiftFileList'));
        if (!fileList || !fileList.includes(ownIntermediates)) { continue; }
        const moduleName = valueOf(words, '-module-name');
        byModule.set(moduleName, [...(byModule.get(moduleName) || []), { words, fileList: fileList.slice(1) }]);
    }
    report(byModule.size > 0, 'Xcode compiled targets of the project', [...byModule.keys()].join(', '));
    // A scheme builds some of the project's targets: only those have something of Xcode's to compare.
    const withClasses = await checkModels(built, graph.filter((target) => byModule.has(target.moduleName)), graphWith, { work, fixture, derivedData });

    for (const [moduleName, invocations] of byModule) {
        const target = graph.find((entry) => entry.moduleName === moduleName);
        if (!target) {
            report(false, `${moduleName}: the graph has the target Xcode compiled`);
            continue;
        }
        const triple = valueOf(target.compilerArguments, '-target') || '';
        // Xcode compiles a target off the destination's platform once per architecture.
        const xcode = invocations.find(({ words }) => (valueOf(words, '-target') || '').split('-')[0] === triple.split('-')[0]);
        if (!xcode) {
            report(false, `${moduleName}: Xcode compiled it for the graph's architecture`, `graph ${triple}`);
            continue;
        }
        const workingDirectory = valueOf(xcode.words, '-working-directory') || work;
        const problems = [];

        const sources = difference('Xcode', listedSources(xcode.fileList, derivedData), 'graph', new Set(target.sources.map(real)));
        if (sources) { problems.push(`sources: ${sources}`); }
        const flags = difference('Xcode', semanticFlags(xcode.words), 'graph', semanticFlags(target.compilerArguments));
        if (flags) { problems.push(`flags: ${flags}`); }
        const sdk = [real(valueOf(xcode.words, '-sdk') || ''), real(valueOf(target.compilerArguments, '-sdk') || '')];
        if (sdk[0] !== sdk[1]) { problems.push(`SDK: Xcode ${sdk[0]}, graph ${sdk[1]}`); }
        if (valueOf(xcode.words, '-target') !== triple) { problems.push(`triple: Xcode ${valueOf(xcode.words, '-target')}, graph ${triple}`); }
        const paths = difference('Xcode', searchPaths(xcode.words, workingDirectory, derivedData),
            'graph', searchPaths(target.compilerArguments, work, derivedData));
        if (paths) { problems.push(`search paths: ${paths}`); }

        report(problems.length === 0,
            `${target.name}: module ${moduleName}, ${target.sources.length} source(s), ${semanticFlags(target.compilerArguments).size} flags, ${triple} as Xcode has them`,
            problems.join(' ;; '));
        if (commandLineSettings) {
            // The control: without the command-line level the graph lacks what the build was given on its command line.
            const without = graphWith(undefined, {});
            const plain = Array.isArray(without) ? without.find((entry) => entry.name === target.name) : undefined;
            report(semanticFlags(xcode.words).has('-enable-testing') && !/(^| )-D ?DEBUG( |$)/.test(xcode.words.join(' '))
                && plain !== undefined && !semanticFlags(plain.compilerArguments).has('-enable-testing'),
                `${target.name}: Xcode's line has the editor's testability and no DEBUG, which the graph has only with the command-line level`);
        }

        const typeCheck = (entry) => spawnSync('xcrun', ['swiftc', '-typecheck', ...entry.compilerArguments], { cwd: work, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
        const check = typeCheck(withClasses.find((entry) => entry.name === target.name));
        report(check.status === 0, `${target.name}: the graph's arguments type-check`,
            check.status === 0 ? undefined : (check.stderr || '').split('\n').filter((line) => /error/.test(line)).slice(0, 2).join(' | '));
        if ((fixture.usesGeneratedClasses || []).includes(target.name)) {
            report(typeCheck(target).status !== 0, `${target.name}: and don't without the generated Core Data classes`);
        }
    }
}

// ── Both formats ─────────────────────────────────────────────────────────────────────

function checkFormats(environment) {
    console.log('both formats');
    const { buildGraph } = compiled('buildServer/buildGraph.js');
    const fixture = graphFixture();
    const work = layOut(environment.root, 'Graph-pbxproj', fixture);
    const bundle = path.join(work, fixture.bundle);
    const inputs = (contents) => ({
        contents, projectDir: work, configurationName: 'Debug', destination: 'simulator',
        developerDir: environment.developerDir, productsRoot: path.join(environment.root, 'Products'),
        moduleCachePath: path.join(environment.root, 'ModuleCache'), toolchainSwiftVersion: environment.swiftVersion,
        hostArchitecture: environment.architecture
    });
    const fromJSON = buildGraph(inputs(fixture.text));
    const folders = typeof fromJSON === 'string' ? {} : Object.fromEntries([...fromJSON].sort((a, b) => a.name.localeCompare(b.name))
        .map((target) => [target.name, target.synchronizedFolders.map((folder) => path.relative(work, folder))]));
    report(JSON.stringify(folders) === JSON.stringify(fixture.synchronizedFolders), "each target's synchronized folders are those it owns or is listed in",
        JSON.stringify(folders));
    const converted = spawnSync('/usr/bin/xcrun', ['xcodebuild', '-convert-project', 'pbxproj', '-project', bundle], { cwd: work, encoding: 'utf8' });
    const pbxproj = path.join(bundle, 'project.pbxproj');
    report(converted.status === 0 && fs.existsSync(pbxproj), 'Xcode converts the fixture to a pbxproj', `exit ${converted.status}`);
    if (!fs.existsSync(pbxproj)) { return; }
    const fromPbxproj = buildGraph(inputs(fs.readFileSync(pbxproj, 'utf8')));
    const byName = (graph) => JSON.stringify(typeof graph === 'string' ? graph : [...graph].sort((a, b) => a.name.localeCompare(b.name)));
    const same = byName(fromJSON) === byName(fromPbxproj);
    report(same, 'the converted pbxproj gives the same graph as the JSON text',
        same || typeof fromJSON === 'string' || typeof fromPbxproj === 'string' ? undefined
            : fromJSON.map((target) => target.name).filter((name) =>
                JSON.stringify(fromJSON.find((entry) => entry.name === name)) !== JSON.stringify(fromPbxproj.find((entry) => entry.name === name))).join(', '));
}

// ── Targets a target uses without naming them ───────────────────────────────────────

/** The targets whose Swift driver block a build log holds, in the order Xcode printed them. */
function compiledInOrder(log) {
    const order = [];
    for (const line of log.split('\n')) {
        const block = /^SwiftDriver .+ normal \S+ com\.apple\.xcode\.tools\.swift\.compiler \(in target '(.+)' from project '.+'\)$/.exec(line);
        if (block && !order.includes(block[1])) { order.push(block[1]); }
    }
    return order;
}

/**
 * Xcode builds, before a target and without being told, the targets whose product the target links or copies. The
 * graph gives those as dependencies too. Held to Xcode on the fixture with no target naming Both, Solo or Kit: with
 * the uses Xcode builds all of them in the graph's order, without them it cannot resolve the app's import.
 */
function checkUsedTargets(environment) {
    console.log('targets a target uses without naming them');
    const { buildGraph } = compiled('buildServer/buildGraph.js');
    const fixture = graphFixture();
    const base = layOut(environment.root, 'Graph-uses', fixture);
    const converted = spawnSync('/usr/bin/xcrun', ['xcodebuild', '-convert-project', 'pbxproj', '-project', path.join(base, fixture.bundle)], { cwd: base, encoding: 'utf8' });
    const pbxproj = path.join(base, fixture.bundle, 'project.pbxproj');
    if (converted.status !== 0 || !fs.existsSync(pbxproj)) {
        report(false, 'Xcode converts the fixture for the variants', `exit ${converted.status}`);
        return;
    }
    const convertedText = fs.readFileSync(pbxproj, 'utf8');
    /**
     * The converted project with changes, as the text of an XML property list. `change` gets `unname(from, name)`,
     * which takes a named dependency out, and `use(user, how, used)`, which puts the product of `used` (or, with
     * `reference`, any reference) into the user's Frameworks phase (`link`) or a copy-files phase of its own (`copy`).
     */
    let variants = 0;
    const variant = (change) => {
        const project = JSON.parse(spawnSync('plutil', ['-convert', 'json', '-o', '-', pbxproj], { encoding: 'utf8', maxBuffer: 1 << 28 }).stdout);
        const objects = project.objects;
        const target = (name) => Object.values(objects).find((object) => object.isa === 'PBXNativeTarget' && object.name === name);
        const idOf = (object) => Object.keys(objects).find((id) => objects[id] === object);
        let made = 0;
        change({
            unname: (from, name) => { target(from).dependencies = (target(from).dependencies || []).filter((id) => objects[id].target !== idOf(target(name))); },
            use: (user, how, used, reference) => {
                made += 1;
                const buildFile = `AC00000000000000000000F${made}`;
                objects[buildFile] = { isa: 'PBXBuildFile', fileRef: reference || target(used).productReference };
                if (how === 'link') {
                    const phase = target(user).buildPhases.map((id) => objects[id]).find((entry) => entry.isa === 'PBXFrameworksBuildPhase');
                    phase.files = [...(phase.files || []), buildFile];
                } else {
                    const phase = `AC00000000000000000000E${made}`;
                    objects[phase] = { isa: 'PBXCopyFilesBuildPhase', buildActionMask: '2147483647', dstPath: '', dstSubfolderSpec: '10', files: [buildFile], name: 'Embed Frameworks', runOnlyForDeploymentPostprocessing: '0' };
                    target(user).buildPhases = [...target(user).buildPhases, phase];
                }
            }
        });
        variants += 1;
        const file = path.join(environment.root, `Graph-uses-variant-${variants}.json`);
        fs.writeFileSync(file, JSON.stringify(project));
        return spawnSync('plutil', ['-convert', 'xml1', '-o', '-', file], { encoding: 'utf8', maxBuffer: 1 << 28 }).stdout;
    };
    const graphOf = (contents, projectDir, lines = []) => {
        const graph = buildGraph({
            contents, projectDir, configurationName: 'Debug', destination: 'simulator', developerDir: environment.developerDir,
            productsRoot: path.join(environment.root, 'Products'), moduleCachePath: path.join(environment.root, 'ModuleCache'),
            toolchainSwiftVersion: environment.swiftVersion, hostArchitecture: environment.architecture, logger: (line) => lines.push(line)
        });
        return typeof graph === 'string' ? {} : Object.fromEntries(graph.map((entry) => [entry.name, entry.dependencies]));
    };
    const list = (names) => JSON.stringify(names || 'no such target');
    const unnamed = ({ unname }) => { unname('App', 'Kit'); unname('App', 'Solo'); unname('App', 'Both'); unname('Both', 'Kit'); };
    const simulator = `-destination "id=${environment.simulator.udid}"`;
    const built = (name, text) => {
        const work = layOut(environment.root, name, { ...fixture, file: 'project.pbxproj', text });
        const result = buildForTesting(work, fixture, 'App', simulator, path.join(environment.root, `${name}-dd`));
        return { ...result, order: compiledInOrder(result.log), graph: graphOf(text, work) };
    };

    // Built: the app links Solo's product and Both's, Both copies Kit's, and nobody names any of the three.
    const used = built('Graph-used', variant((change) => { unnamed(change); change.use('App', 'link', 'Solo'); change.use('App', 'link', 'Both'); change.use('Both', 'copy', 'Kit'); }));
    const before = (first, second) => used.order.includes(first) && used.order.includes(second) && used.order.indexOf(first) < used.order.indexOf(second);
    report(used.status === 0 && ['Solo', 'Both', 'Kit', 'MacOnly', 'App', 'AppTests'].every((name) => used.order.includes(name)),
        'Xcode builds the targets whose product the app links and a framework copies, though no target names them', `exit ${used.status}; ${used.order.join(', ')}`);
    report(before('Solo', 'App') && before('Both', 'App') && before('Kit', 'Both'), "each of them before the target that uses it", used.order.join(', '));
    report(list(used.graph.App) === list(['Solo', 'Both']) && list(used.graph.Both) === list(['MacOnly', 'Kit']),
        'the graph gives the app the two it links, in its phase\'s order, and the framework the one it names and then the one it copies',
        `App: ${list(used.graph.App)}; Both: ${list(used.graph.Both)}`);
    // Built: the same without the uses. That Xcode then cannot build the app is what says the uses made it build the three.
    const unused = built('Graph-unused', variant(unnamed));
    report(unused.status !== 0 && !['Solo', 'Both', 'Kit'].some((name) => unused.order.includes(name)) && /Unable to resolve module dependency: 'Kit'/.test(unused.log),
        "without the uses Xcode builds none of the three and cannot resolve the app's import", `exit ${unused.status}; ${unused.order.join(', ')}`);
    report(list(unused.graph.App) === list([]) && list(unused.graph.Both) === list(['MacOnly']), 'and the graph gives the app none', `App: ${list(unused.graph.App)}; Both: ${list(unused.graph.Both)}`);

    // Without a build, on the converted fixture, where the app names Kit, Solo and Both, and Both names Kit and the Mac-only target.
    const twice = graphOf(variant(({ unname, use }) => { unname('App', 'Solo'); use('App', 'link', 'Solo'); use('App', 'copy', 'Solo'); }), base);
    report(list(twice.App) === list(['Kit', 'Both', 'Solo']), 'a product linked and copied is one dependency, after the named ones', list(twice.App));
    const own = graphOf(variant(({ use }) => { use('Kit', 'link', 'Kit'); use('Kit', 'link', undefined, 'AC0000000000000000000FFF'); }), base);
    report(list(own.Kit) === list([]), 'a target that links its own product, or a reference no target makes, gets none', list(own.Kit));
    const named = graphOf(variant(({ use }) => { use('App', 'link', 'Kit'); }), base);
    report(list(named.App) === list(graphOf(convertedText, base).App) && list(named.App) === list(['Kit', 'Solo', 'Both']),
        'a target that is named and used is given once, where it was named', list(named.App));
    const circleLog = [];
    const circle = graphOf(variant(({ use }) => { use('Both', 'link', 'Solo'); use('Solo', 'link', 'Both'); }), base, circleLog);
    report(list(circle.Both) === list(['Kit', 'MacOnly', 'Solo']) && list(circle.Solo) === list([])
        && circleLog.filter((line) => /Solo uses the product of Both, which depends on Solo/.test(line)).length === 1,
        'two targets that link each other\'s product: the first by name gets its edge, the other\'s is left out and logged',
        `Both: ${list(circle.Both)}; Solo: ${list(circle.Solo)}; ${circleLog.join(' | ').slice(0, 160)}`);
    const backLog = [];
    const back = graphOf(variant(({ use }) => { use('MacOnly', 'link', 'Both'); }), base, backLog);
    report(list(back.MacOnly) === list([]) && list(back.Both) === list(['Kit', 'MacOnly']) && backLog.some((line) => /MacOnly uses the product of Both, which depends on MacOnly/.test(line)),
        'a use of a target that names the user is left out, and the named dependency stays', `MacOnly: ${list(back.MacOnly)}; Both: ${list(back.Both)}`);

    // The JSON format: a product's membership of the app's Frameworks phase.
    const product = '{ "path": "<PRODUCTS>/Solo Kit-2.framework", "id": "AA00000000000000000000A4", "type": "wrapper.framework", "index": false },';
    const namesSolo = '        "Kit",\n        "Solo",\n        "Both",';
    const jsonText = fixture.text.split(product).length === 2 && fixture.text.split(namesSolo).length === 2
        ? fixture.text.replace(namesSolo, '        "Kit",\n        "Both",').replace(product, product.replace('"index": false }', '"index": false, "target-membership": [ "App/frameworks" ] }'))
        : undefined;
    const fromJSON = jsonText === undefined ? {} : graphOf(jsonText, base);
    report(jsonText !== undefined && list(fromJSON.App) === list(['Kit', 'Both', 'Solo']), 'in the JSON format a product in the app\'s Frameworks phase gives the same dependency',
        jsonText === undefined ? 'the fixture\'s text is not as the case expects' : list(fromJSON.App));
}

// ── Folder types ─────────────────────────────────────────────────────────────────────

/** Folder names Xcode enters although they look special, and the four it skips by name. */
const ENTERED_FOLDERS = ['Probe.imageset', 'Probe.appiconset', 'Probe.build', 'Probe.0', 'Probe.Login', '.build', '.swiftpm', '.hidden', '.bzr', 'node_modules', 'Pods', 'DerivedData', 'Has Space'];
const SKIPPED_FOLDERS = ['.git', '.svn', '.hg', 'CVS'];
/** Measured on Xcode 27.2, and in no file-type spec: one item each. */
const MEASURED_EXTENSIONS = ['xctest', 'lproj', 'swiftpm'];

/** The Swift files of a target's Sources phase in a PIF, as real paths. */
function sourcesInDescription(description, targetName) {
    const files = new Map();
    const walk = (node, folder, projectDirectory) => {
        let place = folder;
        if (node.sourceTree === '<absolute>') {
            place = node.path || folder;
        } else if (node.sourceTree === 'SOURCE_ROOT') {
            place = node.path ? path.join(projectDirectory, node.path) : projectDirectory;
        } else if (node.path) {
            place = path.join(folder, node.path);
        }
        if (node.guid) { files.set(node.guid, { place, type: node.fileType }); }
        for (const child of node.children || []) { walk(child, place, projectDirectory); }
    };
    for (const entry of description) {
        if (entry.type === 'project' && entry.contents?.groupTree) {
            walk(entry.contents.groupTree, entry.contents.projectDirectory, entry.contents.projectDirectory);
        }
    }
    const sources = new Set();
    for (const entry of description) {
        if (entry.type !== 'target' || entry.contents?.name !== targetName) { continue; }
        for (const phase of entry.contents.buildPhases || []) {
            if (phase.type !== 'com.apple.buildphase.sources') { continue; }
            for (const buildFile of phase.buildFiles || []) {
                const file = files.get(buildFile.fileReference);
                if (file && file.type === 'sourcecode.swift') { sources.add(real(file.place)); }
            }
        }
    }
    return sources;
}

function checkFolderTypes(environment) {
    console.log('folder types');
    const { buildGraph, OPAQUE_FOLDER_EXTENSIONS } = compiled('buildServer/buildGraph.js');

    const fromSpecs = folderLikeExtensions(environment.developerDir);
    const expected = new Set([...fromSpecs, ...MEASURED_EXTENSIONS].map((extension) => extension.toLowerCase()));
    const listed = difference("Xcode's specs", expected, 'the module', new Set(OPAQUE_FOLDER_EXTENSIONS));
    report(listed === '', `the module's list is the ${fromSpecs.length} folder-like extensions of Xcode's file-type specs plus ${MEASURED_EXTENSIONS.join(', ')}`, listed);

    const fixture = graphFixture();
    const work = layOut(environment.root, 'Graph-folders', fixture);
    const app = path.join(work, 'App');
    const probe = (folder) => {
        fs.mkdirSync(path.join(app, folder), { recursive: true });
        fs.writeFileSync(path.join(app, folder, 'In.swift'), 'struct InAProbeFolder {}\n');
    };
    // One folder per extension; the file system ignores letter case, so `dSYM` and `dsym` share one.
    const seen = new Set();
    for (const extension of [...fromSpecs, ...MEASURED_EXTENSIONS]) {
        if (seen.has(extension.toLowerCase())) { continue; }
        seen.add(extension.toLowerCase());
        probe(`Probe.${extension}`);
    }
    probe('Upper.BUNDLE');
    for (const folder of [...ENTERED_FOLDERS, ...SKIPPED_FOLDERS]) { probe(folder); }
    // Xcode loads these three as a project or a package, so they need contents it can load: a project without packages, a manifest without dependencies.
    const innerProject = fs.readFileSync(path.join(FIXTURES, 'pbxproj', 'synchronized.txt'), 'utf8');
    fs.writeFileSync(path.join(app, 'Probe.xcode', 'project.pbxproj'), innerProject);
    fs.writeFileSync(path.join(app, 'Probe.xcodeproj', 'project.pbxproj'), innerProject);
    fs.writeFileSync(path.join(app, 'Probe.swiftpm', 'Package.swift'),
        '// swift-tools-version: 5.9\nimport PackageDescription\n\nlet package = Package(name: "Inner", targets: [.target(name: "Inner", path: "Sources")])\n');
    fs.mkdirSync(path.join(app, 'Probe.swiftpm', 'Sources'), { recursive: true });
    fs.writeFileSync(path.join(app, 'Probe.swiftpm', 'Sources', 'Inner.swift'), 'struct InAPackage {}\n');
    fs.symlinkSync(path.join(work, 'Kit'), path.join(app, 'LinkedFolder'));
    fs.symlinkSync(path.join(work, 'Solo', 'main.swift'), path.join(app, 'LinkedFile.swift'));
    // Links the graph must survive where a recursive header search path walks: one to itself, one to nothing, one back up the tree.
    fs.symlinkSync('loop', path.join(work, 'Deep', 'loop'));
    fs.symlinkSync('nowhere', path.join(work, 'Deep', 'dangling'));
    fs.symlinkSync('..', path.join(work, 'Deep', 'a', 'up'));

    const descriptionFile = path.join(environment.root, 'folders.pif.json');
    const dumped = spawnSync('xcodebuild', ['-project', fixture.bundle, '-scheme', 'App', '-dumpPIF', descriptionFile], { cwd: work, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    report(dumped.status === 0 && fs.existsSync(descriptionFile), 'Xcode describes the project with a probe folder of every type', `exit ${dumped.status}`);
    if (!fs.existsSync(descriptionFile)) {
        console.log(`        ${(dumped.stderr || dumped.stdout || '').trim().split('\n').slice(-3).join('\n        ')}`);
        return;
    }
    const xcode = sourcesInDescription(JSON.parse(fs.readFileSync(descriptionFile, 'utf8')), 'App');
    let graph;
    try {
        graph = buildGraph({
            contents: fixture.text, projectDir: work, configurationName: 'Debug', destination: 'simulator',
            developerDir: environment.developerDir, productsRoot: path.join(environment.root, 'Products'),
            moduleCachePath: path.join(environment.root, 'ModuleCache'), toolchainSwiftVersion: environment.swiftVersion,
            hostArchitecture: environment.architecture
        });
    } catch (error) {
        report(false, 'the graph is computed with links that loop or lead nowhere under a recursive header search path', String(error.message || error));
        return;
    }
    report(typeof graph !== 'string', 'the graph is computed with links that loop or lead nowhere under a recursive header search path');
    const target = typeof graph === 'string' ? undefined : graph.find((entry) => entry.name === 'App');
    const sources = new Set((target?.sources || []).map(real));
    const relative = (set) => new Set([...set].map((file) => path.relative(real(work), file)));
    const differing = difference('Xcode', relative(xcode), 'graph', relative(sources));
    report(differing === '' && xcode.size > 0, `the app target's sources are Xcode's with a probe folder of every type (${xcode.size} files)`, differing);
    const entered = ENTERED_FOLDERS.filter((folder) => !sources.has(real(path.join(app, folder, 'In.swift'))));
    report(entered.length === 0, 'plain, hidden and unknown-extension folders are entered', entered.join(', '));
}

// ── Module names ─────────────────────────────────────────────────────────────────────

const PRODUCT_NAMES = [
    'My App', 'my-app', '2Fast', 'Café', 'Café', 'éclair', '日本語アプリ', 'Rocket\u{1F680}', 'a.b', 'A+B', '_x',
    'Ünïcode-App 2', 'x·y', '١٢٣abc', 'naïve’s', '$dollar', 'tab\tname', 'αβγ',
    '①circled', 'x‍y', 'ªºµ', 'กา', 'a b', 'Solo Kit-2', ''
];

function checkModuleNames(environment) {
    console.log('module names');
    const { c99ExtIdentifier, C99_KEPT_RANGES, C99_LEADING_DIGIT_RANGES } = compiled('utils/c99Identifier.js');
    const fixture = graphFixture();
    const work = layOut(environment.root, 'Graph-names', fixture);

    // In an identifier's body after a valid start, and as its first character: the edges of every range and their neighbours.
    const texts = [...PRODUCT_NAMES];
    const usable = (codePoint) => codePoint > 0x20 && codePoint !== 0x5C && codePoint !== 0x7F && !(codePoint >= 0xD800 && codePoint <= 0xDFFF);
    const edges = (ranges) => {
        const points = new Set();
        for (let index = 0; index < ranges.length; index += 2) {
            for (const codePoint of [ranges[index] - 1, ranges[index], ranges[index + 1], ranges[index + 1] + 1]) {
                if (usable(codePoint)) { points.add(codePoint); }
            }
        }
        return [...points];
    };
    const ascii = Array.from({ length: 0x7F - 0x21 }, (_, index) => index + 0x21).filter(usable);
    for (const codePoint of [...ascii, ...edges(C99_KEPT_RANGES)]) { texts.push(`a0${String.fromCodePoint(codePoint)}`); }
    for (const codePoint of [...ascii, ...edges(C99_LEADING_DIGIT_RANGES)]) { texts.push(`${String.fromCodePoint(codePoint)}a`); }

    // Each value follows an empty reference: right after the `=`, a combining mark joins it and xcodebuild sees no assignment.
    const args = ['-project', fixture.bundle, '-target', 'Kit', '-showBuildSettings', '-json', 'VSXE='];
    texts.forEach((text, index) => {
        args.push(`VSXT${index}=$(VSXE)${text}`, `VSXR${index}=$(VSXT${index}:c99extidentifier)`);
    });
    let settings;
    try {
        const output = run('xcodebuild', args, { cwd: work });
        settings = JSON.parse(output.slice(output.indexOf('[')))[0].buildSettings;
    } catch (error) {
        report(false, 'Xcode evaluates the names', String(error.message || error).split('\n')[0]);
        return;
    }
    const describe = (text) => JSON.stringify(text).replace(/[\u007f-￿]/g, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`);
    const wrong = [];
    let asked = 0;
    texts.forEach((text, index) => {
        // A value the command line didn't carry intact says nothing about the operator.
        if ((settings[`VSXT${index}`] ?? '') !== text) { return; }
        asked += 1;
        const xcode = settings[`VSXR${index}`] ?? '';
        if (xcode !== c99ExtIdentifier(text)) { wrong.push(`${describe(text)}: Xcode ${describe(xcode)}, module ${describe(c99ExtIdentifier(text))}`); }
    });
    report(wrong.length === 0 && asked > texts.length * 0.95, `the module's identifiers are Xcode's for ${asked} of ${texts.length} names and range edges`,
        wrong.slice(0, 4).join(' ;; ') || (asked <= texts.length * 0.95 ? 'too few values survived the command line' : undefined));
}

// ── Local projects (VSXCODE_BUILD_GRAPH_CORPUS) ──────────────────────────────────────
// Such projects are private: what is printed is counts and line numbers, never a name, a path or a message.

/** The lines of the list: a project bundle's absolute path, a tab and a scheme; blank lines and `#` lines skipped. */
function corpusLines(listFile) {
    return fs.readFileSync(listFile, 'utf8').split(/\r?\n/).map((raw, index) => ({ raw, line: index + 1 }))
        .filter(({ raw }) => raw.trim() !== '' && !raw.trimStart().startsWith('#'))
        .map(({ raw, line }) => {
            const tab = raw.indexOf('\t');
            const bundle = tab < 0 ? '' : raw.slice(0, tab).trim();
            const scheme = tab < 0 ? '' : raw.slice(tab + 1).trim();
            if (!bundle || !scheme || !path.isAbsolute(bundle) || !bundle.endsWith('.xcodeproj')) {
                return { line, problem: "is not a project bundle's absolute path, a tab and a scheme" };
            }
            let isBundle = false;
            try { isBundle = fs.statSync(bundle).isDirectory(); } catch { /* not there */ }
            return isBundle ? { line, bundle, scheme } : { line, problem: 'names a project bundle that does not exist' };
        });
}

/** The file a module runs from: its one file unless parsed as a library, else `main.swift` among several, else none. */
function mainFileOf(files, parsedAsLibrary) {
    if (parsedAsLibrary) { return ''; }
    if (files.length === 1) { return files[0]; }
    return files.find((file) => path.basename(file) === 'main.swift') || '';
}

/** Xcode's Swift driver block for each target of the named project: its words and the files of its list, as real paths. */
function compiledTargets(log, projectName) {
    const lines = log.split('\n');
    const found = new Map();
    for (let index = 0; index < lines.length; index += 1) {
        const header = /^SwiftDriver (.+) normal (\S+) com\.apple\.xcode\.tools\.swift\.compiler \(in target '(.+)' from project '(.+)'\)$/.exec(lines[index]);
        if (!header || header[4] !== projectName) { continue; }
        const command = lines.slice(index + 1, index + 5).find((line) => /^\s+builtin-SwiftDriver -- /.test(line));
        if (!command) { continue; }
        const words = shellWords(command.trim().replace(/^builtin-SwiftDriver -- /, '')).slice(1);
        const fileList = (words.find((word) => word.startsWith('@') && word.endsWith('.SwiftFileList')) || '').slice(1);
        let files = [];
        try { files = fs.readFileSync(fileList, 'utf8').split('\n').filter(Boolean).map((entry) => real(shellWords(entry).join(' '))); } catch { /* the list is gone */ }
        found.set(header[3], [...(found.get(header[3]) || []), { words, fileList, files }]);
    }
    return found;
}

/** Compares the graph with Xcode on a copy of each listed project; the copy, its DerivedData and its Core Data classes go whatever happens. */
function checkCorpus(environment, listFile) {
    console.log('local projects (VSXCODE_BUILD_GRAPH_CORPUS)');
    let entries;
    try {
        entries = corpusLines(listFile);
    } catch {
        report(false, 'the list of local projects can be read');
        return;
    }
    report(entries.length > 0, 'the list names local projects', `${entries.length} line(s)`);
    const { buildGraph } = compiled('buildServer/buildGraph.js');
    const { REFUSED_SCHEME } = compiled('buildServer/prepare.js');
    const { derivedSourcesPathForWorkspace } = compiled('utils/coreDataCodegen.js');
    const { runSteps } = require('./lib/extension-harness.js');
    const { writeXcrunShim, shimEnvironment } = require('./lib/xcrun-shim.js');
    for (const entry of entries) {
        const label = `local project on line ${entry.line}`;
        if (entry.problem) {
            report(false, `${label} ${entry.problem}`);
            continue;
        }
        const copyRoot = path.join(environment.root, `corpus-${entry.line}`);
        const work = path.join(copyRoot, 'work');
        const derivedData = path.join(copyRoot, 'DerivedData');
        let step = 'the copy';
        try {
            fs.cpSync(path.dirname(entry.bundle), work, { recursive: true, verbatimSymlinks: true, filter: (source) => path.basename(source) !== '.git' });
            const bundle = path.join(work, path.basename(entry.bundle));

            step = 'the build';
            const build = (action) => {
                const result = spawnSync('xcodebuild', ['-project', bundle, '-scheme', entry.scheme, '-configuration', 'Debug',
                    '-destination', `id=${environment.simulator.udid}`, '-derivedDataPath', derivedData, 'CODE_SIGNING_ALLOWED=NO', action],
                { cwd: work, encoding: 'utf8', maxBuffer: 1024 * 1024 * 1024, timeout: 30 * 60 * 1000 });
                return { action, status: result.status, log: `${result.stdout || ''}\n${result.stderr || ''}` };
            };
            let built = build('build-for-testing');
            const refused = built.status === 70 && built.log.split('\n').some((line) => REFUSED_SCHEME.test(line));
            if (refused) { built = build('build'); }
            if (built.status !== 0) {
                const kept = path.join(environment.root, `corpus-${entry.line}.log`);
                fs.writeFileSync(kept, built.log);
                report(false, `${label}: Xcode builds it`, `exit ${built.status}, ${built.log.split('\n').filter((line) => /error:/.test(line)).length} error line(s); its output is in ${kept}`);
                continue;
            }
            report(true, `${label}: Xcode builds it`, refused ? 'with build: the scheme is refused for testing' : 'for testing');

            step = 'the build graph';
            const definition = ['project.pbxproj', 'project.xcproj'].map((name) => path.join(bundle, name)).find((file) => fs.existsSync(file));
            const graph = buildGraph({
                contents: fs.readFileSync(definition, 'utf8'), projectDir: work, configurationName: 'Debug', destination: 'simulator',
                developerDir: environment.developerDir, productsRoot: path.join(derivedData, 'Build', 'Products'),
                moduleCachePath: path.join(derivedData, 'ModuleCache.noindex'), toolchainSwiftVersion: environment.swiftVersion,
                hostArchitecture: environment.architecture
            });
            if (typeof graph === 'string') {
                report(false, `${label}: the build graph reads the project`);
                continue;
            }
            const xcode = compiledTargets(built.log, path.basename(entry.bundle, '.xcodeproj'));
            let exact = 0;
            let missing = 0;
            for (const [name, blocks] of xcode) {
                const index = graph.findIndex((target) => target.name === name);
                if (index < 0) { missing += 1; continue; }
                const target = graph[index];
                const triple = valueOf(target.compilerArguments, '-target') || '';
                const from = blocks.find(({ words }) => (valueOf(words, '-target') || '').split('-')[0] === triple.split('-')[0]) || blocks[0];
                const withoutParse = (words) => new Set([...semanticFlags(words)].filter((flag) => flag !== '-parse-as-library'));
                const count = (one, other) => [...one].filter((item) => !other.has(item)).length;
                const xcodeSources = listedSources(from.fileList, derivedData);
                const graphSources = new Set(target.sources.map(real));
                const xcodeFlags = withoutParse(from.words);
                const graphFlags = withoutParse(target.compilerArguments);
                const differences = [
                    valueOf(from.words, '-module-name') !== target.moduleName ? 'module name' : '',
                    count(xcodeSources, graphSources) + count(graphSources, xcodeSources) > 0
                        ? `sources: ${count(xcodeSources, graphSources)} only Xcode's, ${count(graphSources, xcodeSources)} only the graph's` : '',
                    count(xcodeFlags, graphFlags) + count(graphFlags, xcodeFlags) > 0
                        ? `flags: ${count(xcodeFlags, graphFlags)} only Xcode's, ${count(graphFlags, xcodeFlags)} only the graph's` : '',
                    real(valueOf(from.words, '-sdk') || '') !== real(valueOf(target.compilerArguments, '-sdk') || '') ? 'SDK' : '',
                    valueOf(from.words, '-target') !== triple ? 'triple' : '',
                    mainFileOf(from.files, from.words.includes('-parse-as-library')) !== mainFileOf([...graphSources], target.compilerArguments.includes('-parse-as-library'))
                        ? 'main file' : ''
                ].filter(Boolean);
                if (differences.length === 0) {
                    exact += 1;
                } else {
                    report(false, `${label}, target ${index + 1} of the graph: as Xcode compiled it`, differences.join('; '));
                }
            }
            report(xcode.size > 0 && exact === xcode.size, `${label}: every project target Xcode compiled is the graph's`,
                `${exact} of ${xcode.size}${missing > 0 ? `, ${missing} the graph does not have` : ''}`);

            step = 'the generated package';
            const shim = writeXcrunShim(path.join(copyRoot, 'shim'));
            const beforeOpen = fs.readFileSync(definition, 'utf8');
            // A large open stays silent past a step's quiet and logs no end, so the manifest written after this marker ends it.
            const opened = path.join(copyRoot, 'opened');
            fs.writeFileSync(opened, '');
            // A large project's activation takes longer than the harness's own limit allows.
            runSteps({ root: work, statePath: path.join(copyRoot, 'state.json') }, [
                { kind: 'activate' },
                { kind: 'file', untilNewer: { files: [path.join(work, 'Package.swift')], than: opened }, timeoutMs: 5 * 60 * 1000 }
            ], { environment: shimEnvironment(shim, 'missing'), timeoutMs: 10 * 60 * 1000 });
            const afterOpen = fs.readFileSync(definition, 'utf8');
            report(afterOpen === beforeOpen, `${label}: opening leaves the project file unchanged`,
                afterOpen === beforeOpen ? '' : `${beforeOpen.split('\n').length} line(s) before, ${afterOpen.split('\n').length} after`);
            const described = fs.existsSync(path.join(work, 'Package.swift'))
                ? spawnSync('xcrun', ['swift', 'package', '--package-path', work, '--scratch-path', path.join(copyRoot, 'swiftpm'), 'describe', '--type', 'json'],
                    { cwd: copyRoot, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: 15 * 60 * 1000 })
                : undefined;
            let targets;
            try { targets = described && described.status === 0 ? JSON.parse(described.stdout.slice(described.stdout.indexOf('{'))).targets.length : undefined; } catch { targets = undefined; }
            report(targets !== undefined, `${label}: SwiftPM loads the Package.swift package mode generates`,
                targets !== undefined ? `${targets} target(s)` : described ? `exit ${described.status}, ${(described.stderr || '').split('\n').filter((line) => /error/.test(line)).length} error line(s)` : 'none was generated');
        } catch {
            // The message names paths of the project: only the step is said.
            report(false, `${label}: ${step} ends without an error`);
        } finally {
            fs.rmSync(copyRoot, { recursive: true, force: true });
            fs.rmSync(derivedSourcesPathForWorkspace(work), { recursive: true, force: true });
        }
    }
}

// ── Run ──────────────────────────────────────────────────────────────────────────────

/** The selected Xcode must read JSON project files and build for iOS 27: both fixtures need it. */
function environmentOrExit() {
    try {
        run('/usr/bin/xcrun', ['-f', 'xcprojformatter']);
    } catch {
        console.error('test:build-graph needs Xcode 27.2 or later selected: `xcrun -f xcprojformatter` found nothing.');
        process.exit(1);
    }
    const swiftUI = swiftUIFixture().text;
    const minimum = [...swiftUI.matchAll(/IPHONEOS_DEPLOYMENT_TARGET = ([0-9.]+);/g)].map((match) => match[1]).sort(compareVersions).pop();
    const simulator = pickSimulator(minimum);
    if (!simulator) {
        console.error(`test:build-graph needs an available iPhone simulator on iOS ${minimum} or later; install one in Xcode and run again.`);
        process.exit(1);
    }
    return {
        developerDir: run('xcode-select', ['-p']).trim(),
        swiftVersion: run('xcrun', ['swiftc', '--version']).match(/Apple Swift version (\d+\.\d+)/)?.[1] || '6.4',
        architecture: os.arch() === 'x64' ? 'x86_64' : 'arm64',
        simulator,
        root: fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vsxcode-build-graph-')))
    };
}

async function main() {
    if (UPDATE) {
        fs.writeFileSync(GOLDEN, `${JSON.stringify(swiftSettingsCases(), null, 1)}\n`);
        console.log(`Rewrote ${path.relative(REPO, GOLDEN)}; review that diff, then run the check without --update.`);
        return;
    }

    checkSwiftSettings();
    checkListItems();

    const environment = environmentOrExit();
    try {
        const simulator = `-destination "id=${environment.simulator.udid}"`;
        const graph = graphFixture();
        const graphWork = layOut(environment.root, 'Graph', graph);
        // More folders under the fixture's recursive header search path than Xcode takes from one: it stops at 1,024.
        for (let index = 0; index < 1100; index += 1) {
            fs.mkdirSync(path.join(graphWork, 'Deep', 'many', `d${String(index).padStart(4, '0')}`), { recursive: true });
        }
        await checkBuild('build-graph fixture, simulator', environment,
            { work: graphWork, fixture: graph, scheme: 'App', destination: simulator, graphDestination: 'simulator' });
        await checkBuild('build-graph fixture, iOS device', environment,
            { work: graphWork, fixture: graph, scheme: 'App', destination: '-destination generic/platform=iOS', graphDestination: 'device' });
        await checkBuild('build-graph fixture, My Mac', environment,
            { work: graphWork, fixture: graph, scheme: 'Both', destination: `-destination 'platform=macOS'`, graphDestination: 'mac' });

        // Its target's list items are split as Xcode splits them, under a project folder with a space.
        const swiftUI = swiftUIFixture();
        swiftUI.text = withListItems(swiftUI.text);
        const swiftUIWork = layOut(environment.root, 'SwiftUI Sample', swiftUI);
        await checkBuild('SwiftUI fixture, simulator', environment,
            { work: swiftUIWork, fixture: swiftUI, scheme: 'SwiftUISample', destination: simulator, graphDestination: 'simulator' });
        await checkBuild('SwiftUI fixture, My Mac', environment,
            { work: swiftUIWork, fixture: swiftUI, scheme: 'SwiftUISample', destination: `-destination 'platform=macOS'`, graphDestination: 'mac' });
        // Release as the editor builds it: its settings on the command line, and the level VSXcode translates them by.
        const { editorConfigurationSettings, editorTranslatedSettings } = compiled('generators/buildTasks.js');
        await checkBuild('SwiftUI fixture, simulator, Release as the editor builds it', environment,
            { work: swiftUIWork, fixture: swiftUI, scheme: 'SwiftUISample', destination: simulator, graphDestination: 'simulator',
                configuration: 'Release', settings: editorConfigurationSettings('Release'), commandLineSettings: editorTranslatedSettings('Release') });

        for (const languageMode of ['6.0', '5.0']) {
            const flagParity = flagParityFixture(languageMode);
            const flagParityWork = layOut(environment.root, `FlagParity-${languageMode}`, flagParity);
            for (const scheme of ['FlagParityTarget', 'FlagParityInherited']) {
                await checkBuild(`flag-parity fixture at Swift ${languageMode}, ${scheme}, simulator`, environment,
                    { work: flagParityWork, fixture: flagParity, scheme, destination: simulator, graphDestination: 'simulator' });
            }
        }

        checkFormats(environment);
        checkUsedTargets(environment);
        checkFolderTypes(environment);
        checkModuleNames(environment);
        if (process.env.VSXCODE_BUILD_GRAPH_CORPUS) {
            checkCorpus(environment, process.env.VSXCODE_BUILD_GRAPH_CORPUS);
        }
    } catch (error) {
        // Something threw before the checks finished: say where the logs are instead of leaving the folder unnamed.
        console.log(`        work folder kept in ${environment.root}`);
        throw error;
    } finally {
        // The classes VSXcode's momc generated for the laid-out fixtures live under the home folder.
        const { derivedSourcesBasePath, workspaceKey } = compiled('utils/coreDataCodegen.js');
        for (const name of fs.readdirSync(environment.root)) {
            fs.rmSync(path.join(derivedSourcesBasePath(), workspaceKey(path.join(environment.root, name))), { recursive: true, force: true });
        }
    }

    if (failures > 0) {
        console.log(`        logs kept in ${environment.root}`);
        console.log(`\n${failures} build graph failure(s).`);
        process.exit(1);
    }
    fs.rmSync(environment.root, { recursive: true, force: true });
    console.log('\nBuild graph OK.');
}

main().catch((error) => {
    console.error(error.stack || error);
    process.exit(1);
});
