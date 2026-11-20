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
 * src/utils/productName.ts must give the same. Four variants are ones VSXcode cannot evaluate from the project file
 * (a name defined nowhere in it, which an .xcconfig could define; an operator it doesn't have; no value at all): for
 * those it must give the target's field, its guess, and the check prints what Xcode says beside it.
 *
 * Requires a full Xcode. Re-run after every Xcode upgrade.
 *
 * Usage: npm run test:product-name
 */
// What this check covers, in full (moved from CLAUDE.md):
// `npm run test:product-name` — Check that VSXcode names a target's product as Xcode does (`src/utils/productName.ts`).
// For sixteen variants of the Xcode 27 app fixture's `PRODUCT_NAME` (the template's `$(TARGET_NAME)`, literals, curly
// braces, text around a reference, `$(PROJECT_NAME)`, `c99extidentifier`, a value set at the project only or inherited
// from it, another setting of the target's or the project's, one value per configuration), each laid out under a
// project file of another name, the selected Xcode is asked for the setting (`xcodebuild -showBuildSettings`) and
// VSXcode must give the same, which is never the target's `productName` field (`MyApp` in that fixture). For the four
// variants VSXcode cannot evaluate from the project file (a name defined nowhere in it, alone or with text;
// `rfc1034identifier`; no value anywhere) it must give that field, and the check prints what Xcode says beside it.
// Requires a full Xcode; **re-run after every Xcode upgrade**.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO = path.resolve(__dirname, '..');
const OUT = path.join(REPO, 'out');
const { resolveProductName } = require(path.join(OUT, 'utils', 'productName.js'));
const { parseNativeTargets } = require(path.join(OUT, 'parsers', 'targets.js'));

const FIXTURE = fs.readFileSync(path.join(__dirname, 'fixtures', 'pbxproj', 'xcode27-swiftui.txt'), 'utf8');
const PROJECT_FILE = 'Demo Project.xcodeproj';
const FIELD = 'MyApp';
const TARGET_LINE = 'PRODUCT_NAME = "$(TARGET_NAME)";';
const TARGET_NAME = 'name = "SwiftUISample";';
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
    { label: "the project's name", make: (text) => atTarget(text, 'PRODUCT_NAME = "$(PROJECT_NAME)";') },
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
    { label: 'no value anywhere', guess: true, make: (text) => atTarget(text, '') }
];

function main() {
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
            try { xcode = JSON.parse(shown.stdout)[0].buildSettings.PRODUCT_NAME; } catch { /* reported below */ }
            const target = parseNativeTargets(contents).find((candidate) => candidate.name === targetName);
            const resolved = target ? resolveProductName(contents, target, PROJECT_FILE, configuration) : undefined;
            if (xcode === undefined || !target) {
                report(false, variant.label, xcode === undefined ? `xcodebuild gave no PRODUCT_NAME: ${(shown.stderr || '').trim().split('\n').pop()}` : `no target named ${targetName}`);
            } else if (variant.guess) {
                report(target.productName === FIELD && resolved === FIELD && xcode !== FIELD, `${variant.label}: the target's field, as a guess`,
                    `VSXcode ${JSON.stringify(resolved)}; Xcode ${JSON.stringify(xcode)}`);
            } else {
                report(resolved === xcode && xcode !== FIELD && xcode.length > 0, variant.label, `VSXcode ${JSON.stringify(resolved)}; Xcode ${JSON.stringify(xcode)}`);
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
