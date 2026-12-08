#!/usr/bin/env node
/**
 * Package check: does the `.vsix` carry the libraries the extension needs at run time, and nothing else from
 * node_modules?
 *
 * `files` in package.json names `node_modules` whole. vsce then packs exactly the production dependency folders it
 * collects through npm (`npm list --production`), wherever npm placed them: nested in another package or hoisted to the
 * top, which depends on what the dev tree needs (a fresh install that resolves a newer vsce hoists minimatch, which the
 * language client requires). vsce also refuses a package in which that entry matches nothing. This check builds a
 * package in a temp folder, or takes the one `--vsix <file>` names (`npm run release` passes the file it is about to
 * publish), lists the archive, and checks that `node_modules` is the only node_modules entry of `files`, that every
 * production dependency folder npm reports has its package.json in the archive, that nothing else lies under
 * node_modules in it, and that `vscode-jsonrpc/node` and `vscode-languageclient/node` load from the extracted package,
 * beside a stand-in `vscode` module, with every file they load taken from the package.
 *
 * `npm ls` hides a path that holds a UUID and vsce then finds no dependencies, so the package is built in the
 * repository folder; only the archive and its extraction go to a temp folder, which is removed at the end.
 *
 * Usage: npm run test:package [-- --vsix <file>]
 */
// What this check covers, in full (moved from CLAUDE.md):
// `npm run test:package` — Check that the `.vsix` carries the runtime dependencies and nothing else from
// `node_modules`: `files` names `node_modules` whole, every production dependency folder npm reports
// (`npm ls --omit=dev --all --parseable`) is in the archive, nothing else under `node_modules` is, and
// `vscode-jsonrpc/node` and `vscode-languageclient/node` load from the extracted package. It builds the package itself
// (`npx vsce package`, which compiles first), or checks the one `--vsix <file>` names; `npm run release` runs it on the
// file it publishes. Run it after adding, removing or updating a dependency. Needs no Xcode.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const REPO = path.resolve(__dirname, '..');
/** What the compiled extension requires from node_modules. */
const REQUIRED = ['vscode-jsonrpc/node', 'vscode-languageclient/node'];
/** A stand-in for the `vscode` module, which only the editor provides: any property is a class that accepts anything. */
const VSCODE_STAND_IN = 'const make = () => new Proxy(class {}, { get: (t, k) => (k in t ? t[k] : make()) });\n'
    + 'module.exports = new Proxy({}, { get: (_, k) => make() });\n';

