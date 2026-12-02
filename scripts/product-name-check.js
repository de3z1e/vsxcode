#!/usr/bin/env node
/**
 * Product name check: does VSXcode name a target's product as Xcode does?
 *
 * Build & Run installs `<product name>.app` from the build's products folder and attaches to a process of that name,
 * so the name has to be the one Xcode builds by: the PRODUCT_NAME build setting as Xcode evaluates it. The target's
 * `productName` field is not that: Xcode writes it when the target is made and leaves it (the app template of
 * Xcode 27 writes `MyApp` whatever the target is called).
 *
 * The fixture is that template's project (scripts/fixtures/pbxproj/xcode27-swiftui.txt: a target named
 * SwiftUISample whose field says MyApp). For each variant of its PRODUCT_NAME, laid out in a temp folder under a
 * project file with another name, the selected Xcode is asked for the setting (`xcodebuild -showBuildSettings`), and
 * src/utils/productName.ts must give the same. Six variants are ones VSXcode cannot evaluate from the project file
 * (a name defined nowhere in it, which an .xcconfig could define, alone, with text or as a nested reference's outer
 * name; an operator it doesn't have; no value at all): for those it must give its guess, the target's field, or the
 * target's name where the field holds a reference, and the check prints what Xcode says beside it.
 *
 * First, with no Xcode, the variants whose answers were recorded from Xcode 27.2 (2026-12-01): nested references
 * (`$(A_$(B))`, `$($(KEY))`), `$(inherited)` inside a value at the target and the project and with nothing below, in
 * PRODUCT_NAME, PRODUCT_MODULE_NAME and a setting PRODUCT_NAME refers to, `$(CONFIGURATION)` in Debug and Release,
 * `$(PROJECT_NAME)`, an unclosed `$(`, and a field holding a reference: VSXcode's product name and the build graph's
 * module name must equal the recorded ones, or be VSXcode's guess where a recording says it can't evaluate the value.
 * Then, with Xcode, every variant against `xcodebuild -showBuildSettings`, and each recording against what this Xcode
 * gives now.
 *
 * The live half requires a full Xcode. Re-run after every Xcode upgrade.
 *
 * Usage: npm run test:product-name
 */
// What this check covers, in full (moved from CLAUDE.md):
// `npm run test:product-name` — Check that VSXcode names a target's product as Xcode does (`src/utils/productName.ts`).
// For sixteen variants of the Xcode 27 app fixture's `PRODUCT_NAME` (the template's `$(TARGET_NAME)`, literals, curly
// braces, text around a reference, `$(PROJECT_NAME)`, `c99extidentifier`, a value set at the project only or inherited
// from it, another setting of the target's or the project's, one value per configuration), each laid out under a
// project file of another name, the selected Xcode is asked for the setting (`xcodebuild -showBuildSettings`) and
// VSXcode must give the same, which is never the target's `productName` field (`MyApp` in that fixture). For the
// variants VSXcode cannot evaluate from the project file (a name defined nowhere in it, alone, with text or as a nested
// reference's outer name; `rfc1034identifier`; no value anywhere) it must give that field, or the target's name where
// the field holds a reference, and the check prints what Xcode says beside it. Fourteen variants (`$(PROJECT_NAME)` and
// thirteen more: nested references, `$(inherited)`, `$(CONFIGURATION)`, an unclosed reference, a field holding a
// reference) carry Xcode 27.2's answers, product and module name, written here: the recorded half checks VSXcode against
// them with no Xcode, and the live half checks them against the selected Xcode. **Re-run after every Xcode upgrade**.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO = path.resolve(__dirname, '..');
const OUT = path.join(REPO, 'out');
const { resolveProductName } = require(path.join(OUT, 'utils', 'productName.js'));
const { buildGraph } = require(path.join(OUT, 'buildServer', 'buildGraph.js'));
const { c99ExtIdentifier } = require(path.join(OUT, 'utils', 'c99Identifier.js'));
const { parseNativeTargets } = require(path.join(OUT, 'parsers', 'targets.js'));

const FIXTURE = fs.readFileSync(path.join(__dirname, 'fixtures', 'pbxproj', 'xcode27-swiftui.txt'), 'utf8');
const PROJECT_FILE = 'Demo Project.xcodeproj';
const FIELD = 'MyApp';
const TARGET_LINE = 'PRODUCT_NAME = "$(TARGET_NAME)";';
const TARGET_NAME = 'name = "SwiftUISample";';
const T = '\t\t\t\t';
const PROJECT_ANCHOR = '\t\t\t\tGCC_NO_COMMON_BLOCKS = YES;\n';

