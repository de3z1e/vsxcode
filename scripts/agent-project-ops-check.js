#!/usr/bin/env node
/**
 * Agent project operations check: verifies pure-Node sync core, hardened pbxproj build-setting writer,
 * and src/agent/projectOps.ts (inspectProject, whichTargets, addProjectFiles, syncProjectFiles,
 * setProjectBuildSetting, validateProject) with ZERO vscode stub.
 *
 * Usage: npm run test:agent-project-ops
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const REPO = path.resolve(__dirname, '..');
const OUT = path.join(REPO, 'out');
const FIXTURES = path.join(__dirname, 'fixtures');

// Loaded directly in plain Node with zero vscode stub — fails immediately if any module imports vscode.
const { readProject } = require(path.join(OUT, 'parsers', 'projectIndex.js'));
const { parseBuildConfigurations } = require(path.join(OUT, 'parsers', 'buildSettings.js'));
const { updateBuildSetting } = require(path.join(OUT, 'writers', 'pbxproj.js'));
const {
    SENSITIVE_BUILD_SETTING_KEYS,
    addProjectFiles,
    inspectProject,
    isSensitiveBuildSetting,
    setProjectBuildSetting,
    syncProjectFiles,
    validateProject,
    whichTargets
} = require(path.join(OUT, 'agent', 'projectOps.js'));

let failures = 0;
function report(ok, label, detail) {
    console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}${detail !== undefined && detail !== '' ? `  (${detail})` : ''}`);
    if (!ok) { failures += 1; }
}

function plutilLint(text) {
    try {
        execFileSync('/usr/bin/plutil', ['-lint', '-'], { input: text, stdio: ['pipe', 'pipe', 'pipe'] });
        return true;
    } catch {
        return false;
    }
}

function xcprojFormatterAccepts(bundlePath) {
    try {
        execFileSync('/usr/bin/xcrun', ['xcprojformatter', bundlePath], { stdio: ['ignore', 'pipe', 'pipe'] });
        return true;
    } catch {
        return false;
    }
}

function writeFile(filePath, contents) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, contents, 'utf8');
}

function makeDataModel(bundleDir, versionName = 'Model.xcdatamodel') {
    fs.mkdirSync(path.join(bundleDir, versionName), { recursive: true });
    writeFile(
        path.join(bundleDir, versionName, 'contents'),
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<model type="com.apple.IDECoreDataModeler.DataModel" documentVersion="1.0" sourceLanguage="Swift"/>\n'
    );
}

function setupFixtureAppWorkspace(root, format = 'xcproj', bundleName = 'FixtureApp.xcodeproj') {
    const bundlePath = path.join(root, bundleName);
    fs.mkdirSync(bundlePath, { recursive: true });
    if (format === 'xcproj') {
        const text = fs.readFileSync(path.join(FIXTURES, 'xcproj', 'FixtureApp.xcproj.txt'), 'utf8');
        fs.writeFileSync(path.join(bundlePath, 'project.xcproj'), text, 'utf8');
    } else {
        const text = fs.readFileSync(path.join(FIXTURES, 'file-sync', 'FixtureApp.pbxproj.txt'), 'utf8');
        fs.writeFileSync(path.join(bundlePath, 'project.pbxproj'), text, 'utf8');
    }
    writeFile(path.join(root, 'MyApp', 'Helpers.swift'), 'enum Helpers {}\n');
    writeFile(path.join(root, 'MyApp', 'Models', 'Model.swift'), 'struct Model {}\n');
    makeDataModel(path.join(root, 'MyApp', 'Models', 'Store.xcdatamodeld'), 'Store.xcdatamodel');
    writeFile(path.join(root, 'MyApp', 'Services', 'Service.swift'), 'struct Service {}\n');
    writeFile(path.join(root, 'MyApp', 'Views', 'Bar.swift'), 'struct Bar {}\n');
    writeFile(path.join(root, 'MyApp', 'Views', 'ContentView.swift'), 'struct ContentView {}\n');
    writeFile(path.join(root, 'MyApp', 'Views', 'Rename.swift'), 'struct Rename {}\n');
    writeFile(path.join(root, 'MyKit', 'Constants.swift'), 'enum Constants {}\n');
    writeFile(path.join(root, 'MyKit', 'Helpers.swift'), 'enum KitHelpers {}\n');
    writeFile(path.join(root, 'Shared', 'SharedUtil.swift'), 'enum SharedUtil {}\n');
    writeFile(path.join(root, 'SyncKit', 'SyncFile.swift'), 'enum SyncFile {}\n');
    return bundlePath;
}

// ── 1. Direct pbxproj.updateBuildSetting edge cases ──────────────────────────

function checkPbxprojUpdateBuildSetting() {
    console.log('pbxproj.updateBuildSetting edge cases');
    const explicit = fs.readFileSync(path.join(FIXTURES, 'pbxproj', 'explicit-app.txt'), 'utf8');
    const targetDebug = '5A0000000000000000000A05';
    const projectDebug = 'C30000000000000000000A02';

    // Regex-metacharacter conditional key
    const withCond = updateBuildSetting(explicit, projectDebug, 'CODE_SIGN_IDENTITY[sdk=iphoneos*]', 'Apple Development');
    const condCfg = parseBuildConfigurations(withCond).get(projectDebug);
    report(
        plutilLint(withCond) && condCfg?.raw['CODE_SIGN_IDENTITY[sdk=iphoneos*]'] === 'Apple Development',
        'replaces existing conditional key containing regex metacharacters ([*])',
        String(condCfg?.raw['CODE_SIGN_IDENTITY[sdk=iphoneos*]'])
    );

    // Suffix-colliding key: inserting SWIFT_FLAGS must NOT touch OTHER_SWIFT_FLAGS
    const withSuffix = updateBuildSetting(explicit, targetDebug, 'SWIFT_FLAGS', '-DONLY_SHORT');
    const suffixCfg = parseBuildConfigurations(withSuffix).get(targetDebug);
    report(
        plutilLint(withSuffix)
            && suffixCfg?.raw['SWIFT_FLAGS'] === '-DONLY_SHORT'
            && suffixCfg?.raw['OTHER_SWIFT_FLAGS'] === '$(inherited) "-D" "SAMPLE_FLAG"',
        'inserts SWIFT_FLAGS without clobbering OTHER_SWIFT_FLAGS',
        `${suffixCfg?.raw['SWIFT_FLAGS']} | ${suffixCfg?.raw['OTHER_SWIFT_FLAGS']}`
    );

    // Replacing existing multi-line parenthesized list entry (containing "$(inherited)" and quoted ")")
    const withListReplaced = updateBuildSetting(explicit, targetDebug, 'HEADER_SEARCH_PATHS', '$(inherited) $(SRCROOT)/NewInclude');
    const listCfg = parseBuildConfigurations(withListReplaced).get(targetDebug);
    report(
        plutilLint(withListReplaced) && listCfg?.raw['HEADER_SEARCH_PATHS'] === '$(inherited) $(SRCROOT)/NewInclude',
        'replaces multi-line parenthesized array setting cleanly',
        JSON.stringify(listCfg?.raw['HEADER_SEARCH_PATHS'])
    );

    // Replacing a scalar containing quoted ";"
    const seededSemi = updateBuildSetting(explicit, targetDebug, 'CUSTOM_SEMI', 'alpha; beta; gamma');
    const replacedSemi = updateBuildSetting(seededSemi, targetDebug, 'CUSTOM_SEMI', 'delta');
    const semiCfg = parseBuildConfigurations(replacedSemi).get(targetDebug);
    report(
        plutilLint(seededSemi) && plutilLint(replacedSemi) && semiCfg?.raw['CUSTOM_SEMI'] === 'delta',
        'handles and replaces scalar values containing quoted semicolons',
        String(semiCfg?.raw['CUSTOM_SEMI'])
    );

    // Empty string "", spaces, quotes, backslashes, and "//" (OpenStep comment opener!)
    let tricky = updateBuildSetting(explicit, targetDebug, 'EMPTY_VAL', '');
    tricky = updateBuildSetting(tricky, targetDebug, 'SLASH_VAL', '//foo/bar "quoted" \\path');
    tricky = updateBuildSetting(tricky, targetDebug, 'INHERITED_VAL', '$(inherited) -DFOO=1');
    const trickyCfg = parseBuildConfigurations(tricky).get(targetDebug);
    report(
        plutilLint(tricky)
            && trickyCfg?.raw['EMPTY_VAL'] === ''
            && trickyCfg?.raw['SLASH_VAL'] === '//foo/bar "quoted" \\path'
            && trickyCfg?.raw['INHERITED_VAL'] === '$(inherited) -DFOO=1',
        'quotes empty string, // comments, quotes, backslashes, and spaces safely for OpenStep plutil',
        JSON.stringify({ empty: trickyCfg?.raw['EMPTY_VAL'], slash: trickyCfg?.raw['SLASH_VAL'] })
    );

    // Inserting a NEW key whose value contains $$, $&, $1, $2, $`, $' (no String.prototype.replace expansion!)
    const dollarPayload = '$$ $& $1 $2 $` $\' $(SRCROOT)';
    const withDollars = updateBuildSetting(explicit, targetDebug, 'NEW_DOLLAR_KEY', dollarPayload);
    const dollarCfg = parseBuildConfigurations(withDollars).get(targetDebug);
    report(
        plutilLint(withDollars) && dollarCfg?.raw['NEW_DOLLAR_KEY'] === dollarPayload,
        'inserts new key with $$, $&, $1, $2, $`, $\' literally without String.replace expansion',
        JSON.stringify(dollarCfg?.raw['NEW_DOLLAR_KEY'])
    );

    // Inserting a brand-new conditional key containing metacharacters quotes the key cleanly
    const withNewCond = updateBuildSetting(explicit, targetDebug, 'OTHER_CFLAGS[sdk=iphoneos*]', '-DFOO=1');
    const newCondCfg = parseBuildConfigurations(withNewCond).get(targetDebug);
    report(
        plutilLint(withNewCond) && newCondCfg?.raw['OTHER_CFLAGS[sdk=iphoneos*]'] === '-DFOO=1',
        'inserts brand-new conditional key with metacharacters cleanly',
        String(newCondCfg?.raw['OTHER_CFLAGS[sdk=iphoneos*]'])
    );
}

// ── 2. inspectProject ────────────────────────────────────────────────────────

async function checkInspectProject(tempRoot) {
    console.log('inspectProject');
    // (a) .xcproj without explicit .xcscheme files (FixtureApp)
    const xcDir = path.join(tempRoot, 'inspect-xcproj');
    setupFixtureAppWorkspace(xcDir, 'xcproj');
    const xcRes = await inspectProject(xcDir, { target: 'MyApp', configuration: 'Debug' });
    report(
        xcRes.ok
            && xcRes.format === 'xcproj'
            && xcRes.projectFile === 'FixtureApp.xcodeproj'
            && xcRes.targets.some((t) => t.name === 'MyApp')
            && xcRes.targets.some((t) => t.name === 'SyncKit' && t.synchronizedFolders.includes('SyncKit'))
            && xcRes.synchronizedFolders.includes('SyncKit')
            && xcRes.hasExplicitSchemes === false
            && xcRes.schemes.length === 0
            && xcRes.configurations.includes('Debug')
            && xcRes.buildSettings?.MyApp?.PRODUCT_NAME === 'MyApp',
        'inspectProject reads .xcproj targets, sync folders, configs, auto-scheme flag, and evaluated SettingScope',
        JSON.stringify({ format: xcRes.format, targets: xcRes.targets.map((t) => t.name), bs: xcRes.buildSettings?.MyApp })
    );

    // (b) .xcproj with explicit .xcscheme + local SwiftPM package + test target (VSXcodeCheck)
    const bgDir = path.join(tempRoot, 'inspect-bg');
    const bgBundle = path.join(bgDir, 'VSXcodeCheck.xcodeproj');
    fs.mkdirSync(bgBundle, { recursive: true });
    fs.writeFileSync(
        path.join(bgBundle, 'project.xcproj'),
        fs.readFileSync(path.join(FIXTURES, 'background-build', 'VSXcodeCheck.xcproj.txt'), 'utf8')
    );
    const bgSources = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'background-build', 'sources.json'), 'utf8')).files;
    for (const [rel, text] of Object.entries(bgSources)) {
        writeFile(path.join(bgDir, rel), text);
    }
    const bgRes = await inspectProject(bgDir);
    report(
        bgRes.ok
            && bgRes.hasExplicitSchemes === true
            && bgRes.schemes.includes('VSXcodeCheckMain')
            && bgRes.testTargets.includes('VSXcodeCheckTests')
            && bgRes.packages.some((p) => p.type === 'local' && p.path === 'VSXcodeCheckPackage'),
        'inspectProject reads explicit .xcscheme files, test targets, and local Swift packages',
        JSON.stringify({ schemes: bgRes.schemes, testTargets: bgRes.testTargets, packages: bgRes.packages })
    );

    // (c) .pbxproj with remote package + test targets (explicit-app.txt)
    const pbxDir = path.join(tempRoot, 'inspect-pbx');
    const pbxBundle = path.join(pbxDir, 'SampleApp.xcodeproj');
    fs.mkdirSync(pbxBundle, { recursive: true });
    fs.writeFileSync(
        path.join(pbxBundle, 'project.pbxproj'),
        fs.readFileSync(path.join(FIXTURES, 'pbxproj', 'explicit-app.txt'), 'utf8')
    );
    const pbxRes = await inspectProject(pbxDir, { target: 'SampleApp', configuration: 'Debug' });
    report(
        pbxRes.ok
            && pbxRes.format === 'pbxproj'
            && pbxRes.testTargets.includes('SampleAppTests')
            && pbxRes.buildSettings?.SampleApp?.PRODUCT_BUNDLE_IDENTIFIER === 'com.example.SampleApp',
        'inspectProject reads .pbxproj test targets and SettingScope build settings',
        JSON.stringify({ testTargets: pbxRes.testTargets, bundleId: pbxRes.buildSettings?.SampleApp?.PRODUCT_BUNDLE_IDENTIFIER })
    );

    // (d) Unknown target & unknown configuration & $(PRODUCT_NAME:c99extidentifier) expansion
    const missingTarget = await inspectProject(xcDir, { target: 'DoesNotExist' });
    report(!missingTarget.ok && missingTarget.code === 'TARGET_NOT_FOUND', 'inspectProject returns TARGET_NOT_FOUND for unknown target', missingTarget.code);
    const missingConfig = await inspectProject(xcDir, { target: 'MyApp', configuration: 'Staging' });
    report(!missingConfig.ok && missingConfig.code === 'CONFIGURATION_NOT_FOUND', 'inspectProject returns CONFIGURATION_NOT_FOUND for unknown configuration', missingConfig.code);

    const formulaDir = path.join(tempRoot, 'inspect-formula');
    const formulaBundle = setupFixtureAppWorkspace(formulaDir, 'xcproj');
    const formulaPath = path.join(formulaBundle, 'project.xcproj');
    const formulaText = fs.readFileSync(formulaPath, 'utf8').replace(
        '"PRODUCT_NAME": "$(TARGET_NAME)",',
        '"PRODUCT_BUNDLE_IDENTIFIER": "com.example.$(PRODUCT_NAME:c99extidentifier)",\n        "PRODUCT_NAME": "$(TARGET_NAME)",'
    );
    fs.writeFileSync(formulaPath, formulaText, 'utf8');
    const formulaRes = await inspectProject(formulaDir, { target: 'MyApp', configuration: 'Debug' });
    report(
        formulaRes.ok && formulaRes.buildSettings?.MyApp?.PRODUCT_BUNDLE_IDENTIFIER === 'com.example.MyApp',
        'inspectProject expands $(PRODUCT_NAME:c99extidentifier) via SettingScope instead of raw target.productName',
        String(formulaRes.buildSettings?.MyApp?.PRODUCT_BUNDLE_IDENTIFIER)
    );
}

// ── 3. Project resolution errors & WORKSPACE_ESCAPE across all entrypoints ───

async function checkResolutionAndEscape(tempRoot) {
    console.log('project resolution & WORKSPACE_ESCAPE');
    const emptyDir = path.join(tempRoot, 'res-empty');
    fs.mkdirSync(emptyDir, { recursive: true });
    const notFound = await inspectProject(emptyDir);
    report(!notFound.ok && notFound.code === 'PROJECT_NOT_FOUND', 'empty workspace returns PROJECT_NOT_FOUND', notFound.code);

    // Multiple .xcodeproj bundles -> AMBIGUOUS_PROJECT when projectFile omitted
    const multiDir = path.join(tempRoot, 'res-multi');
    setupFixtureAppWorkspace(multiDir, 'xcproj', 'First.xcodeproj');
    setupFixtureAppWorkspace(multiDir, 'xcproj', 'Second.xcodeproj');
    const ambigMulti = await inspectProject(multiDir);
    report(!ambigMulti.ok && ambigMulti.code === 'AMBIGUOUS_PROJECT', 'multiple .xcodeproj bundles without projectFile return AMBIGUOUS_PROJECT', ambigMulti.code);

    // Single bundle holding BOTH project.pbxproj and project.xcproj -> AMBIGUOUS_PROJECT
    const bothDir = path.join(tempRoot, 'res-both');
    const bothBundle = setupFixtureAppWorkspace(bothDir, 'xcproj', 'Both.xcodeproj');
    fs.writeFileSync(
        path.join(bothBundle, 'project.pbxproj'),
        fs.readFileSync(path.join(FIXTURES, 'file-sync', 'FixtureApp.pbxproj.txt'), 'utf8')
    );
    const ambigBoth = await validateProject(bothDir);
    report(!ambigBoth.ok && ambigBoth.code === 'AMBIGUOUS_PROJECT', 'bundle with both project.pbxproj and project.xcproj returns AMBIGUOUS_PROJECT', ambigBoth.code);

    // WORKSPACE_ESCAPE on options.projectFile across ALL 6 entrypoints (both ../ and symlink)
    const outsideDir = path.join(tempRoot, 'outside-project');
    setupFixtureAppWorkspace(outsideDir, 'xcproj', 'Outside.xcodeproj');
    const wsDir = path.join(tempRoot, 'ws-escape');
    setupFixtureAppWorkspace(wsDir, 'xcproj', 'Inside.xcodeproj');
    const linkPath = path.join(wsDir, 'Link.xcodeproj');
    fs.symlinkSync(path.join(outsideDir, 'Outside.xcodeproj'), linkPath);

    for (const badProject of ['../outside-project/Outside.xcodeproj', 'Link.xcodeproj']) {
        const results = [
            ['inspectProject', await inspectProject(wsDir, { projectFile: badProject })],
            ['whichTargets', await whichTargets(wsDir, ['MyApp/Helpers.swift'], { projectFile: badProject })],
            ['addProjectFiles', await addProjectFiles(wsDir, ['MyApp/Helpers.swift'], { projectFile: badProject })],
            ['syncProjectFiles', await syncProjectFiles(wsDir, { projectFile: badProject })],
            ['setProjectBuildSetting', await setProjectBuildSetting(wsDir, { projectFile: badProject, key: 'SWIFT_VERSION', value: '6.0' })],
            ['validateProject', await validateProject(wsDir, { projectFile: badProject })]
        ];
        const allEscaped = results.every(([, r]) => !r.ok && r.code === 'WORKSPACE_ESCAPE');
        report(
            allEscaped,
            `all 6 entrypoints reject escaping options.projectFile (${badProject}) with WORKSPACE_ESCAPE`,
            results.map(([name, r]) => `${name}:${r.code}`).join(', ')
        );
    }

    // Symlinked project.xcproj inside an in-workspace .xcodeproj pointing outside workspace
    const symDefWs = path.join(tempRoot, 'ws-symlink-def');
    const symDefBundle = path.join(symDefWs, 'Inside.xcodeproj');
    fs.mkdirSync(symDefBundle, { recursive: true });
    fs.symlinkSync(
        path.join(outsideDir, 'Outside.xcodeproj', 'project.xcproj'),
        path.join(symDefBundle, 'project.xcproj')
    );
    const symDefRes = await inspectProject(symDefWs);
    report(
        !symDefRes.ok && symDefRes.code === 'WORKSPACE_ESCAPE',
        'in-workspace .xcodeproj holding a symlinked project.xcproj outside workspace returns WORKSPACE_ESCAPE',
        symDefRes.code
    );
}

// ── 4. whichTargets ──────────────────────────────────────────────────────────

async function checkWhichTargets(tempRoot) {
    console.log('whichTargets');
    // (a) FixtureApp: explicit shared file, synchronized folder, target folder, unmatched
    const ws = path.join(tempRoot, 'which-fixture');
    setupFixtureAppWorkspace(ws, 'xcproj');
    const res = await whichTargets(ws, [
        'Shared/SharedUtil.swift',
        'SyncKit/NewView.swift',
        'MyApp/Views/BrandNew.swift',
        'Unmatched/Orphan.swift'
    ]);
    const byPath = new Map(res.entries.map((e) => [e.path, e]));
    const shared = byPath.get('Shared/SharedUtil.swift');
    const synced = byPath.get('SyncKit/NewView.swift');
    const targetFolder = byPath.get('MyApp/Views/BrandNew.swift');
    const unmatched = byPath.get('Unmatched/Orphan.swift');
    report(
        res.ok
            && shared?.source === 'explicit' && shared?.registered === true
            && shared.targets.includes('MyApp') && shared.targets.includes('MyKit'),
        'whichTargets resolves explicit shared file Shared/SharedUtil.swift -> [MyApp, MyKit]',
        JSON.stringify(shared)
    );
    report(
        synced?.source === 'synchronized' && synced?.registered === true
            && synced.targets.length === 1 && synced.targets[0] === 'SyncKit'
            && synced.synchronizedFolder === 'SyncKit',
        'whichTargets resolves synchronized folder SyncKit/NewView.swift -> [SyncKit]',
        JSON.stringify(synced)
    );
    report(
        targetFolder?.source === 'target-folder' && targetFolder?.registered === false
            && targetFolder.targets.length === 1 && targetFolder.targets[0] === 'MyApp',
        'whichTargets resolves unregistered manual target folder path -> [MyApp]',
        JSON.stringify(targetFolder)
    );
    report(
        unmatched?.source === 'unmatched' && unmatched?.targets.length === 0,
        'whichTargets marks unmatched folder path cleanly',
        JSON.stringify(unmatched)
    );

    // (b) Synchronized-folder owner exclusion + non-owner lending + explicit union (build-graph fixture)
    const bgWs = path.join(tempRoot, 'which-lending');
    const bgBundle = path.join(bgWs, 'Graph.xcodeproj');
    fs.mkdirSync(bgBundle, { recursive: true });
    fs.writeFileSync(
        path.join(bgBundle, 'project.xcproj'),
        fs.readFileSync(path.join(FIXTURES, 'build-graph', 'Graph.xcproj.txt'), 'utf8')
    );
    const bgSources = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'build-graph', 'sources.json'), 'utf8')).files;
    for (const [rel, text] of Object.entries(bgSources)) {
        writeFile(path.join(bgWs, rel), text);
    }
    const lendRes = await whichTargets(bgWs, ['App/Excluded.swift', 'Kit/Shared.swift']);
    const excluded = lendRes.entries.find((e) => e.path === 'App/Excluded.swift');
    const lent = lendRes.entries.find((e) => e.path === 'Kit/Shared.swift');
    report(
        lendRes.ok
            && excluded?.source === 'synchronized'
            && excluded.targets.length === 0
            && excluded.excludedFromTargets.includes('App'),
        'whichTargets detects owner exclusion in synchronized folder (App/Excluded.swift)',
        JSON.stringify(excluded)
    );
    report(
        lendRes.ok
            && lent?.targets.includes('Kit') && lent?.targets.includes('App'),
        'whichTargets includes non-owner lending exception target (Kit/Shared.swift -> Kit + App)',
        JSON.stringify(lent)
    );

    // (c) Explicit PBXFileReference with 0 target memberships -> whichTargets reports explicit/registered with targets: []
    const zeroWs = path.join(tempRoot, 'which-zero-targets');
    const zeroBundle = setupFixtureAppWorkspace(zeroWs, 'xcproj');
    const zeroPath = path.join(zeroBundle, 'project.xcproj');
    const zeroText = fs.readFileSync(zeroPath, 'utf8').replace(
        '{ "path": "Helpers.swift", "target-membership": [ "MyApp/compile-sources" ] },',
        '{ "path": "Helpers.swift" },'
    );
    fs.writeFileSync(zeroPath, zeroText, 'utf8');
    const zeroWhich = await whichTargets(zeroWs, ['MyApp/Helpers.swift']);
    const zeroEntry = zeroWhich.entries[0];
    const zeroAdd = await addProjectFiles(zeroWs, ['MyApp/Helpers.swift'], { target: 'MyApp' });
    report(
        zeroWhich.ok && zeroEntry?.source === 'explicit' && zeroEntry?.registered === true && zeroEntry?.targets.length === 0
            && !zeroAdd.ok && zeroAdd.code === 'ALREADY_REGISTERED_DIFFERENT_TARGET',
        'whichTargets reports 0-target explicit reference as explicit/registered, matching addProjectFiles refusal',
        `${JSON.stringify(zeroEntry)} | add=${zeroAdd.code}`
    );

    // (d) Explicit non-source build-phase file (PBXResourcesBuildPhase: Assets.xcassets -> SampleApp)
    const resWs = path.join(tempRoot, 'which-resources');
    const resBundle = path.join(resWs, 'SampleApp.xcodeproj');
    fs.mkdirSync(resBundle, { recursive: true });
    fs.writeFileSync(
        path.join(resBundle, 'project.pbxproj'),
        fs.readFileSync(path.join(FIXTURES, 'pbxproj', 'explicit-app.txt'), 'utf8')
    );
    fs.mkdirSync(path.join(resWs, 'SampleApp', 'Assets.xcassets'), { recursive: true });
    const resWhich = await whichTargets(resWs, ['SampleApp/Assets.xcassets']);
    const assetEntry = resWhich.entries[0];
    report(
        resWhich.ok && assetEntry?.source === 'explicit' && assetEntry?.registered === true
            && assetEntry?.targets.length === 1 && assetEntry.targets[0] === 'SampleApp',
        'whichTargets resolves explicit non-source build-phase membership (Assets.xcassets -> [SampleApp])',
        JSON.stringify(assetEntry)
    );

    // (e) Case-differing target folder on disk (lowercase myapp/ vs MyApp in project) + in-workspace symlink dir
    const caseWs = path.join(tempRoot, 'which-case');
    setupFixtureAppWorkspace(caseWs, 'xcproj');
    const realCaseDir = path.join(caseWs, 'MyApp');
    const tmpRename = path.join(caseWs, 'MyApp_tmp_case');
    fs.renameSync(realCaseDir, tmpRename);
    fs.renameSync(tmpRename, path.join(caseWs, 'myapp'));
    writeFile(path.join(caseWs, 'myapp', 'Views', 'CaseFile.swift'), 'struct CaseFile {}\n');
    const caseWhich = await whichTargets(caseWs, ['myapp/Views/CaseFile.swift']);
    const caseAdd = await addProjectFiles(caseWs, ['myapp/Views/CaseFile.swift']);
    report(
        caseWhich.ok && caseWhich.entries[0]?.source === 'target-folder'
            && caseWhich.entries[0]?.targets.includes('MyApp')
            && caseAdd.ok && caseAdd.changed && caseAdd.changes[0]?.targets.includes('MyApp'),
        'whichTargets and addProjectFiles canonicalize target mappings across case-differing folder names',
        `which=${JSON.stringify(caseWhich.entries[0])} add=${JSON.stringify(caseAdd.changes)}`
    );
}

// ── 5. addProjectFiles ───────────────────────────────────────────────────────

async function checkAddProjectFiles(tempRoot) {
    console.log('addProjectFiles');
    for (const format of ['pbxproj', 'xcproj']) {
        const ws = path.join(tempRoot, `add-${format}`);
        const bundle = setupFixtureAppWorkspace(ws, format);
        const defPath = path.join(bundle, format === 'xcproj' ? 'project.xcproj' : 'project.pbxproj');

        // Add new Swift file + new .xcdatamodeld inside a NEW subfolder without an existing PBXGroup
        writeFile(path.join(ws, 'MyApp', 'Views', 'NewCard.swift'), 'struct NewCard {}\n');
        makeDataModel(path.join(ws, 'MyApp', 'NewDataSub', 'SubModel.xcdatamodeld'), 'SubModel.xcdatamodel');

        const addRes = await addProjectFiles(ws, ['MyApp/Views/NewCard.swift', 'MyApp/NewDataSub/SubModel.xcdatamodeld']);
        const afterText = fs.readFileSync(defPath, 'utf8');
        const valid = format === 'xcproj' ? xcprojFormatterAccepts(bundle) : plutilLint(afterText);
        const verifyMembership = await whichTargets(ws, ['MyApp/Views/NewCard.swift', 'MyApp/NewDataSub/SubModel.xcdatamodeld']);
        report(
            addRes.ok && addRes.changed && addRes.validated && valid
                && addRes.changes.length === 2
                && addRes.changes.every((c) => c.action === 'added' && c.targets.includes('MyApp'))
                && verifyMembership.entries.every((e) => e.registered && e.targets.includes('MyApp')),
            `addProjectFiles (${format}) adds .swift and subfolder .xcdatamodeld cleanly`,
            JSON.stringify(addRes.changes)
        );

        // Idempotent already-registered
        const again = await addProjectFiles(ws, ['MyApp/Views/NewCard.swift']);
        report(
            again.ok && !again.changed && again.changes[0]?.action === 'already-registered',
            `addProjectFiles (${format}) is idempotent on already-registered file`,
            JSON.stringify(again.changes)
        );

        // Synchronized folder file: never writes duplicate ref
        const beforeSyncText = fs.readFileSync(defPath, 'utf8');
        writeFile(path.join(ws, 'SyncKit', 'AutoPicked.swift'), 'struct AutoPicked {}\n');
        const syncRes = await addProjectFiles(ws, ['SyncKit/AutoPicked.swift']);
        report(
            syncRes.ok && !syncRes.changed
                && syncRes.changes[0]?.action === 'synchronized-folder'
                && fs.readFileSync(defPath, 'utf8') === beforeSyncText,
            `addProjectFiles (${format}) skips synchronized-folder file without creating duplicate ref`,
            JSON.stringify(syncRes.changes)
        );

        // Cross-target re-registration refused (ALREADY_REGISTERED_DIFFERENT_TARGET)
        const cross = await addProjectFiles(ws, ['MyApp/Views/NewCard.swift'], { target: 'MyKit' });
        report(
            !cross.ok && cross.code === 'ALREADY_REGISTERED_DIFFERENT_TARGET'
                && fs.readFileSync(defPath, 'utf8') === beforeSyncText,
            `addProjectFiles (${format}) refuses cross-target re-registration with ALREADY_REGISTERED_DIFFERENT_TARGET`,
            cross.code
        );

        // Empty .xcdatamodeld rejected with EMPTY_DATA_MODEL
        fs.mkdirSync(path.join(ws, 'MyApp', 'Empty.xcdatamodeld'), { recursive: true });
        const emptyModel = await addProjectFiles(ws, ['MyApp/Empty.xcdatamodeld']);
        report(!emptyModel.ok && emptyModel.code === 'EMPTY_DATA_MODEL', `addProjectFiles (${format}) rejects empty .xcdatamodeld`, emptyModel.code);

        // Unsupported file extension (.xcassets / .json)
        fs.mkdirSync(path.join(ws, 'MyApp', 'Assets.xcassets'), { recursive: true });
        const badExt = await addProjectFiles(ws, ['MyApp/Assets.xcassets']);
        report(!badExt.ok && badExt.code === 'UNSUPPORTED_FILE_TYPE', `addProjectFiles (${format}) rejects .xcassets`, badExt.code);

        // Missing file
        const missing = await addProjectFiles(ws, ['MyApp/DoesNotExist.swift']);
        report(!missing.ok && missing.code === 'FILE_NOT_FOUND', `addProjectFiles (${format}) rejects missing file`, missing.code);

        // Unmatched folder without target
        writeFile(path.join(ws, 'OrphanDir', 'Lonely.swift'), 'struct Lonely {}\n');
        const noTarget = await addProjectFiles(ws, ['OrphanDir/Lonely.swift']);
        report(!noTarget.ok && noTarget.code === 'NO_TARGET_MAPPING', `addProjectFiles (${format}) requires target for unmatched folder`, noTarget.code);

        // Symlink escaping workspace
        const outsideSwift = path.join(tempRoot, `outside-${format}.swift`);
        writeFile(outsideSwift, 'struct Outside {}\n');
        fs.symlinkSync(outsideSwift, path.join(ws, 'MyApp', 'Escaped.swift'));
        const escaped = await addProjectFiles(ws, ['MyApp/Escaped.swift']);
        report(!escaped.ok && escaped.code === 'WORKSPACE_ESCAPE', `addProjectFiles (${format}) rejects symlink workspace escape`, escaped.code);
    }
}

// ── 6. setProjectBuildSetting + sensitive keys + WRITE_DECLINED + preValidate ──

async function checkSetBuildSetting(tempRoot) {
    console.log('setProjectBuildSetting');
    // Sensitive key predicate normalization
    report(
        SENSITIVE_BUILD_SETTING_KEYS.has('DEVELOPMENT_TEAM')
            && SENSITIVE_BUILD_SETTING_KEYS.has('CODE_SIGNING_ALLOWED')
            && SENSITIVE_BUILD_SETTING_KEYS.has('ENABLE_APP_SANDBOX')
            && isSensitiveBuildSetting('development_team[sdk=iphoneos*]') === true
            && isSensitiveBuildSetting('SWIFT_VERSION') === false,
        'isSensitiveBuildSetting normalizes case and strips [condition] suffixes'
    );

    for (const format of ['pbxproj', 'xcproj']) {
        const ws = path.join(tempRoot, `settings-${format}`);
        const bundle = setupFixtureAppWorkspace(ws, format);
        const defPath = path.join(bundle, format === 'xcproj' ? 'project.xcproj' : 'project.pbxproj');
        const originalBytes = fs.readFileSync(defPath, 'utf8');

        // Refuses sensitive key without allowSensitive
        const sens = await setProjectBuildSetting(ws, { target: 'MyApp', key: 'DEVELOPMENT_TEAM', value: 'ABC1234567' });
        report(
            !sens.ok && sens.code === 'SENSITIVE_SETTING_REQUIRES_CONFIRMATION' && fs.readFileSync(defPath, 'utf8') === originalBytes,
            `setProjectBuildSetting (${format}) refuses DEVELOPMENT_TEAM without allowSensitive`,
            sens.code
        );

        // Refuses conditional key
        const cond = await setProjectBuildSetting(ws, { target: 'MyApp', key: 'OTHER_SWIFT_FLAGS[sdk=iphoneos*]', value: '-DTEST' });
        report(!cond.ok && cond.code === 'INVALID_SETTING_KEY', `setProjectBuildSetting (${format}) refuses conditional key`, cond.code);

        // Single-config update with spaces and $(inherited)
        const debugSet = await setProjectBuildSetting(ws, {
            target: 'MyApp',
            configuration: 'Debug',
            key: 'OTHER_SWIFT_FLAGS',
            value: '$(inherited) -DAGENT_CHECK'
        });
        const afterDebug = fs.readFileSync(defPath, 'utf8');
        const validDebug = format === 'xcproj' ? xcprojFormatterAccepts(bundle) : plutilLint(afterDebug);
        report(
            debugSet.ok && debugSet.changed && debugSet.validated && validDebug
                && debugSet.changes.length === 1 && debugSet.changes[0].configuration === 'Debug'
                && debugSet.changes[0].after === '$(inherited) -DAGENT_CHECK',
            `setProjectBuildSetting (${format}) updates single configuration with spaces/$(inherited)`,
            JSON.stringify(debugSet.changes)
        );

        // All-configs update + allowSensitive: true
        const allSet = await setProjectBuildSetting(ws, {
            target: 'MyApp',
            key: 'DEVELOPMENT_TEAM',
            value: 'TEAM123456',
            allowSensitive: true
        });
        const afterAll = fs.readFileSync(defPath, 'utf8');
        const validAll = format === 'xcproj' ? xcprojFormatterAccepts(bundle) : plutilLint(afterAll);
        report(
            allSet.ok && allSet.changed && validAll && allSet.changes.length === 2,
            `setProjectBuildSetting (${format}) updates all configurations when allowSensitive: true`,
            JSON.stringify(allSet.changes.map((c) => `${c.configuration}:${c.after}`))
        );

        // Missing target & missing configuration
        const badTarget = await setProjectBuildSetting(ws, { target: 'Ghost', key: 'SWIFT_VERSION', value: '6.0' });
        const badConfig = await setProjectBuildSetting(ws, { target: 'MyApp', configuration: 'Staging', key: 'SWIFT_VERSION', value: '6.0' });
        report(!badTarget.ok && badTarget.code === 'TARGET_NOT_FOUND', `setProjectBuildSetting (${format}) returns TARGET_NOT_FOUND`, badTarget.code);
        report(!badConfig.ok && badConfig.code === 'CONFIGURATION_NOT_FOUND', `setProjectBuildSetting (${format}) returns CONFIGURATION_NOT_FOUND`, badConfig.code);

        // Deterministic pre-validation failure leaves disk byte-for-byte untouched, followed by valid edit succeeding
        const preFailBytes = fs.readFileSync(defPath, 'utf8');
        const failedPre = await setProjectBuildSetting(ws, {
            target: 'MyApp',
            configuration: 'Debug',
            key: 'SWIFT_VERSION',
            value: '6.2',
            preValidate: async () => ({ ok: false, errors: ['synthetic pre-validation failure'] })
        });
        const afterPreFailBytes = fs.readFileSync(defPath, 'utf8');
        const recovered = await setProjectBuildSetting(ws, {
            target: 'MyApp',
            configuration: 'Debug',
            key: 'SWIFT_VERSION',
            value: '6.2'
        });
        report(
            !failedPre.ok && failedPre.code === 'VALIDATION_FAILED'
                && afterPreFailBytes === preFailBytes
                && recovered.ok && recovered.changed,
            `setProjectBuildSetting (${format}) leaves disk untouched on VALIDATION_FAILED then recovers on valid edit`,
            `${failedPre.code} -> ok=${recovered.ok}`
        );
    }

    // WRITE_DECLINED on .xcproj duplicate-key decline
    const declWs = path.join(tempRoot, 'settings-decline');
    const declBundle = setupFixtureAppWorkspace(declWs, 'xcproj');
    const declPath = path.join(declBundle, 'project.xcproj');
    // Inject a duplicate project-level build-settings key so xcproj.ts declines the edit safely
    const origXc = fs.readFileSync(declPath, 'utf8');
    const dupXc = origXc.replace('"SWIFT_VERSION": "5.0",', '"SWIFT_VERSION": "5.0",\n    "SWIFT_VERSION": "5.0",');
    fs.writeFileSync(declPath, dupXc, 'utf8');
    const declinedRes = await setProjectBuildSetting(declWs, { configuration: 'Debug', key: 'SWIFT_VERSION', value: '6.2' });
    report(
        !declinedRes.ok && declinedRes.code === 'WRITE_DECLINED' && fs.readFileSync(declPath, 'utf8') === dupXc,
        'setProjectBuildSetting returns WRITE_DECLINED and leaves file untouched when .xcproj writer declines',
        `${declinedRes.code}: ${declinedRes.error}`
    );

    // Prototype property name (`toString`) reports before: null rather than Object.prototype.toString
    const protoWs = path.join(tempRoot, 'settings-proto');
    setupFixtureAppWorkspace(protoWs, 'pbxproj');
    const protoRes = await setProjectBuildSetting(protoWs, { target: 'MyApp', configuration: 'Debug', key: 'toString', value: 'custom' });
    report(
        protoRes.ok && protoRes.changed && protoRes.changes[0]?.before === null && protoRes.changes[0]?.after === 'custom',
        'setProjectBuildSetting uses own-property lookup (key "toString" records before: null)',
        JSON.stringify(protoRes.changes[0])
    );
}

// ── 7. syncProjectFiles (multi-.xcodeproj + pruneMissing false vs true) ──────

async function checkSyncProjectFiles(tempRoot) {
    console.log('syncProjectFiles');
    const ws = path.join(tempRoot, 'sync-multi');
    const firstBundle = setupFixtureAppWorkspace(ws, 'xcproj', 'First.xcodeproj');
    const secondBundle = setupFixtureAppWorkspace(ws, 'xcproj', 'Second.xcodeproj');
    const firstBefore = fs.readFileSync(path.join(firstBundle, 'project.xcproj'), 'utf8');

    // Create an unregistered Swift file, remove a registered Swift file and registered DataModel on disk
    writeFile(path.join(ws, 'MyApp', 'Views', 'SyncedNew.swift'), 'struct SyncedNew {}\n');
    fs.rmSync(path.join(ws, 'MyApp', 'Views', 'Bar.swift'));
    fs.rmSync(path.join(ws, 'MyApp', 'Models', 'Store.xcdatamodeld'), { recursive: true, force: true });

    // pruneMissing: false on Second.xcodeproj -> adds SyncedNew.swift, reports staleFound, preserves missing Swift & DataModel
    const nonPrune = await syncProjectFiles(ws, { projectFile: 'Second.xcodeproj', pruneMissing: false });
    const secondAfterNonPrune = fs.readFileSync(path.join(secondBundle, 'project.xcproj'), 'utf8');
    report(
        nonPrune.ok && nonPrune.projectFile === 'Second.xcodeproj'
            && nonPrune.swift.added === 1
            && nonPrune.swift.staleFound >= 1
            && nonPrune.swift.removed === 0
            && nonPrune.dataModels.removed === 0
            && secondAfterNonPrune.includes('SyncedNew.swift')
            && secondAfterNonPrune.includes('Bar.swift')
            && secondAfterNonPrune.includes('Store.xcdatamodeld')
            && fs.readFileSync(path.join(firstBundle, 'project.xcproj'), 'utf8') === firstBefore,
        'syncProjectFiles (pruneMissing: false) adds new files, reports staleFound, preserves missing Swift/DataModel, leaves First.xcodeproj untouched',
        JSON.stringify({ swift: nonPrune.swift, dataModels: nonPrune.dataModels })
    );

    // pruneMissing: true on Second.xcodeproj -> awaits .settled and removes missing Swift + DataModel from Second.xcodeproj ONLY
    const pruned = await syncProjectFiles(ws, { projectFile: 'Second.xcodeproj', pruneMissing: true });
    const secondAfterPrune = fs.readFileSync(path.join(secondBundle, 'project.xcproj'), 'utf8');
    report(
        pruned.ok && pruned.projectFile === 'Second.xcodeproj'
            && pruned.swift.removed === 1
            && pruned.dataModels.removed === 1
            && !secondAfterPrune.includes('Bar.swift')
            && !secondAfterPrune.includes('Store.xcdatamodeld')
            && xcprojFormatterAccepts(secondBundle)
            && fs.readFileSync(path.join(firstBundle, 'project.xcproj'), 'utf8') === firstBefore,
        'syncProjectFiles (pruneMissing: true) awaits .settled and prunes missing Swift & DataModel from Second.xcodeproj only',
        JSON.stringify({ swift: pruned.swift, dataModels: pruned.dataModels })
    );

    // Corrupted project file returns PROJECT_UNREADABLE instead of ok: true
    const corruptWs = path.join(tempRoot, 'sync-corrupt');
    const corruptBundle = setupFixtureAppWorkspace(corruptWs, 'xcproj');
    fs.writeFileSync(path.join(corruptBundle, 'project.xcproj'), '{ "targets": [ ', 'utf8');
    const corruptSync = await syncProjectFiles(corruptWs);
    report(
        !corruptSync.ok && corruptSync.code === 'PROJECT_UNREADABLE',
        'syncProjectFiles returns PROJECT_UNREADABLE on corrupted project file',
        corruptSync.code
    );

    // Declined .xcproj write during sync returns WRITE_DECLINED (and preserves changed: true if an earlier phase wrote)
    const declSyncWs = path.join(tempRoot, 'sync-decline');
    const declSyncBundle = setupFixtureAppWorkspace(declSyncWs, 'xcproj');
    const declSyncPath = path.join(declSyncBundle, 'project.xcproj');
    const declSyncText = fs.readFileSync(declSyncPath, 'utf8').replace(
        '"path": "Models",',
        '"path": "Models",\n          "path": "Models",'
    );
    fs.writeFileSync(declSyncPath, declSyncText, 'utf8');
    writeFile(path.join(declSyncWs, 'MyApp', 'Views', 'PhaseOne.swift'), 'struct PhaseOne {}\n');
    makeDataModel(path.join(declSyncWs, 'MyApp', 'Models', 'DeclinedModel.xcdatamodeld'), 'DeclinedModel.xcdatamodel');
    const declSyncRes = await syncProjectFiles(declSyncWs, { pruneMissing: false });
    report(
        !declSyncRes.ok && declSyncRes.code === 'WRITE_DECLINED'
            && declSyncRes.swift.added === 1 && declSyncRes.changed === true,
        'syncProjectFiles surfaces WRITE_DECLINED ("left undone") and preserves changed: true when an earlier phase wrote',
        `${declSyncRes.code} changed=${declSyncRes.changed} error=${declSyncRes.error}`
    );
}

// ── 8. Concurrency (enqueueWrite serialization, zero lost updates) ───────────

async function checkConcurrency(tempRoot) {
    console.log('concurrent operations (enqueueWrite serialization)');
    const ws = path.join(tempRoot, 'concurrent');
    const bundle = setupFixtureAppWorkspace(ws, 'xcproj');
    writeFile(path.join(ws, 'MyApp', 'Views', 'ConcurrentA.swift'), 'struct ConcurrentA {}\n');
    writeFile(path.join(ws, 'MyKit', 'ConcurrentB.swift'), 'struct ConcurrentB {}\n');

    const [r1, r2, r3] = await Promise.all([
        setProjectBuildSetting(ws, { target: 'MyApp', configuration: 'Debug', key: 'SWIFT_VERSION', value: '6.2' }),
        addProjectFiles(ws, ['MyApp/Views/ConcurrentA.swift']),
        addProjectFiles(ws, ['MyKit/ConcurrentB.swift'])
    ]);
    const finalText = fs.readFileSync(path.join(bundle, 'project.xcproj'), 'utf8');
    report(
        r1.ok && r2.ok && r3.ok
            && finalText.includes('ConcurrentA.swift')
            && finalText.includes('ConcurrentB.swift')
            && finalText.includes('"6.2"')
            && xcprojFormatterAccepts(bundle),
        'concurrent setProjectBuildSetting + addProjectFiles serialize through enqueueWrite with zero lost updates',
        `ok=[${r1.ok},${r2.ok},${r3.ok}]`
    );
}

// ── 9. validateProject (fast offline + checkXcodebuild package separation) ───

async function checkValidateProject(tempRoot) {
    console.log('validateProject');
    // Valid .pbxproj & .xcproj (offline fast path)
    const pbxWs = path.join(tempRoot, 'val-pbx');
    setupFixtureAppWorkspace(pbxWs, 'pbxproj');
    const vPbx = await validateProject(pbxWs);
    report(vPbx.ok && vPbx.parsed && vPbx.lintOk && vPbx.format === 'pbxproj', 'validateProject passes valid .pbxproj', vPbx.targets.join(','));

    const xcWs = path.join(tempRoot, 'val-xc');
    setupFixtureAppWorkspace(xcWs, 'xcproj');
    const vXc = await validateProject(xcWs);
    report(vXc.ok && vXc.parsed && vXc.lintOk && vXc.format === 'xcproj', 'validateProject passes valid .xcproj', vXc.targets.join(','));

    // Corrupted .pbxproj & .xcproj
    fs.writeFileSync(path.join(pbxWs, 'FixtureApp.xcodeproj', 'project.pbxproj'), '// !$*UTF8*$!\n{ broken = ', 'utf8');
    const badPbx = await validateProject(pbxWs);
    report(!badPbx.ok && badPbx.code === 'VALIDATION_FAILED', 'validateProject rejects corrupted .pbxproj', badPbx.code);

    fs.writeFileSync(path.join(xcWs, 'FixtureApp.xcodeproj', 'project.xcproj'), '{ "targets": [ ', 'utf8');
    const badXc = await validateProject(xcWs);
    report(!badXc.ok && badXc.code === 'VALIDATION_FAILED', 'validateProject rejects corrupted .xcproj', badXc.code);

    // checkXcodebuild: true on clean self-contained One.xcproj.txt
    const cleanXbWs = path.join(tempRoot, 'val-xb-clean');
    const cleanXbBundle = path.join(cleanXbWs, 'One.xcodeproj');
    fs.mkdirSync(cleanXbBundle, { recursive: true });
    fs.writeFileSync(
        path.join(cleanXbBundle, 'project.xcproj'),
        fs.readFileSync(path.join(FIXTURES, 'build-server', 'One.xcproj.txt'), 'utf8')
    );
    writeFile(path.join(cleanXbWs, 'One', 'Probe.swift'), 'struct Probe {}\n');
    const vCleanXb = await validateProject(cleanXbWs, { checkXcodebuild: true });
    report(
        vCleanXb.ok && vCleanXb.xcodebuildListOk === true && vCleanXb.packageResolutionBlocked === false,
        'validateProject (checkXcodebuild: true) passes self-contained project',
        `schemes=[${vCleanXb.schemes.join(',')}] targets=[${vCleanXb.targets.join(',')}]`
    );

    // checkXcodebuild: true on project with unresolvable remote package -> ok: true + packageResolutionBlocked: true warning
    const pkgFailWs = path.join(tempRoot, 'val-xb-pkg');
    const pkgFailBundle = path.join(pkgFailWs, 'One.xcodeproj');
    fs.mkdirSync(pkgFailBundle, { recursive: true });
    const withUnresolvablePkg = fs.readFileSync(path.join(FIXTURES, 'build-server', 'One.xcproj.txt'), 'utf8').replace(
        '"files": [',
        '"packages": [\n    {\n      "kind": "remote",\n      "repository": "https://127.0.0.1:1/nonexistent.git",\n      "version": {\n        "up-to-next-major-version": "1.0.0",\n      },\n    },\n  ],\n  "files": ['
    );
    fs.writeFileSync(path.join(pkgFailBundle, 'project.xcproj'), withUnresolvablePkg, 'utf8');
    writeFile(path.join(pkgFailWs, 'One', 'Probe.swift'), 'struct Probe {}\n');
    const vPkgFail = await validateProject(pkgFailWs, { checkXcodebuild: true });
    report(
        vPkgFail.ok && vPkgFail.parsed && vPkgFail.lintOk
            && vPkgFail.xcodebuildListOk === false
            && vPkgFail.packageResolutionBlocked === true
            && vPkgFail.warnings.length > 0,
        'validateProject (checkXcodebuild: true) separates unresolved package warning from unreadable project',
        vPkgFail.warnings[0] || vPkgFail.error
    );

    // Pre-aborted and mid-flight AbortSignal cancellation on validateProject({ checkXcodebuild: true })
    const preAbort = new AbortController();
    preAbort.abort();
    const preAbortRes = await validateProject(cleanXbWs, { checkXcodebuild: true, signal: preAbort.signal });
    const midAbort = new AbortController();
    const midPromise = validateProject(pkgFailWs, { checkXcodebuild: true, signal: midAbort.signal });
    setTimeout(() => midAbort.abort(), 30);
    const midAbortRes = await midPromise;
    report(
        !preAbortRes.ok && preAbortRes.code === 'CANCELLED'
            && !midAbortRes.ok && midAbortRes.code === 'CANCELLED',
        'validateProject honors pre-aborted and mid-flight AbortSignal with CANCELLED',
        `pre=${preAbortRes.code} mid=${midAbortRes.code}`
    );
}

async function main() {
    const tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vsxcode-agent-ops-')));
    try {
        checkPbxprojUpdateBuildSetting();
        await checkInspectProject(tempRoot);
        await checkResolutionAndEscape(tempRoot);
        await checkWhichTargets(tempRoot);
        await checkAddProjectFiles(tempRoot);
        await checkSetBuildSetting(tempRoot);
        await checkSyncProjectFiles(tempRoot);
        await checkConcurrency(tempRoot);
        await checkValidateProject(tempRoot);
    } finally {
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }
    if (failures > 0) {
        console.error(`\n${failures} check(s) failed.`);
        process.exit(1);
    }
    console.log('\nAll agent project-ops checks passed.');
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