let failures = 0;
function report(ok, label, detail) {
    console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}${detail !== undefined && detail !== '' ? `  (${detail})` : ''}`);
    if (!ok) { failures += 1; }
}

function run(command, args) {
    return execFileSync(command, args, { cwd: REPO, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
}

const under = (folder, file) => file === folder || file.startsWith(`${folder}/`);

function argument(name) {
    const at = process.argv.indexOf(name);
    return at >= 0 ? process.argv[at + 1] : undefined;
}

/** The package to check: the one `--vsix` names, or one built now into `temp`. */
function packageFile(temp) {
    const given = argument('--vsix');
    if (given !== undefined) { return path.resolve(given); }
    const vsix = path.join(temp, 'vsxcode.vsix');
    const packed = spawnSync('npx', ['vsce', 'package', '--out', vsix], { cwd: REPO, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    if (packed.status !== 0) {
        throw new Error(`npx vsce package failed (${packed.error ? packed.error.message : `exit ${packed.status}`}):\n${packed.stdout || ''}${packed.stderr || ''}`);
    }
    return vsix;
}

/** Loads the required libraries from the extracted package in a child process, beside a stand-in `vscode` module. */
function loadFromPackage(vsix, temp) {
    const extracted = path.join(temp, 'extracted');
    fs.mkdirSync(extracted);
    execFileSync('/usr/bin/unzip', ['-q', vsix, 'extension/*', '-d', extracted], { stdio: ['ignore', 'pipe', 'pipe'] });
    const extension = path.join(extracted, 'extension');

    // Run the packaged CLI BEFORE planting the fake `vscode` module so plain-Node purity is proven.
    const cliPath = path.join(extension, 'out', 'cli', 'vsxcodeCli.js');
    const cliRun = spawnSync(process.execPath, [cliPath, '--version'], {
        cwd: extracted,
        encoding: 'utf8',
        env: { PATH: process.env.PATH, HOME: extracted }
    });
    const cliVersion = {
        status: cliRun.status,
        stdout: (cliRun.stdout || '').trim(),
        stderr: (cliRun.stderr || '').trim()
    };

    fs.mkdirSync(path.join(extension, 'node_modules', 'vscode'), { recursive: true });
    fs.writeFileSync(path.join(extension, 'node_modules', 'vscode', 'index.js'), VSCODE_STAND_IN);
    const script = `
        const [out, root, ids] = process.argv.slice(1);
        const loaded = {};
        for (const id of JSON.parse(ids)) {
            try { require(require.resolve(id, { paths: [out] })); loaded[id] = 'loaded'; }
            catch (error) { loaded[id] = String((error && error.message) || error).split('\\n')[0]; }
        }
        const outside = Object.keys(require.cache).filter((file) => !file.startsWith(root + '/'));
        process.stdout.write(JSON.stringify({ loaded, outside }));`;
    const child = spawnSync(process.execPath, ['-e', script, path.join(extension, 'out'), extracted, JSON.stringify(REQUIRED)],
        { cwd: extracted, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: extracted } });
    try {
        return { ...JSON.parse(child.stdout), cliVersion };
    } catch {
        throw new Error(`the load test did not run (exit ${child.status}): ${(child.stderr || '').trim().split('\n').pop()}`);
    }
}

function check(temp) {
    const manifest = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8'));
    const entries = (manifest.files || []).filter((entry) => under('node_modules', entry));

    // The first line is the package itself; the rest are its production dependency folders, at any depth.
    const root = fs.realpathSync(REPO);
    const folders = run('npm', ['ls', '--omit=dev', '--all', '--parseable']).split('\n').filter(Boolean)
        .map((folder) => path.relative(root, fs.realpathSync(folder)))
        .filter((folder) => folder !== '');

    const vsix = packageFile(temp);
    const archived = run('/usr/bin/unzip', ['-Z1', vsix]).split('\n').map((line) => line.trim())
        .filter((line) => line.startsWith('extension/')).map((line) => line.slice('extension/'.length)).filter(Boolean);
    const archivedSet = new Set(archived);

    console.log(`runtime dependencies in the package (${path.basename(vsix)})`);
    report(entries.length === 1 && entries[0] === 'node_modules', '`files` names node_modules whole, and no folder in it', entries.join(', '));
    report(Object.keys(manifest.dependencies || {}).length > 0 && folders.length > 0, 'npm reports the production dependency folders',
        `${folders.length} folder(s) for ${Object.keys(manifest.dependencies || {}).join(', ') || 'no dependencies'}`);

    const missing = folders.filter((folder) => !archivedSet.has(`${folder}/package.json`));
    report(missing.length === 0, 'the package holds every production dependency folder', missing.join(', '));

    const strangers = archived.filter((file) => under('node_modules', file) && !folders.some((folder) => under(folder, file)));
    report(strangers.length === 0, 'nothing else under node_modules is in the package',
        strangers.length > 0 ? `${strangers.length} file(s), first ${strangers[0]}` : `${archived.filter((file) => under('node_modules', file)).length} files under node_modules of ${archived.length}`);

    const { loaded, outside, cliVersion } = loadFromPackage(vsix, temp);
    report(archivedSet.has('out/cli/vsxcodeCli.js'), 'the package includes out/cli/vsxcodeCli.js');
    report(
        cliVersion.status === 0 && cliVersion.stdout === manifest.version,
        'out/cli/vsxcodeCli.js --version runs cleanly from the extracted package without vscode',
        cliVersion.status === 0 ? `v${cliVersion.stdout}` : `exit=${cliVersion.status} ${cliVersion.stderr}`
    );
    for (const request of REQUIRED) {
        report(loaded[request] === 'loaded', `${request} loads from the extracted package`, loaded[request] === 'loaded' ? '' : loaded[request]);
    }
    report(outside.length === 0, 'every file they load comes from the package', outside.length > 0 ? `${outside.length} file(s), first ${outside[0]}` : '');
}

const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vsxcode-package-check-')));
try {
    check(temp);
} catch (error) {
    report(false, 'the check ran', String((error && error.message) || error));
} finally {
    fs.rmSync(temp, { recursive: true, force: true });
}

if (failures > 0) {
    console.log(`\n${failures} package failure(s).`);
    process.exit(1);
}
console.log('\nPackage OK.');