let failures = 0;
function report(ok, label, detail) {
    console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}${detail !== undefined && detail !== '' ? `  (${detail})` : ''}`);
    if (!ok) { failures += 1; }
}

/** `text` with every `from` replaced by `to`; `from` must occur exactly `times` times. */
function replaceEach(text, from, to, times) {
    const count = text.split(from).length - 1;
    if (count !== times) { throw new Error(`the fixture holds ${count} of ${JSON.stringify(from)}, not ${times}`); }
    return text.split(from).join(to);
}
/** The target's own PRODUCT_NAME, in both of its configurations. */
const atTarget = (text, line) => replaceEach(text, TARGET_LINE, line, 2);
/** A setting of the project's, in both of its configurations. */
const atProject = (text, line) => replaceEach(text, PROJECT_ANCHOR, `${PROJECT_ANCHOR}\t\t\t\t${line}\n`, 2);
const named = (text, name) => replaceEach(text, TARGET_NAME, `name = ${JSON.stringify(name)};`, 1);

// `guess`: VSXcode cannot evaluate the value from the project file and gives the target's field.
const VARIANTS = [
    { label: "as Xcode's template writes it, $(TARGET_NAME)", make: (text) => text },
    { label: 'a literal', make: (text) => atTarget(text, 'PRODUCT_NAME = Other;') },
    { label: 'a literal with a space', make: (text) => atTarget(text, 'PRODUCT_NAME = "Other App";') },
    { label: 'the reference in curly braces', make: (text) => atTarget(text, 'PRODUCT_NAME = "${TARGET_NAME}";') },
    { label: 'text around the reference', make: (text) => atTarget(text, 'PRODUCT_NAME = "My $(TARGET_NAME)";') },
    { label: "the project's name", recorded: { product: 'Demo Project', module: 'Demo_Project' }, make: (text) => atTarget(text, 'PRODUCT_NAME = "$(PROJECT_NAME)";') },
    { label: 'c99extidentifier of a name with a space and a hyphen', target: 'Swift UI-Sample', make: (text) => named(atTarget(text, 'PRODUCT_NAME = "$(TARGET_NAME:c99extidentifier)";'), 'Swift UI-Sample') },
    { label: 'set at the project only', make: (text) => atProject(atTarget(text, ''), 'PRODUCT_NAME = FromProject;') },
    { label: "the project's value, inherited", make: (text) => atProject(atTarget(text, 'PRODUCT_NAME = "$(inherited)";'), 'PRODUCT_NAME = Base;') },
    { label: 'another setting of the target', make: (text) => atTarget(text, 'APP_NAME = Defined;\n\t\t\t\tPRODUCT_NAME = "$(APP_NAME)";') },
    { label: 'another setting of the project', make: (text) => atProject(atTarget(text, 'PRODUCT_NAME = "$(APP_NAME)";'), 'APP_NAME = FromProjectSetting;') },
    {
        label: 'one value per configuration, asked for Release', configuration: 'Release',
        make: (text) => {
            const [before, ...rest] = text.split(TARGET_LINE);
            if (rest.length !== 2) { throw new Error('the fixture does not hold two target-level PRODUCT_NAME lines'); }
            return `${before}PRODUCT_NAME = ForDebug;${rest[0]}PRODUCT_NAME = ForRelease;${rest[1]}`;
        }
    },
    { label: 'a name defined nowhere in the project file', guess: true, make: (text) => atTarget(text, 'PRODUCT_NAME = "$(APP_NAME)";') },
    { label: 'a name defined nowhere, with text beside it', guess: true, make: (text) => atTarget(text, 'PRODUCT_NAME = "App$(APP_SUFFIX)";') },
    { label: 'rfc1034identifier, an operator VSXcode does not have', guess: true, target: 'Swift UI Sample', make: (text) => named(atTarget(text, 'PRODUCT_NAME = "$(TARGET_NAME:rfc1034identifier)";'), 'Swift UI Sample') },
    { label: 'no value anywhere', guess: true, make: (text) => atTarget(text, '') },
    // Recorded from Xcode 27.2 on 2026-12-01 (`recorded`: its PRODUCT_NAME and PRODUCT_MODULE_NAME; `null` where the
    // JSON gives none). A recorded `guess` is a value VSXcode can't evaluate, and the guess VSXcode must give instead.
    { label: 'a nested reference, both names defined', recorded: { product: 'Lite', module: 'Lite' }, make: (text) => atTarget(text, `VARIANT = PRO;\n${T}APP_NAME_PRO = Lite;\n${T}PRODUCT_NAME = "$(APP_NAME_$(VARIANT))";`) },
    { label: 'a nested reference whose outer name is defined nowhere', guess: true, recorded: { product: '', module: null }, make: (text) => atTarget(text, `VARIANT = PRO;\n${T}PRODUCT_NAME = "$(APP_NAME_$(VARIANT))";`) },
    { label: 'a nested reference through TARGET_NAME', recorded: { product: 'Nested', module: 'Nested' }, make: (text) => atTarget(text, `NAME_SwiftUISample = Nested;\n${T}PRODUCT_NAME = "$(NAME_$(TARGET_NAME))";`) },
    { label: 'a reference naming a reference, $($(KEY))', recorded: { product: 'Keyed', module: 'Keyed' }, make: (text) => atTarget(text, `KEY = APP_NAME;\n${T}APP_NAME = Keyed;\n${T}PRODUCT_NAME = "$($(KEY))";`) },
    { label: '$(inherited) with text, over the project\'s value', recorded: { product: 'BaseDev', module: 'BaseDev' }, make: (text) => atProject(atTarget(text, 'PRODUCT_NAME = "$(inherited)Dev";'), 'PRODUCT_NAME = Base;') },
    { label: '$(inherited) with text, nothing below: the default, empty', recorded: { product: 'Dev', module: 'Dev' }, make: (text) => atTarget(text, 'PRODUCT_NAME = "$(inherited)Dev";') },
    { label: '$(inherited) in a setting PRODUCT_NAME refers to', recorded: { product: 'BasePlus', module: 'BasePlus' }, make: (text) => atProject(atTarget(text, `APP_NAME = "$(inherited)Plus";\n${T}PRODUCT_NAME = "$(APP_NAME)";`), 'APP_NAME = Base;') },
    { label: 'PRODUCT_MODULE_NAME $(inherited)_Beta over the project\'s', recorded: { product: 'SwiftUISample', module: 'Base_Beta' }, make: (text) => atProject(atTarget(text, `PRODUCT_MODULE_NAME = "$(inherited)_Beta";\n${T}PRODUCT_NAME = "$(TARGET_NAME)";`), 'PRODUCT_MODULE_NAME = Base;') },
    { label: 'PRODUCT_MODULE_NAME $(inherited)_Beta, nothing below: Xcode\'s default', recorded: { product: 'SwiftUISample', module: 'SwiftUISample_Beta' }, make: (text) => atTarget(text, `PRODUCT_MODULE_NAME = "$(inherited)_Beta";\n${T}PRODUCT_NAME = "$(TARGET_NAME)";`) },
    { label: 'the configuration\'s name, in Debug', recorded: { product: 'SwiftUISample-Debug', module: 'SwiftUISample_Debug' }, make: (text) => atTarget(text, 'PRODUCT_NAME = "$(TARGET_NAME)-$(CONFIGURATION)";') },
    { label: 'the configuration\'s name, in Release', configuration: 'Release', recorded: { product: 'SwiftUISample-Release', module: 'SwiftUISample_Release' }, make: (text) => atTarget(text, 'PRODUCT_NAME = "$(TARGET_NAME)-$(CONFIGURATION)";') },
    { label: 'an unclosed reference: dropped with the rest of the value', recorded: { product: 'App', module: 'App' }, make: (text) => atTarget(text, 'PRODUCT_NAME = "App$(UNCLOSED";') },
    {
        label: 'a field holding a reference, no PRODUCT_NAME anywhere', guess: 'target', recorded: { product: '', module: null },
        make: (text) => replaceEach(atTarget(text, ''), '\t\t\tproductName = MyApp;\n', '\t\t\tproductName = "$(TARGET_NAME)";\n', 1)
    }
];

/** What VSXcode must give for a variant it can't evaluate: the target's field, unless that holds a reference. */
const guessOf = (variant, targetName) => (variant.guess === 'target' ? targetName : FIELD);

/** The build graph's module name for the variant's target, with a placeholder developer folder: it needs no SDK. */
function graphModule(contents, folder, targetName, configuration) {
    const graph = buildGraph({
        contents, projectDir: folder, projectName: path.basename(PROJECT_FILE, '.xcodeproj'), configurationName: configuration, destination: 'simulator',
        developerDir: path.join(folder, 'NoXcode'), productsRoot: path.join(folder, 'Products'), moduleCachePath: path.join(folder, 'ModuleCache'),
        toolchainSwiftVersion: '6.4', hostArchitecture: 'arm64'
    });
    // The graph is its targets, or the reason the project file can't be read.
    return Array.isArray(graph) ? (graph.find((candidate) => candidate.name === targetName) || {}).moduleName : `unreadable: ${graph}`;
}

/** The recorded half: VSXcode against Xcode 27.2's recorded answers, with no Xcode. */
function recorded() {
    console.log("the product and module names, against Xcode 27.2's recorded answers");
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vsxcode-product-name-recorded-')));
    try {
        VARIANTS.filter((variant) => variant.recorded).forEach((variant, index) => {
            const folder = path.join(root, String(index));
            fs.mkdirSync(folder, { recursive: true });
            const contents = variant.make(FIXTURE);
            const targetName = variant.target || 'SwiftUISample';
            const configuration = variant.configuration || 'Debug';
            const target = parseNativeTargets(contents).find((candidate) => candidate.name === targetName);
            const product = target ? resolveProductName(contents, target, PROJECT_FILE, configuration) : undefined;
            const module = graphModule(contents, folder, targetName, configuration);
            const want = variant.guess ? { product: guessOf(variant, targetName), module: c99ExtIdentifier(guessOf(variant, targetName)) } : variant.recorded;
            report(product === want.product && module === want.module,
                variant.guess ? `${variant.label}: VSXcode's guess (Xcode gives ${JSON.stringify(variant.recorded.product)})` : variant.label,
                `VSXcode ${JSON.stringify(product)} / ${JSON.stringify(module)}; ${variant.guess ? 'guess' : 'Xcode'} ${JSON.stringify(want.product)} / ${JSON.stringify(want.module)}`);
        });
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
}

