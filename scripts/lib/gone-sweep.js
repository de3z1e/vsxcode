'use strict';
// The sweep of `.gone` folders another pass left, and the pass's own rename (src/utils/workspaceTrees.ts), in plain
// Node on a temp base, for scripts/language-support-check.js; argv[2] is the compiled `out` folder. Prints one JSON
// line with what is there afterwards. `fs.promises.rename` is wrapped to record its calls: the compiled module reads it
// through the same `require('fs')`, so the pass's name for a tree it renames away is seen, though it deletes it at once.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const OUT = process.argv[2];
const { removeUnusedWorkspaceTrees } = require(path.join(OUT, 'utils', 'workspaceTrees.js'));
const { workspaceKey } = require(path.join(OUT, 'utils', 'coreDataCodegen.js'));

const DAY_MS = 24 * 60 * 60 * 1000;

(async () => {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vsxcode-gone-sweep-')));
    // A pass still under way, and one that has ended.
    const sleeper = spawn('sleep', ['60'], { stdio: 'ignore' });
    const ended = spawnSync('true').pid;
    const rename = fs.promises.rename;
    const renames = [];
    try {
        const keyOf = (name) => workspaceKey(path.join(base, 'nowhere', name));
        /** A folder with a file inside and, unless `marker` is false, the marker of the workspace `name`, written `days` ago by `pid`. */
        const plant = (folder, name, { days = 0, pid = ended, marker = true } = {}) => {
            const tree = path.join(base, folder);
            fs.mkdirSync(path.join(tree, 'inside'), { recursive: true });
            fs.writeFileSync(path.join(tree, 'inside', 'file'), 'kept');
            if (marker) {
                const file = path.join(tree, 'workspace.json');
                fs.writeFileSync(file, JSON.stringify({ workspacePath: path.join(base, 'nowhere', name), pid }));
                const at = new Date(Date.now() - days * DAY_MS);
                fs.utimesSync(file, at, at);
            }
        };
        const busy = `${keyOf('Busy')}.${sleeper.pid}.gone`;
        const taken = keyOf('Taken');
        const twice = keyOf('Twice');
        const dead = `${keyOf('Dead')}.${ended}.gone`;
        const left = 'Left-000000000000.gone';
        const pass = keyOf('Pass');
        plant(busy, 'Busy', { days: 31 });
        plant(`${taken}.${ended}.gone`, 'Taken');
        plant(`${twice}.${ended}.gone`, 'Twice');
        // The tree a window made under that key meanwhile, with a marker of its own (process 1 runs).
        plant(twice, 'Twice', { pid: 1 });
        const liveMarker = fs.readFileSync(path.join(base, twice, 'workspace.json'), 'utf8');
        plant(dead, 'Dead', { days: 31 });
        plant(left, 'Left', { marker: false });
        plant(pass, 'Pass', { days: 31 });
        fs.promises.rename = (from, to) => {
            renames.push([path.basename(from), path.basename(to)]);
            return rename.call(fs.promises, from, to);
        };
        const removed = await removeUnusedWorkspaceTrees({ bases: [base], ownKey: 'none', log: () => undefined });
        const there = (folder) => fs.existsSync(path.join(base, folder));
        console.log(JSON.stringify({
            busy: there(busy),
            taken: { back: there(path.join(taken, 'inside', 'file')), gone: there(`${taken}.${ended}.gone`) },
            twice: { gone: there(`${twice}.${ended}.gone`), live: there(twice), marker: fs.readFileSync(path.join(base, twice, 'workspace.json'), 'utf8') === liveMarker },
            dead: there(dead),
            left: there(left),
            pass: { key: pass, there: there(pass), renamedTo: renames.filter(([from]) => from === pass).map(([, to]) => to), expected: `${pass}.${process.pid}.gone` },
            removed
        }));
    } finally {
        fs.promises.rename = rename;
        sleeper.kill();
        fs.rmSync(base, { recursive: true, force: true });
    }
})().catch((error) => {
    console.log(JSON.stringify({ threw: String((error && error.stack) || error) }));
});
