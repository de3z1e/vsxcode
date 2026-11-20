#!/usr/bin/env node
/**
 * Package check: does the `.vsix` carry the libraries the extension needs at run time, and nothing else from
 * node_modules?
 *
 * The package is built from the `files` whitelist in package.json, which leaves node_modules out unless a folder
 * is listed. The runtime dependencies ship as folders: each production dependency folder npm reports (which ones
 * nest inside another depends on what the dev tree hoists) must sit under an entry of `files` and be in the list
 * `vsce ls` prints, every entry must name a folder npm reports, nothing else under node_modules may be listed, and
 * the two libraries the extension requires must resolve from `out/` to listed files.
 *
 * `npm ls` hides a path that holds a UUID and vsce then finds no dependencies, so this runs in the repository
 * folder, not on a copy in a temp folder.
 *
 * Usage: npm run test:package
 */
// What this check covers, in full (moved from CLAUDE.md):
// `npm run test:package` — Check that the `.vsix` carries the runtime dependencies and nothing else from
// `node_modules`: every production dependency folder npm reports (`npm ls --omit=dev --all --parseable`) must be under
// an entry of `files` in `package.json` and in the list `vsce ls` prints, every `node_modules` entry of `files` must be
// such a folder, nothing else under `node_modules` may be listed, and `vscode-jsonrpc/node` and
// `vscode-languageclient/node` must resolve from `out/` to listed files. Run it after adding, removing or updating a
// dependency: which folders nest inside another depends on what the dev tree hoists. Needs no Xcode.
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const REPO = path.resolve(__dirname, '..');
/** What the compiled extension requires from node_modules. */
const REQUIRED = ['vscode-jsonrpc/node', 'vscode-languageclient/node'];

let failures = 0;
function report(ok, label, detail) {
    console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}${detail !== undefined && detail !== '' ? `  (${detail})` : ''}`);
    if (!ok) { failures += 1; }
}

function run(command, args) {
    return execFileSync(command, args, { cwd: REPO, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
}

const under = (folder, file) => file === folder || file.startsWith(`${folder}/`);

const manifest = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8'));
const entries = (manifest.files || []).filter((entry) => under('node_modules', entry));

// The first line is the package itself; the rest are its production dependency folders, at any depth.
const root = fs.realpathSync(REPO);
const folders = run('npm', ['ls', '--omit=dev', '--all', '--parseable']).split('\n').filter(Boolean)
    .map((folder) => path.relative(root, fs.realpathSync(folder)))
    .filter((folder) => folder !== '');
const listed = run('npx', ['vsce', 'ls']).split('\n').map((line) => line.trim()).filter(Boolean);
const listedSet = new Set(listed);

console.log('runtime dependencies in the package');
report(Object.keys(manifest.dependencies || {}).length > 0 && folders.length > 0, 'npm reports the production dependency folders',
    `${folders.length} folder(s) for ${Object.keys(manifest.dependencies || {}).join(', ') || 'no dependencies'}`);

const uncovered = folders.filter((folder) => !entries.some((entry) => under(entry, folder)));
report(uncovered.length === 0, 'every folder is under an entry of `files`', uncovered.join(', '));

const unlisted = folders.filter((folder) => !listedSet.has(`${folder}/package.json`));
report(unlisted.length === 0, 'vsce lists every folder', unlisted.join(', '));

const stale = entries.filter((entry) => !folders.includes(entry));
report(stale.length === 0, 'every node_modules entry of `files` is a production dependency folder', stale.join(', '));

const strangers = listed.filter((file) => under('node_modules', file) && !folders.some((folder) => under(folder, file)));
report(strangers.length === 0, 'nothing else under node_modules is listed',
    strangers.length > 0 ? `${strangers.length} file(s), first ${strangers[0]}` : `${listed.filter((file) => under('node_modules', file)).length} files under node_modules of ${listed.length}`);

for (const request of REQUIRED) {
    let resolved;
    try {
        resolved = path.relative(root, fs.realpathSync(require.resolve(request, { paths: [path.join(REPO, 'out')] })));
    } catch (error) {
        report(false, `${request} resolves from out/`, String(error.message || error).split('\n')[0]);
        continue;
    }
    report(listedSet.has(resolved), `${request} resolves from out/ to a file in the package`, resolved);
}

if (failures > 0) {
    console.log(`\n${failures} package failure(s).`);
    process.exit(1);
}
console.log('\nPackage OK.');
