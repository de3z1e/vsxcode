#!/usr/bin/env node
/**
 * Release: publish the current version to the VS Code Marketplace and tag the commit it was built from.
 *
 * Publishing only from a clean main that matches origin/main means the published build is exactly
 * the tagged commit. Once those checks pass, the extension is packaged once into a temp folder
 * (`npx vsce package`, which compiles first through the vscode:prepublish script; out/ is not
 * tracked), the package check runs on that file (scripts/package-check.js --vsix), and that same file
 * is published (`npx vsce publish --packagePath`), so what was checked is what ships. A check that
 * can't run (offline, say) counts as failed. A dry run packages and checks too, then prints the
 * commands it would run.
 *
 * Usage: npm run release [-- --dry-run]
 */
'use strict';

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const dryRun = process.argv.includes('--dry-run');

function git(args) {
    const result = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' });
    return {
        ok: result.status === 0,
        out: (result.stdout || '').trim(),
        err: (result.stderr || '').trim() || (result.error ? result.error.message : `git exited with ${result.status}`),
    };
}

const { version } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const tag = `v${version}`;
const problems = [];

const branch = git(['symbolic-ref', '--quiet', '--short', 'HEAD']);
if (!branch.ok) {
    problems.push('HEAD is detached; check out main.');
} else if (branch.out !== 'main') {
    problems.push(`The current branch is ${branch.out}, not main.`);
}

const status = git(['status', '--porcelain', '--untracked-files=no']);
if (!status.ok) {
    problems.push(`Couldn't read the working tree status: ${status.err}`);
} else if (status.out !== '') {
    problems.push('Tracked files have uncommitted changes; commit or stash them.');
}

const head = git(['rev-parse', 'HEAD']);
const fetched = git(['fetch', '--quiet', 'origin', 'main']);
if (!fetched.ok) {
    problems.push(`Couldn't fetch origin main: ${fetched.err}`);
} else {
    const upstream = git(['rev-parse', 'origin/main']);
    if (!head.ok || !upstream.ok) {
        problems.push(`Couldn't compare HEAD with origin/main: ${head.ok ? upstream.err : head.err}`);
    } else if (head.out !== upstream.out) {
        problems.push(`HEAD (${head.out.slice(0, 7)}) doesn't match origin/main (${upstream.out.slice(0, 7)}); push or pull first.`);
    }
}

const localTag = git(['tag', '--list', tag]);
if (!localTag.ok) {
    problems.push(`Couldn't list local tags: ${localTag.err}`);
} else if (localTag.out !== '') {
    problems.push(`${tag} already exists locally.`);
}
const remoteTag = git(['ls-remote', '--tags', 'origin', `refs/tags/${tag}`]);
if (!remoteTag.ok) {
    problems.push(`Couldn't list origin's tags: ${remoteTag.err}`);
} else if (remoteTag.out !== '') {
    problems.push(`${tag} already exists on origin.`);
}

if (problems.length > 0) {
    console.error(`Not releasing ${version}:`);
    for (const problem of problems) { console.error(`  - ${problem}`); }
    process.exit(1);
}

const tagCommand = `git tag -a ${tag} -m "VSXcode ${version}" ${head.out}`;
const pushCommand = `git push origin ${tag}`;

/** Packages, checks and publishes the package from `folder`; returns the exit status. */
function release(folder) {
    const vsix = path.join(folder, `vsxcode-${version}.vsix`);
    const packed = spawnSync('npx', ['vsce', 'package', '--out', vsix], { cwd: ROOT, stdio: 'inherit' });
    if (packed.status !== 0) {
        console.error(`\nNot releasing ${version}: npx vsce package failed${packed.error ? `: ${packed.error.message}` : ''}. Nothing was published.`);
        return 1;
    }
    const checked = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'package-check.js'), '--vsix', vsix], { cwd: ROOT, stdio: 'inherit' });
    if (checked.status !== 0) {
        console.error(`\nNot releasing ${version}: the package check failed${checked.error ? `: ${checked.error.message}` : ''}. Nothing was published.`);
        return 1;
    }

    const publishCommand = `npx vsce publish --packagePath ${vsix}`;
    if (dryRun) {
        console.log(`\nReady to release ${version}. Would run:`);
        for (const command of [publishCommand, tagCommand, pushCommand]) { console.log(`  ${command}`); }
        return 0;
    }

    const publish = spawnSync('npx', ['vsce', 'publish', '--packagePath', vsix], { cwd: ROOT, stdio: 'inherit' });
    if (publish.status !== 0) {
        console.error(`\nnpx vsce publish failed${publish.error ? `: ${publish.error.message}` : ''}. Nothing was tagged.`);
        return 1;
    }

    const tagged = git(['tag', '-a', tag, '-m', `VSXcode ${version}`, head.out]);
    const pushed = tagged.ok ? git(['push', 'origin', tag]) : undefined;
    if (!tagged.ok || !pushed.ok) {
        const failure = tagged.ok ? `pushing ${tag} failed: ${pushed.err}` : `creating ${tag} failed: ${tagged.err}`;
        console.error(`\nPublished ${version}, but ${failure}`);
        console.error('Finish by hand:');
        if (!tagged.ok) { console.error(`  ${tagCommand}`); }
        console.error(`  ${pushCommand}`);
        return 1;
    }
    console.log(`\nReleased ${version} and pushed ${tag} (${head.out.slice(0, 7)}).`);
    return 0;
}

// process.exit skips finally blocks, so exit only after the temp folder is removed.
const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'vsxcode-release-'));
let exitStatus = 1;
try {
    exitStatus = release(folder);
} finally {
    fs.rmSync(folder, { recursive: true, force: true });
}
process.exit(exitStatus);