function main() {
    recorded();
    console.log('the product name, against xcodebuild -showBuildSettings');
    const version = spawnSync('xcodebuild', ['-version'], { encoding: 'utf8' });
    if (version.status !== 0) {
        report(false, 'a full Xcode is selected', (version.stderr || version.stdout || '').trim().split('\n')[0]);
        return;
    }
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vsxcode-product-name-')));
    try {
        VARIANTS.forEach((variant, index) => {
            const folder = path.join(root, String(index));
            const bundle = path.join(folder, PROJECT_FILE);
            fs.mkdirSync(bundle, { recursive: true });
            const contents = variant.make(FIXTURE);
            fs.writeFileSync(path.join(bundle, 'project.pbxproj'), contents);
            const targetName = variant.target || 'SwiftUISample';
            const configuration = variant.configuration || 'Debug';
            const shown = spawnSync('xcodebuild', ['-showBuildSettings', '-json', '-project', bundle, '-target', targetName, '-configuration', configuration], { encoding: 'utf8', cwd: folder });
            let xcode;
            let xcodeModule;
            try {
                const settings = JSON.parse(shown.stdout)[0].buildSettings;
                xcode = settings.PRODUCT_NAME;
                xcodeModule = settings.PRODUCT_MODULE_NAME ?? null;
            } catch { /* reported below */ }
            const target = parseNativeTargets(contents).find((candidate) => candidate.name === targetName);
            const resolved = target ? resolveProductName(contents, target, PROJECT_FILE, configuration) : undefined;
            if (xcode === undefined || !target) {
                report(false, variant.label, xcode === undefined ? `xcodebuild gave no PRODUCT_NAME: ${(shown.stderr || '').trim().split('\n').pop()}` : `no target named ${targetName}`);
            } else if (variant.guess) {
                const guess = guessOf(variant, targetName);
                report(resolved === guess && xcode !== guess, `${variant.label}: ${variant.guess === 'target' ? "the target's name" : "the target's field"}, as a guess`,
                    `VSXcode ${JSON.stringify(resolved)}; Xcode ${JSON.stringify(xcode)}`);
            } else {
                report(resolved === xcode && xcode !== FIELD && xcode.length > 0, variant.label, `VSXcode ${JSON.stringify(resolved)}; Xcode ${JSON.stringify(xcode)}`);
            }
            if (xcode !== undefined && variant.recorded) {
                report(xcode === variant.recorded.product && xcodeModule === variant.recorded.module, `${variant.label}: this Xcode still gives the recorded answer`,
                    `now ${JSON.stringify(xcode)} / ${JSON.stringify(xcodeModule)}; recorded ${JSON.stringify(variant.recorded.product)} / ${JSON.stringify(variant.recorded.module)}`);
            }
        });
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
}

main();
if (failures > 0) {
    console.log(`\n${failures} product name failure(s).`);
    process.exit(1);
}
console.log('\nProduct name OK.');
