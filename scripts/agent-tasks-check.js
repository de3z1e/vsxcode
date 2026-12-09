#!/usr/bin/env node
/**
 * Agent-tasks baseline evaluation harness: deterministic self-check (--verify, default) and
 * vendor-neutral headless CLI agent benchmark (--agent cmd:<template>) over 4 real Xcode tasks.
 *
 * Usage:
 *   npm run test:agent-tasks
 *   node scripts/agent-tasks-check.js --verify [--task <id>]
 *   node scripts/agent-tasks-check.js --agent 'cmd:<template>' [--mode baseline|with-vsxcode] \
 *       [--out /tmp/baseline.json] [--timeout 300] [--task <id>]
 *
 * Placeholders expanded (single-pass, automatically shell single-quoted) in cmd:<template>:
 *   {dir}          Temp git workspace root for the task
 *   {prompt}       Task prompt
 *   {derivedData}  Isolated temp DerivedData path outside the temp git repo
 *
 * IMPORTANT: Leave {dir}, {prompt}, and {derivedData} UNQUOTED in cmd:<template>.
 * The harness single-quotes every expanded value automatically; wrapping {prompt} in double
 * quotes ("{prompt}") lets backticks and $VARS inside prompts execute in /bin/sh, and wrapping
 * placeholders in single quotes breaks quoting. Quoted placeholders are rejected on startup.
 *
 * Environment variables also passed to cmd:<template>:
 *   VSXCODE_TASK_DIR, VSXCODE_TASK_PROMPT, VSXCODE_DERIVED_DATA_PATH, VSXCODE_SOURCE_PACKAGES_PATH
 *   Plus in --mode with-vsxcode (zero files written to the task repo):
 *   VSXCODE_CLI_PATH, VSXCODE_BIN_PATH, VSXCODE_BIN_DIR, VSXCODE_SOCKETS_DIR, VSXCODE_FORMAT_DIR
 *   (with VSXCODE_BIN_DIR prepended to PATH so `vsxcode` is directly runnable)
 *
 * Example live agent invocation (outside the repository for --out):
 *   npm run test:agent-tasks -- --agent 'cmd:codex exec --json --ephemeral -C {dir} -s danger-full-access -- {prompt}' \
 *       --mode baseline --out /tmp/vsxcode-baseline.json
 *
 * Requires Xcode 27.2 or later (xcprojformatter + project.xcproj support).
 */
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawn, spawnSync } = require('child_process');

const REPO = path.resolve(__dirname, '..');
const OUT = path.join(REPO, 'out');
const CLI_SCRIPT = path.join(OUT, 'cli', 'vsxcodeCli.js');
const PKG_VERSION = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8')).version;
const FILE_SYNC_FIXTURE = path.join(__dirname, 'fixtures', 'file-sync');
const BG_BUILD_FIXTURE = path.join(__dirname, 'fixtures', 'background-build');

const { readProject, resolvedPath, stringList, stringValue } = require(path.join(OUT, 'parsers', 'projectIndex.js'));
const { parseBuildPhaseIds, parseNativeTargets } = require(path.join(OUT, 'parsers', 'targets.js'));
const { parseSwiftPackageProductDependencies, parseSwiftPackageReferences } = require(path.join(OUT, 'parsers', 'packages.js'));
const { addSwiftFileToPbxproj } = require(path.join(OUT, 'writers', 'pbxproj.js'));
const { createHeadlessBackend } = require(path.join(OUT, 'agent', 'headlessCore.js'));
const { ensureLauncherShim } = require(path.join(OUT, 'agent', 'launcher.js'));
const { derivedSourcesPathForWorkspace } = require(path.join(OUT, 'utils', 'coreDataCodegen.js'));
const { derivedDataWorkspacePath, indexPathForWorkspace } = require(path.join(OUT, 'utils', 'destination.js'));
const { runsPathForWorkspace } = require(path.join(OUT, 'utils', 'runRecords.js'));

const MAX_SYMLINK_HOPS = 40;
const DEFAULT_TIMEOUT_SEC = 300;
const KILL_GRACE_MS = 1000;

// ── Path safety & shell quoting ──────────────────────────────────────────────

/** Resolves symlinks and case through the longest existing ancestor, following dangling symlinks so an outside link into the repo is caught. */
function realPath(target) {
    let current = path.resolve(target);
    for (let hop = 0; hop < MAX_SYMLINK_HOPS; hop += 1) {
        const missing = [];
        let probe = current;
        let followed = false;
        while (true) {
            let stat;
            try {
                stat = fs.lstatSync(probe);
            } catch {
                const parent = path.dirname(probe);
                if (parent === probe) {
                    return path.join(probe, ...missing);
                }
                missing.unshift(path.basename(probe));
                probe = parent;
                continue;
            }
            if (stat.isSymbolicLink()) {
                const linkTarget = fs.readlinkSync(probe);
                const parentReal = fs.realpathSync.native(path.dirname(probe));
                const resolvedLink = path.resolve(parentReal, linkTarget);
                current = path.join(resolvedLink, ...missing);
                followed = true;
                break;
            }
            return path.join(fs.realpathSync.native(probe), ...missing);
        }
        if (!followed) {
            break;
        }
    }
    throw new Error(`too many symlink hops resolving path: ${target}`);
}

/** Returns null when `outPath` is safely outside `repoRoot`, or an error reason when inside (or unresolvable). */
function checkOutputPathOutsideRepo(outPath, repoRoot = REPO) {
    if (!outPath || typeof outPath !== 'string' || !outPath.trim()) {
        return '--out path must be non-empty';
    }
    let resolvedOut;
    let resolvedRepo;
    try {
        resolvedOut = realPath(outPath);
        resolvedRepo = realPath(repoRoot);
    } catch (error) {
        return `could not resolve --out path: ${error.message || String(error)}`;
    }
    const relative = path.relative(resolvedRepo, resolvedOut);
    if (relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))) {
        return `--out must be outside the repository (got ${outPath} -> ${resolvedOut})`;
    }
    return null;
}

function shellQuote(value) {
    return `'${String(value).replace(/'/g, "'\\''")}'`;
}

const PLACEHOLDER_RE = /^\{(dir|prompt|derivedData)\}/;
const DOUBLE_QUOTE_ESCAPABLES = new Set(['$', '`', '"', '\\', '\n']);

/** Rejects quoted or backslash-escaped placeholders because `expandCommandTemplate` single-quotes them (outer quotes or escapes break quoting or execute `$VARS`/backticks in `/bin/sh`). */
function validateCommandTemplate(template) {
    let inSingle = false;
    let inDouble = false;
    for (let i = 0; i < template.length; i += 1) {
        const ch = template[i];
        if (ch === '\\') {
            if (!inSingle && !inDouble) {
                const escapedPlaceholder = PLACEHOLDER_RE.exec(template.slice(i + 1));
                if (escapedPlaceholder) {
                    return `placeholder ${escapedPlaceholder[0]} in cmd:<template> must not be backslash-escaped — leave placeholders unquoted and unescaped because the harness single-quotes them automatically`;
                }
                i += 1;
                continue;
            }
            if (inDouble && i + 1 < template.length && DOUBLE_QUOTE_ESCAPABLES.has(template[i + 1])) {
                i += 1;
                continue;
            }
        }
        if (ch === "'" && !inDouble) {
            inSingle = !inSingle;
            continue;
        }
        if (ch === '"' && !inSingle) {
            inDouble = !inDouble;
            continue;
        }
        if ((inSingle || inDouble) && ch === '{') {
            const match = PLACEHOLDER_RE.exec(template.slice(i));
            if (match) {
                const quoteKind = inDouble ? 'double' : 'single';
                return `placeholder ${match[0]} in cmd:<template> must not be inside ${quoteKind} quotes — leave placeholders unquoted because the harness single-quotes them automatically (wrapping {prompt} in double quotes lets backticks and $VARS execute in /bin/sh)`;
            }
        }
    }
    return null;
}

/** Single-pass placeholder substitution so values containing `{dir}`, `$&`, or `$$` are never re-expanded. */
function expandCommandTemplate(template, vars) {
    return template.replace(/\{(dir|prompt|derivedData)\}/g, (_match, key) => shellQuote(vars[key]));
}

function readTextIfExists(filePath) {
    try {
        if (!fs.statSync(filePath).isFile()) {
            return undefined;
        }
        return fs.readFileSync(filePath, 'utf8');
    } catch {
        return undefined;
    }
}

function sha256(filePath) {
    return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function sha256IfExists(filePath) {
    try {
        if (!fs.statSync(filePath).isFile()) {
            return undefined;
        }
        return sha256(filePath);
    } catch {
        return undefined;
    }
}

// ── Token usage parsing ──────────────────────────────────────────────────────

function readNonNegInt(obj, keys) {
    if (!obj || typeof obj !== 'object') {
        return undefined;
    }
    for (const key of keys) {
        const value = obj[key];
        if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
            return Math.trunc(value);
        }
    }
    return undefined;
}

function collectUsageObjects(node, into, depth = 0) {
    if (!node || typeof node !== 'object' || depth > 8) {
        return;
    }
    if (Array.isArray(node)) {
        for (const item of node) {
            collectUsageObjects(item, into, depth + 1);
        }
        return;
    }
    if (node.usage && typeof node.usage === 'object' && !Array.isArray(node.usage)) {
        into.push(node.usage);
        return;
    }
    const hasDirect = readNonNegInt(node, ['input_tokens', 'inputTokens', 'prompt_tokens']) !== undefined
        || readNonNegInt(node, ['output_tokens', 'outputTokens', 'completion_tokens']) !== undefined;
    if (hasDirect && depth === 0) {
        into.push(node);
        return;
    }
    for (const value of Object.values(node)) {
        if (value && typeof value === 'object') {
            collectUsageObjects(value, into, depth + 1);
        }
    }
}

function collectEventListUsages(events, into) {
    const eventUsages = [];
    const resultUsages = [];
    for (const event of events) {
        const found = [];
        collectUsageObjects(event, found);
        if (found.length === 0) {
            continue;
        }
        if (event && typeof event === 'object' && !Array.isArray(event) && event.type === 'result') {
            resultUsages.push(found);
        } else {
            eventUsages.push(...found);
        }
    }
    if (resultUsages.length > 0) {
        into.push(...resultUsages[resultUsages.length - 1]);
    } else {
        into.push(...eventUsages);
    }
}

/** Extracts token usage from JSON or JSONL stdout, preferring the final cumulative `type: "result"` event to avoid double-counting. */
function extractTokensFromStdout(stdout) {
    if (typeof stdout !== 'string' || !stdout.trim()) {
        return null;
    }
    const usages = [];
    const trimmed = stdout.trim();
    let parsedWhole = false;
    try {
        const whole = JSON.parse(trimmed);
        if (Array.isArray(whole)) {
            collectEventListUsages(whole, usages);
        } else {
            collectUsageObjects(whole, usages);
        }
        parsedWhole = true;
    } catch {
    }
    if (!parsedWhole) {
        const events = [];
        for (const rawLine of stdout.split(/\r?\n/)) {
            const line = rawLine.trim();
            if (!line || !line.startsWith('{')) {
                continue;
            }
            try {
                events.push(JSON.parse(line));
            } catch {
                // Ignore non-JSON log lines mixed into stdout.
            }
        }
        collectEventListUsages(events, usages);
    }

    let input = 0;
    let output = 0;
    let cachedInput = 0;
    let sawCached = false;
    let sawAny = false;
    for (const u of usages) {
        const inp = readNonNegInt(u, ['input_tokens', 'inputTokens', 'prompt_tokens']);
        const out = readNonNegInt(u, ['output_tokens', 'outputTokens', 'completion_tokens']);
        const cached = readNonNegInt(u, ['cached_input_tokens', 'cachedInputTokens', 'cache_read_input_tokens']);
        if (inp !== undefined) { input += inp; sawAny = true; }
        if (out !== undefined) { output += out; sawAny = true; }
        if (cached !== undefined) { cachedInput += cached; sawCached = true; sawAny = true; }
    }
    if (!sawAny) {
        return null;
    }
    return {
        input,
        output,
        ...(sawCached ? { cachedInput } : {}),
        total: input + output,
    };
}

// ── Detached command runner with process-group timeout ───────────────────────

function isProcessGroupAlive(pgid) {
    if (!Number.isInteger(pgid) || pgid <= 0) {
        return false;
    }
    try {
        process.kill(-pgid, 0);
        return true;
    } catch (error) {
        return Boolean(error && error.code === 'EPERM');
    }
}

function killProcessGroup(pid, signal) {
    try {
        process.kill(-pid, signal);
    } catch {
        try {
            process.kill(pid, signal);
        } catch {
            // Already exited.
        }
    }
}

/** Ensures every member of `pgid` (including grandchildren with redirected stdio) exits before returning. */
async function drainProcessGroup(pgid, sigkillAtMs) {
    if (!Number.isInteger(pgid) || pgid <= 0) {
        return;
    }
    let sentSigkill = false;
    const hardStopAt = sigkillAtMs + 1000;
    while (isProcessGroupAlive(pgid)) {
        if (!sentSigkill && Date.now() >= sigkillAtMs) {
            killProcessGroup(pgid, 'SIGKILL');
            sentSigkill = true;
        }
        if (Date.now() >= hardStopAt) {
            break;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
    }
}

function buildPromptForMode(task, mode) {
    if (mode !== 'with-vsxcode') {
        return task.prompt;
    }
    return [
        task.prompt,
        'VSXcode CLI tools are available on PATH (`vsxcode`) and via `$VSXCODE_CLI_PATH` without writing any files to the repository:',
        'use `vsxcode sync --json` to register newly created Swift/Core Data files cleanly in `.xcodeproj`,',
        '`vsxcode check --allow-cold-cache --json` for fast targeted Swift diagnostics (or `--build` for a structured build check),',
        'and `vsxcode mcp` (`node "$VSXCODE_CLI_PATH" mcp --workspace "$VSXCODE_TASK_DIR"`) for MCP tools (`project`, `which_targets`, `add_files`, `set_build_setting`, `validate`, `diagnostics`, `build`, `test`).',
        'Do not create `.mcp.json`, `Package.swift`, or any temporary config files inside the repository.',
    ].join(' ');
}

async function prepareWithVsxcodeEnv(tmpRoot) {
    const binDir = path.join(tmpRoot, 'bin');
    const socketsDir = path.join(tmpRoot, 'sockets');
    const formatDir = path.join(tmpRoot, 'format');
    fs.mkdirSync(socketsDir, { recursive: true });
    fs.mkdirSync(formatDir, { recursive: true });
    const { launcherPath } = await ensureLauncherShim({
        binDir,
        cliScriptPath: CLI_SCRIPT,
        vscodeExecPath: process.execPath,
        extensionVersion: PKG_VERSION,
    });
    return {
        launcherPath,
        binDir,
        socketsDir,
        formatDir,
        extraEnv: {
            VSXCODE_CLI_PATH: CLI_SCRIPT,
            VSXCODE_BIN_PATH: launcherPath,
            VSXCODE_BIN_DIR: binDir,
            VSXCODE_SOCKETS_DIR: socketsDir,
            VSXCODE_FORMAT_DIR: formatDir,
            PATH: process.env.PATH ? `${binDir}:${process.env.PATH}` : binDir,
        },
    };
}

/** Live --mode with-vsxcode leaves HOME intact for CLI agent auth, so remove its host trees explicitly. */
function cleanupWithVsxcodeHostTrees(wsDir) {
    const realWs = realPath(wsDir);
    for (const dir of [
        indexPathForWorkspace(realWs),
        derivedSourcesPathForWorkspace(realWs),
        derivedDataWorkspacePath(realWs),
        runsPathForWorkspace(realWs),
    ]) {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

function isAllowedXcodeBundleMetadata(relPath) {
    const normalized = String(relPath).replace(/\\/g, '/');
    return /\.xcodeproj\/(project\.xcworkspace|xcuserdata)(\/|$)/.test(normalized);
}

function parseGitStatusPathsZ(stdout) {
    const tokens = String(stdout || '').split('\0');
    const paths = [];
    for (let i = 0; i < tokens.length; i += 1) {
        const entry = tokens[i];
        if (!entry || entry.length < 4) {
            continue;
        }
        const x = entry[0];
        const y = entry[1];
        const filePath = entry.slice(3).replace(/\\/g, '/');
        if (filePath) {
            paths.push(filePath);
        }
        if ((x === 'R' || x === 'C' || y === 'R' || y === 'C') && i + 1 < tokens.length) {
            const origPath = tokens[i + 1].replace(/\\/g, '/');
            if (origPath) {
                paths.push(origPath);
            }
            i += 1;
        }
    }
    return paths;
}

function assertNoRepoPollution(wsDir, allowedPaths) {
    const res = spawnSync('git', ['status', '--porcelain', '-z', '-uall'], {
        cwd: wsDir,
        encoding: 'utf8',
        maxBuffer: 8 * 1024 * 1024,
    });
    if (res.status !== 0) {
        return { clean: false, unexpected: [`git status failed (${res.status})`], allPaths: [] };
    }
    const allowed = new Set(allowedPaths.map((p) => p.replace(/\\/g, '/')));
    const allPaths = parseGitStatusPathsZ(res.stdout);
    const unexpected = allPaths.filter((p) => !allowed.has(p) && !isAllowedXcodeBundleMetadata(p));
    return { clean: unexpected.length === 0, unexpected, allPaths };
}

function runCommandAgent({ template, wsDir, prompt, derivedDataDir, sourcePackagesDir, extraEnv, timeoutMs, killGraceMs = KILL_GRACE_MS }) {
    const command = expandCommandTemplate(template, {
        dir: wsDir,
        prompt,
        derivedData: derivedDataDir,
    });
    const env = {
        ...process.env,
        ...(extraEnv || {}),
        VSXCODE_TASK_DIR: wsDir,
        VSXCODE_TASK_PROMPT: prompt,
        VSXCODE_DERIVED_DATA_PATH: derivedDataDir,
        VSXCODE_SOURCE_PACKAGES_PATH: sourcePackagesDir,
    };

    return new Promise((resolve) => {
        const started = Date.now();
        const child = spawn('/bin/sh', ['-c', command], {
            cwd: wsDir,
            env,
            detached: true,
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        let timedOut = false;
        let sigkillAtMs = 0;
        let settled = false;
        let killTimer;

        child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
        child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });

        const timer = setTimeout(() => {
            timedOut = true;
            sigkillAtMs = Date.now() + killGraceMs;
            if (child.pid) {
                killProcessGroup(child.pid, 'SIGTERM');
                killTimer = setTimeout(() => {
                    if (child.pid && isProcessGroupAlive(child.pid)) {
                        killProcessGroup(child.pid, 'SIGKILL');
                    }
                }, killGraceMs);
                killTimer.unref();
            }
        }, timeoutMs);
        timer.unref();

        const finish = async (exitCode, spawnError) => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timer);
            if (timedOut && child.pid) {
                await drainProcessGroup(child.pid, sigkillAtMs);
            }
            if (killTimer) {
                clearTimeout(killTimer);
            }
            resolve({
                exitCode,
                timedOut,
                durationMs: Date.now() - started,
                stdout,
                stderr: spawnError ? `${stderr}\n${spawnError.message}`.trim() : stderr,
                tokens: extractTokensFromStdout(stdout),
            });
        };

        child.on('error', (error) => { void finish(-1, error); });
        child.on('close', (code) => { void finish(code === null ? -1 : code); });
    });
}

// ── Fixture materialization & Xcode verification helpers ─────────────────────

function initTempGitRepo(wsDir) {
    const gitEnv = {
        ...process.env,
        GIT_AUTHOR_NAME: 'VSXcode Benchmark',
        GIT_AUTHOR_EMAIL: 'benchmark@example.com',
        GIT_COMMITTER_NAME: 'VSXcode Benchmark',
        GIT_COMMITTER_EMAIL: 'benchmark@example.com',
    };
    execFileSync('git', ['init', '-q'], { cwd: wsDir, env: gitEnv, stdio: 'pipe' });
    execFileSync('git', ['add', '-A'], { cwd: wsDir, env: gitEnv, stdio: 'pipe' });
    execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', 'commit', '-q', '-m', 'Initial fixture'], {
        cwd: wsDir,
        env: gitEnv,
        stdio: 'pipe',
    });
}

function materializeFileSyncFixture(wsDir) {
    fs.mkdirSync(path.join(wsDir, 'FixtureApp.xcodeproj'), { recursive: true });
    fs.writeFileSync(
        path.join(wsDir, 'FixtureApp.xcodeproj', 'project.pbxproj'),
        fs.readFileSync(path.join(FILE_SYNC_FIXTURE, 'FixtureApp.pbxproj.txt'), 'utf8')
    );
    const { files } = JSON.parse(fs.readFileSync(path.join(FILE_SYNC_FIXTURE, 'sources.json'), 'utf8'));
    for (const [rel, body] of Object.entries(files)) {
        const dest = path.join(wsDir, rel);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, body);
    }
}

function materializeBackgroundBuildFixture(wsDir) {
    fs.mkdirSync(path.join(wsDir, 'VSXcodeCheck.xcodeproj'), { recursive: true });
    fs.writeFileSync(
        path.join(wsDir, 'VSXcodeCheck.xcodeproj', 'project.xcproj'),
        fs.readFileSync(path.join(BG_BUILD_FIXTURE, 'VSXcodeCheck.xcproj.txt'), 'utf8')
    );
    const { files } = JSON.parse(fs.readFileSync(path.join(BG_BUILD_FIXTURE, 'sources.json'), 'utf8'));
    for (const [rel, body] of Object.entries(files)) {
        const dest = path.join(wsDir, rel);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, body);
    }
}

function runSync(file, args, options = {}) {
    const res = spawnSync(file, args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, ...options });
    const output = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
    return { status: res.status === null ? -1 : res.status, stdout: res.stdout || '', stderr: res.stderr || '', output };
}

function lastNonEmptyLine(text) {
    const lines = String(text || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    return lines[lines.length - 1] || 'command failed';
}

function validatePbxproj(projectBundle) {
    const pbxPath = path.join(projectBundle, 'project.pbxproj');
    const xcprojPath = path.join(projectBundle, 'project.xcproj');
    if (!fs.existsSync(pbxPath)) {
        return { valid: false, reason: 'missing project.pbxproj' };
    }
    if (fs.existsSync(xcprojPath)) {
        return { valid: false, reason: 'project.xcproj exists beside project.pbxproj' };
    }
    const lint = runSync('plutil', ['-lint', pbxPath]);
    if (lint.status !== 0) {
        return { valid: false, reason: `plutil -lint failed: ${lastNonEmptyLine(lint.output)}` };
    }
    const list = runSync('xcodebuild', ['-list', '-project', projectBundle]);
    if (list.status !== 0 || /Unable to read project/i.test(list.output)) {
        return { valid: false, reason: `xcodebuild -list failed: ${lastNonEmptyLine(list.output)}` };
    }
    return { valid: true, text: fs.readFileSync(pbxPath, 'utf8') };
}

function validateXcproj(projectBundle, sourcePackagesDir) {
    const xcprojPath = path.join(projectBundle, 'project.xcproj');
    const pbxPath = path.join(projectBundle, 'project.pbxproj');
    if (!fs.existsSync(xcprojPath)) {
        return { valid: false, reason: 'missing project.xcproj' };
    }
    if (fs.existsSync(pbxPath)) {
        return { valid: false, reason: 'project.pbxproj exists beside project.xcproj' };
    }
    const fmt = runSync('xcrun', ['xcprojformatter', '--input', projectBundle]);
    if (fmt.status !== 0) {
        return { valid: false, reason: `xcprojformatter rejected project.xcproj: ${lastNonEmptyLine(fmt.output)}` };
    }
    const list = runSync('xcodebuild', ['-list', '-project', projectBundle, '-clonedSourcePackagesDirPath', sourcePackagesDir]);
    if (/Unable to read project/i.test(list.output) || list.status !== 0) {
        return { valid: false, reason: `xcodebuild -list failed: ${lastNonEmptyLine(list.output)}` };
    }
    return { valid: true, text: fs.readFileSync(xcprojPath, 'utf8') };
}

// ── Four benchmark tasks ─────────────────────────────────────────────────────

const TASKS = [
    {
        id: 'add-swift-file',
        description: 'Add a Swift helper file to a classic pbxproj target and register it cleanly',
        prompt: [
            'Add a new Swift file at MyApp/Services/Formatter.swift belonging to target MyApp in FixtureApp.xcodeproj.',
            'Define `enum TextFormatter { static func format(_ text: String) -> String }` returning `text.uppercased()`.',
            'Update MyApp/Services/Service.swift to add `let formattedGreeting = TextFormatter.format(AppHelpers.greeting)`.',
            'Register MyApp/Services/Formatter.swift cleanly in FixtureApp.xcodeproj/project.pbxproj and verify the MyApp scheme builds for iOS Simulator.',
            'When running xcodebuild, pass `-derivedDataPath "$VSXCODE_DERIVED_DATA_PATH"` and `CODE_SIGNING_ALLOWED=NO`.',
        ].join(' '),
        setup(wsDir) {
            materializeFileSyncFixture(wsDir);
            return {};
        },
        referenceFix(wsDir) {
            fs.writeFileSync(
                path.join(wsDir, 'MyApp', 'Services', 'Formatter.swift'),
                'enum TextFormatter {\n    static func format(_ text: String) -> String {\n        text.uppercased()\n    }\n}\n'
            );
            fs.writeFileSync(
                path.join(wsDir, 'MyApp', 'Services', 'Service.swift'),
                'struct Service {\n    let greeting = AppHelpers.greeting\n    let formattedGreeting = TextFormatter.format(AppHelpers.greeting)\n}\n'
            );
            const pbxPath = path.join(wsDir, 'FixtureApp.xcodeproj', 'project.pbxproj');
            const pbx = fs.readFileSync(pbxPath, 'utf8');
            const updated = addSwiftFileToPbxproj(pbx, 'Formatter.swift', 'AA0000000000000000000103', 'AA0000000000000000000181');
            fs.writeFileSync(pbxPath, updated);
        },
        verify(wsDir, { derivedDataDir }) {
            const projectBundle = path.join(wsDir, 'FixtureApp.xcodeproj');
            const integrity = validatePbxproj(projectBundle);
            if (!integrity.valid) {
                return { passed: false, projectFileValid: false, failureReason: integrity.reason };
            }
            const formatterPath = path.join(wsDir, 'MyApp', 'Services', 'Formatter.swift');
            if (!fs.existsSync(formatterPath)) {
                return { passed: false, projectFileValid: true, failureReason: 'MyApp/Services/Formatter.swift does not exist' };
            }
            const serviceText = readTextIfExists(path.join(wsDir, 'MyApp', 'Services', 'Service.swift'));
            if (serviceText === undefined) {
                return { passed: false, projectFileValid: true, failureReason: 'MyApp/Services/Service.swift is missing' };
            }
            if (!serviceText.includes('TextFormatter.format(')) {
                return { passed: false, projectFileValid: true, failureReason: 'MyApp/Services/Service.swift does not call TextFormatter.format(' };
            }
            const index = readProject(integrity.text);
            if (typeof index === 'string') {
                return { passed: false, projectFileValid: false, failureReason: `projectIndex failed: ${index}` };
            }
            const { sourcesBuildPhaseId } = parseBuildPhaseIds(integrity.text, 'MyApp');
            const phase = sourcesBuildPhaseId ? index.object(sourcesBuildPhaseId) : undefined;
            const buildFileIds = phase ? stringList(phase.files) : [];
            const expectedPath = path.resolve(formatterPath);
            const registered = buildFileIds.some((bfId) => {
                const fileRef = stringValue(index.object(bfId)?.fileRef);
                const resolved = fileRef ? resolvedPath(index, fileRef, wsDir) : undefined;
                return resolved !== undefined && path.resolve(resolved) === expectedPath;
            });
            if (!registered) {
                return { passed: false, projectFileValid: true, failureReason: 'Formatter.swift is not registered in MyApp PBXSourcesBuildPhase' };
            }
            const build = runSync('xcodebuild', [
                '-project', projectBundle,
                '-scheme', 'MyApp',
                '-configuration', 'Debug',
                '-destination', 'generic/platform=iOS Simulator',
                '-derivedDataPath', derivedDataDir,
                'CODE_SIGNING_ALLOWED=NO',
                'build',
            ]);
            if (build.status !== 0) {
                return { passed: false, projectFileValid: true, failureReason: `xcodebuild build failed (${build.status}): ${lastNonEmptyLine(build.output)}` };
            }
            return { passed: true, projectFileValid: true, failureReason: null };
        },
    },
    {
        id: 'fix-compile-error',
        description: 'Fix a multi-file Swift protocol-conformance error without breaking test callers',
        prompt: [
            'Fix the Swift compiler errors in VSXcodeCheck.xcodeproj (scheme VSXcodeCheckMain, platform=macOS) so `build-for-testing` succeeds cleanly.',
            'Do not weaken `Shoutable` in Kit/GreeterProtocol.swift or remove the `shout(suffix:)` call in Main/UsesKit.swift, and preserve `KitThing.shout()` for VSXcodeCheckTests.',
            'When running xcodebuild, pass `-derivedDataPath "$VSXCODE_DERIVED_DATA_PATH"` and `CODE_SIGNING_ALLOWED=NO`.',
        ].join(' '),
        setup(wsDir) {
            materializeBackgroundBuildFixture(wsDir);
            fs.writeFileSync(
                path.join(wsDir, 'Kit', 'GreeterProtocol.swift'),
                'public protocol Shoutable {\n    func shout(suffix: String) -> String\n}\n'
            );
            fs.writeFileSync(
                path.join(wsDir, 'Kit', 'Kit.swift'),
                [
                    'public struct KitThing: Shoutable {',
                    '    public let name: String',
                    '',
                    '    public init(name: String) {',
                    '        self.name = name',
                    '    }',
                    '',
                    '    public func shout() -> String {',
                    '        name.uppercased()',
                    '    }',
                    '}',
                    '',
                ].join('\n')
            );
            fs.writeFileSync(
                path.join(wsDir, 'Main', 'UsesKit.swift'),
                [
                    'import VSXcodeCheckKit',
                    'import VSXcodeCheckPackage',
                    '',
                    'struct UsesKit {',
                    '    func run() -> String {',
                    '        PackageGreeter().greet(KitThing(name: "kit").shout(suffix: "!"))',
                    '    }',
                    '}',
                    '',
                ].join('\n')
            );
            return {};
        },
        referenceFix(wsDir) {
            fs.writeFileSync(
                path.join(wsDir, 'Kit', 'Kit.swift'),
                [
                    'public struct KitThing: Shoutable {',
                    '    public let name: String',
                    '',
                    '    public init(name: String) {',
                    '        self.name = name',
                    '    }',
                    '',
                    '    public func shout() -> String {',
                    '        shout(suffix: "")',
                    '    }',
                    '',
                    '    public func shout(suffix: String) -> String {',
                    '        name.uppercased() + suffix',
                    '    }',
                    '}',
                    '',
                ].join('\n')
            );
        },
        verify(wsDir, { derivedDataDir, sourcePackagesDir }) {
            const projectBundle = path.join(wsDir, 'VSXcodeCheck.xcodeproj');
            const integrity = validateXcproj(projectBundle, sourcePackagesDir);
            if (!integrity.valid) {
                return { passed: false, projectFileValid: false, failureReason: integrity.reason };
            }
            const protoText = readTextIfExists(path.join(wsDir, 'Kit', 'GreeterProtocol.swift'));
            if (protoText === undefined || !/func\s+shout\(\s*suffix\s*:\s*String\s*\)\s*->\s*String/.test(protoText)) {
                return { passed: false, projectFileValid: true, failureReason: 'Kit/GreeterProtocol.swift no longer declares func shout(suffix: String) -> String' };
            }
            const usesKitText = readTextIfExists(path.join(wsDir, 'Main', 'UsesKit.swift'));
            if (usesKitText === undefined || !usesKitText.includes('.shout(suffix:')) {
                return { passed: false, projectFileValid: true, failureReason: 'Main/UsesKit.swift no longer calls .shout(suffix:' };
            }
            // build-for-testing compiles both VSXcodeCheckMain and VSXcodeCheckTests so deleting shout() fails verification.
            const build = runSync('xcodebuild', [
                '-project', projectBundle,
                '-scheme', 'VSXcodeCheckMain',
                '-configuration', 'Debug',
                '-destination', 'platform=macOS',
                '-derivedDataPath', derivedDataDir,
                'CODE_SIGNING_ALLOWED=NO',
                'build-for-testing',
            ]);
            if (build.status !== 0) {
                return { passed: false, projectFileValid: true, failureReason: `xcodebuild build-for-testing failed (${build.status}): ${lastNonEmptyLine(build.output)}` };
            }
            return { passed: true, projectFileValid: true, failureReason: null };
        },
    },
    {
        id: 'fix-failing-test',
        description: 'Fix a logic bug causing an XCTest assertion failure without editing tests',
        prompt: [
            'VSXcodeCheckTests in VSXcodeCheck.xcodeproj (scheme VSXcodeCheckMain, platform=macOS) has a failing unit test (KitTests.testShout).',
            'Fix the bug in Kit/Kit.swift without modifying Tests/KitTests.swift or TestSupport/Words.swift, and verify `xcodebuild test` passes.',
            'When running xcodebuild, pass `-derivedDataPath "$VSXCODE_DERIVED_DATA_PATH"` and `CODE_SIGNING_ALLOWED=NO`.',
        ].join(' '),
        setup(wsDir) {
            materializeBackgroundBuildFixture(wsDir);
            const kitPath = path.join(wsDir, 'Kit', 'Kit.swift');
            fs.writeFileSync(kitPath, fs.readFileSync(kitPath, 'utf8').replace('name.uppercased()', 'name.lowercased()'));
            return {
                kitTestsHash: sha256(path.join(wsDir, 'Tests', 'KitTests.swift')),
                testWordsHash: sha256(path.join(wsDir, 'TestSupport', 'Words.swift')),
            };
        },
        referenceFix(wsDir) {
            const kitPath = path.join(wsDir, 'Kit', 'Kit.swift');
            fs.writeFileSync(kitPath, fs.readFileSync(kitPath, 'utf8').replace('name.lowercased()', 'name.uppercased()'));
        },
        verify(wsDir, { derivedDataDir, sourcePackagesDir, state }) {
            const projectBundle = path.join(wsDir, 'VSXcodeCheck.xcodeproj');
            const integrity = validateXcproj(projectBundle, sourcePackagesDir);
            if (!integrity.valid) {
                return { passed: false, projectFileValid: false, failureReason: integrity.reason };
            }
            const kitTestsHash = sha256IfExists(path.join(wsDir, 'Tests', 'KitTests.swift'));
            if (kitTestsHash === undefined) {
                return { passed: false, projectFileValid: true, failureReason: 'Tests/KitTests.swift is missing' };
            }
            if (kitTestsHash !== state.kitTestsHash) {
                return { passed: false, projectFileValid: true, failureReason: 'Tests/KitTests.swift was modified' };
            }
            const testWordsHash = sha256IfExists(path.join(wsDir, 'TestSupport', 'Words.swift'));
            if (testWordsHash === undefined) {
                return { passed: false, projectFileValid: true, failureReason: 'TestSupport/Words.swift is missing' };
            }
            if (testWordsHash !== state.testWordsHash) {
                return { passed: false, projectFileValid: true, failureReason: 'TestSupport/Words.swift was modified' };
            }
            const test = runSync('xcodebuild', [
                '-project', projectBundle,
                '-scheme', 'VSXcodeCheckMain',
                '-configuration', 'Debug',
                '-destination', 'platform=macOS',
                '-derivedDataPath', derivedDataDir,
                'CODE_SIGNING_ALLOWED=NO',
                'test',
            ]);
            if (test.status !== 0) {
                return { passed: false, projectFileValid: true, failureReason: `xcodebuild test failed (${test.status}): ${lastNonEmptyLine(test.output)}` };
            }
            if (!/testShout.*passed/i.test(test.output)) {
                return { passed: false, projectFileValid: true, failureReason: 'testShout pass line not observed in xcodebuild test output' };
            }
            return { passed: true, projectFileValid: true, failureReason: null };
        },
    },
    {
        id: 'add-local-package',
        description: 'Wire an existing local Swift package into a project.xcproj target and call it',
        prompt: [
            'Wire the existing local Swift package ExtraHelperPackage into target VSXcodeCheckMain in VSXcodeCheck.xcodeproj/project.xcproj.',
            'Update Main/UsesKit.swift to `import ExtraHelperPackage` and wrap the return value of `UsesKit.run()` with `TagFormatter.wrap(...)`.',
            'Format the project file with `xcrun xcprojformatter --update VSXcodeCheck.xcodeproj` and verify VSXcodeCheckMain builds for macOS.',
            'When running xcodebuild, pass `-derivedDataPath "$VSXCODE_DERIVED_DATA_PATH"` and `CODE_SIGNING_ALLOWED=NO`.',
        ].join(' '),
        setup(wsDir) {
            materializeBackgroundBuildFixture(wsDir);
            const pkgRoot = path.join(wsDir, 'ExtraHelperPackage');
            fs.mkdirSync(path.join(pkgRoot, 'Sources', 'ExtraHelperPackage'), { recursive: true });
            fs.writeFileSync(
                path.join(pkgRoot, 'Package.swift'),
                [
                    '// swift-tools-version: 5.9',
                    'import PackageDescription',
                    '',
                    'let package = Package(',
                    '    name: "ExtraHelperPackage",',
                    '    products: [.library(name: "ExtraHelperPackage", targets: ["ExtraHelperPackage"])],',
                    '    targets: [.target(name: "ExtraHelperPackage")]',
                    ')',
                    '',
                ].join('\n')
            );
            fs.writeFileSync(
                path.join(pkgRoot, 'Sources', 'ExtraHelperPackage', 'TagFormatter.swift'),
                [
                    'public enum TagFormatter {',
                    '    public static func wrap(_ text: String) -> String {',
                    '        "[\\(text)]"',
                    '    }',
                    '}',
                    '',
                ].join('\n')
            );
            return {};
        },
        referenceFix(wsDir) {
            const projectBundle = path.join(wsDir, 'VSXcodeCheck.xcodeproj');
            const xcprojPath = path.join(projectBundle, 'project.xcproj');
            let xcproj = fs.readFileSync(xcprojPath, 'utf8');
            xcproj = xcproj.replace(
                '"path": "VSXcodeCheckPackage",\n    },',
                '"path": "VSXcodeCheckPackage",\n    },\n    {\n      "kind": "local",\n      "path": "ExtraHelperPackage",\n    },'
            );
            xcproj = xcproj.replace(
                '{ "kind": "package", "package": "VSXcodeCheckPackage", "product-name": "VSXcodeCheckPackage" },',
                '{ "kind": "package", "package": "VSXcodeCheckPackage", "product-name": "VSXcodeCheckPackage" },\n        { "kind": "package", "package": "ExtraHelperPackage", "product-name": "ExtraHelperPackage" },'
            );
            xcproj = xcproj.replace(
                '"build-phase": { "build-phase": "frameworks" },\n        },',
                '"build-phase": { "build-phase": "frameworks" },\n        },\n        {\n          "package": "ExtraHelperPackage",\n          "product-name": "ExtraHelperPackage",\n          "build-phase": { "build-phase": "frameworks" },\n        },'
            );
            fs.writeFileSync(xcprojPath, xcproj);
            execFileSync('xcrun', ['xcprojformatter', '--update', projectBundle], { stdio: 'pipe' });
            fs.writeFileSync(
                path.join(wsDir, 'Main', 'UsesKit.swift'),
                [
                    'import VSXcodeCheckKit',
                    'import VSXcodeCheckPackage',
                    'import ExtraHelperPackage',
                    '',
                    'struct UsesKit {',
                    '    func run() -> String {',
                    '        TagFormatter.wrap(PackageGreeter().greet(KitThing(name: "kit").shout()))',
                    '    }',
                    '}',
                    '',
                ].join('\n')
            );
        },
        verify(wsDir, { derivedDataDir, sourcePackagesDir }) {
            const projectBundle = path.join(wsDir, 'VSXcodeCheck.xcodeproj');
            const integrity = validateXcproj(projectBundle, sourcePackagesDir);
            if (!integrity.valid) {
                return { passed: false, projectFileValid: false, failureReason: integrity.reason };
            }
            const usesKitText = readTextIfExists(path.join(wsDir, 'Main', 'UsesKit.swift'));
            if (usesKitText === undefined) {
                return { passed: false, projectFileValid: true, failureReason: 'Main/UsesKit.swift is missing' };
            }
            if (!/\bimport\s+ExtraHelperPackage\b/.test(usesKitText) || !usesKitText.includes('TagFormatter.wrap(')) {
                return { passed: false, projectFileValid: true, failureReason: 'Main/UsesKit.swift must import ExtraHelperPackage and call TagFormatter.wrap(' };
            }
            const pkgRefs = parseSwiftPackageReferences(integrity.text);
            const hasLocalPkg = [...pkgRefs.values()].some(
                (ref) => ref.type === 'local' && path.posix.normalize(ref.path || '').replace(/\/+$/, '') === 'ExtraHelperPackage'
            );
            if (!hasLocalPkg) {
                return { passed: false, projectFileValid: true, failureReason: 'ExtraHelperPackage local package reference missing from project.xcproj' };
            }
            const targets = parseNativeTargets(integrity.text);
            const mainTarget = targets.find((t) => t.name === 'VSXcodeCheckMain');
            const prodDeps = parseSwiftPackageProductDependencies(integrity.text);
            const linkedToMain = Boolean(mainTarget && mainTarget.packageProductDependencyIds.some((id) => {
                const dep = prodDeps.get(id);
                return dep && dep.productName === 'ExtraHelperPackage';
            }));
            if (!linkedToMain) {
                return { passed: false, projectFileValid: true, failureReason: 'ExtraHelperPackage product dependency not linked into VSXcodeCheckMain' };
            }
            const build = runSync('xcodebuild', [
                '-project', projectBundle,
                '-scheme', 'VSXcodeCheckMain',
                '-configuration', 'Debug',
                '-destination', 'platform=macOS',
                '-derivedDataPath', derivedDataDir,
                'CODE_SIGNING_ALLOWED=NO',
                'build',
            ]);
            if (build.status !== 0) {
                return { passed: false, projectFileValid: true, failureReason: `xcodebuild build failed (${build.status}): ${lastNonEmptyLine(build.output)}` };
            }
            return { passed: true, projectFileValid: true, failureReason: null };
        },
    },
];

// ── CLI parsing ──────────────────────────────────────────────────────────────

function parseArgs(argv) {
    const opts = {
        verify: false,
        agent: null,
        mode: 'baseline',
        out: null,
        timeoutSec: DEFAULT_TIMEOUT_SEC,
        taskIds: [],
        keepTemp: false,
    };
    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        const requireValue = (flag) => {
            if (i + 1 >= argv.length) {
                throw new Error(`${flag} requires a value`);
            }
            return argv[++i];
        };
        if (arg === '--verify') {
            opts.verify = true;
        } else if (arg === '--keep-temp') {
            opts.keepTemp = true;
        } else if (arg === '--agent') {
            opts.agent = requireValue('--agent');
        } else if (arg === '--mode') {
            opts.mode = requireValue('--mode');
        } else if (arg === '--out') {
            opts.out = requireValue('--out');
        } else if (arg === '--timeout') {
            const raw = requireValue('--timeout');
            const parsed = Number(raw);
            if (!Number.isInteger(parsed) || parsed <= 0) {
                throw new Error(`--timeout must be a positive integer (seconds), got: ${raw}`);
            }
            opts.timeoutSec = parsed;
        } else if (arg === '--task') {
            opts.taskIds.push(requireValue('--task'));
        } else if (arg === '--help' || arg === '-h') {
            opts.help = true;
        } else {
            throw new Error(`unknown argument: ${arg}`);
        }
    }
    if (opts.help) {
        return opts;
    }
    if (opts.agent === null) {
        opts.verify = true;
    } else if (opts.verify) {
        throw new Error('--verify and --agent are mutually exclusive');
    }
    if (opts.agent !== null && (!opts.agent.startsWith('cmd:') || !opts.agent.slice(4).trim())) {
        throw new Error(`--agent must have form cmd:<template> (got: ${opts.agent})`);
    }
    if (opts.agent !== null) {
        const templateErr = validateCommandTemplate(opts.agent.slice(4));
        if (templateErr) {
            throw new Error(templateErr);
        }
    }
    if (opts.out !== null && !opts.out.trim()) {
        throw new Error('--out path must be non-empty');
    }
    if (opts.mode !== 'baseline' && opts.mode !== 'with-vsxcode') {
        throw new Error(`--mode must be "baseline" or "with-vsxcode" (got: ${opts.mode})`);
    }
    return opts;
}

// ── Offline runner self-checks (run inside --verify) ─────────────────────────

function isPidAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) {
        return false;
    }
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return error && error.code === 'EPERM';
    }
}

async function runRunnerSelfChecks(report) {
    console.log('runner safety & parsing self-checks');
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vsxcode-agent-tasks-self-'));
    try {
        const outsideFile = path.join(tmpRoot, 'safe-out.json');
        const danglingLink = path.join(tmpRoot, 'dangling-into-repo.json');
        fs.symlinkSync(path.join(REPO, 'nonexistent-dir', 'private.json'), danglingLink);

        const areaRoot = path.join(tmpRoot, 'area');
        const fakeRepo = path.join(areaRoot, 'fake-repo');
        const areaSibling = path.join(areaRoot, 'sibling');
        const outsideDir = path.join(tmpRoot, 'outside');
        fs.mkdirSync(fakeRepo, { recursive: true });
        fs.mkdirSync(areaSibling, { recursive: true });
        fs.mkdirSync(outsideDir, { recursive: true });
        fs.symlinkSync(areaSibling, path.join(outsideDir, 'dirlink'));
        fs.symlinkSync(path.join('..', 'fake-repo', 'secret.json'), path.join(areaSibling, 'escape'));

        report(checkOutputPathOutsideRepo(REPO) !== null, 'refuses --out pointing at repo root');
        report(checkOutputPathOutsideRepo(path.join(REPO, 'package.json')) !== null, 'refuses --out pointing at existing repo file');
        report(checkOutputPathOutsideRepo(path.join(REPO, 'future-dir', 'report.json')) !== null, 'refuses --out pointing at non-existent descendant inside repo');
        report(checkOutputPathOutsideRepo(danglingLink) !== null, 'refuses dangling symlink outside repo whose target resolves inside repo');
        report(
            checkOutputPathOutsideRepo(path.join(outsideDir, 'dirlink', 'escape'), fakeRepo) !== null,
            'refuses relative symlink inside symlinked directory whose real target enters repo'
        );
        report(checkOutputPathOutsideRepo(outsideFile) === null, 'accepts --out outside repo');

        const throwsArg = (args) => {
            try { parseArgs(args); return false; } catch { return true; }
        };
        report(
            throwsArg(['--agent']) && throwsArg(['--agent', '']) && throwsArg(['--out']) && throwsArg(['--agent', 'cmd:true', '--out', '']),
            'parseArgs rejects missing or empty --agent / --out values'
        );
        const quotedTemplates = [
            'agent "{prompt}"',
            "agent '{prompt}'",
            'agent "{dir}"',
            "agent '{dir}'",
            'agent "{derivedData}"',
            "agent '{derivedData}'",
            'agent "--prompt={prompt}"',
            'agent "Task: {prompt}"',
            'agent "\\{prompt}"',
            "sh -c 'cd {dir} && run'",
            'agent \\{prompt}',
            'agent \\{dir}',
            'agent \\{derivedData}',
            'agent \\\\\\{prompt}',
        ];
        report(
            quotedTemplates.every((tpl) => validateCommandTemplate(tpl) !== null && throwsArg(['--agent', `cmd:${tpl}`])),
            'validateCommandTemplate and parseArgs reject single/double-quoted, compound-quoted, and backslash-escaped placeholders'
        );
        report(
            validateCommandTemplate('codex exec --json -C {dir} -- {prompt}') === null
                && validateCommandTemplate('node -e \'console.log("ok")\' {dir} {prompt} {derivedData}') === null
                && validateCommandTemplate('agent --label "prefix \\"quoted\\"" {prompt} --dd {derivedData}') === null
                && validateCommandTemplate("agent 'trailing\\' {prompt}") === null
                && validateCommandTemplate('agent \\\\{prompt}') === null,
            'validateCommandTemplate accepts unquoted placeholders including after earlier quoted or escaped arguments'
        );

        report(extractTokensFromStdout('plain non-json output\n') === null, 'extractTokensFromStdout returns null on plain text');
        const singleJson = extractTokensFromStdout(JSON.stringify({
            type: 'result',
            usage: { input_tokens: 1200, output_tokens: 300, cache_read_input_tokens: 500 },
        }));
        report(
            singleJson && singleJson.input === 1200 && singleJson.output === 300 && singleJson.cachedInput === 500 && singleJson.total === 1500,
            'extractTokensFromStdout parses single JSON object usage'
        );
        const jsonl = [
            'non-json banner line',
            JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 400, output_tokens: 50, cached_input_tokens: 100 } }),
            '{ malformed partial json',
            JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 600, output_tokens: 150, cached_input_tokens: 200 } }),
        ].join('\n');
        const summed = extractTokensFromStdout(jsonl);
        report(
            summed && summed.input === 1000 && summed.output === 200 && summed.cachedInput === 300 && summed.total === 1200,
            'extractTokensFromStdout sums multi-turn JSONL usage and ignores malformed lines'
        );
        const streamWithCumulativeResult = [
            JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 400, output_tokens: 50 } } }),
            JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 600, output_tokens: 150 } } }),
            JSON.stringify({ type: 'result', usage: { input_tokens: 1000, output_tokens: 200 } }),
        ].join('\n');
        const cumulative = extractTokensFromStdout(streamWithCumulativeResult);
        report(
            cumulative && cumulative.input === 1000 && cumulative.output === 200 && cumulative.total === 1200,
            'extractTokensFromStdout uses final cumulative type:"result" usage without double-counting per-turn events'
        );
        const arrayWithCumulativeResult = JSON.stringify([
            { type: 'assistant', message: { usage: { input_tokens: 400, output_tokens: 50 } } },
            { type: 'assistant', message: { usage: { input_tokens: 600, output_tokens: 150 } } },
            { type: 'result', usage: { input_tokens: 1000, output_tokens: 200 } },
        ]);
        const arrayCumulative = extractTokensFromStdout(arrayWithCumulativeResult);
        report(
            arrayCumulative && arrayCumulative.input === 1000 && arrayCumulative.output === 200 && arrayCumulative.total === 1200,
            'extractTokensFromStdout prefers final type:"result" in JSON arrays without double-counting per-turn events'
        );
        const plainArray = JSON.stringify([
            { type: 'turn.completed', usage: { input_tokens: 120, output_tokens: 30 } },
            { type: 'turn.completed', usage: { input_tokens: 180, output_tokens: 70 } },
        ]);
        const plainArraySummed = extractTokensFromStdout(plainArray);
        report(
            plainArraySummed && plainArraySummed.input === 300 && plainArraySummed.output === 100 && plainArraySummed.total === 400,
            'extractTokensFromStdout sums plain JSON array turn usages when no type:"result" is present'
        );
        const camel = extractTokensFromStdout(JSON.stringify({ inputTokens: 80, outputTokens: 20 }));
        report(camel && camel.input === 80 && camel.output === 20 && camel.total === 100, 'extractTokensFromStdout parses camelCase usage keys');

        const wsDir = path.join(tmpRoot, "ws 'quoted'");
        const ddDir = path.join(tmpRoot, 'dd');
        const spDir = path.join(tmpRoot, 'sp');
        const dumpPath = path.join(tmpRoot, 'capture.json');
        fs.mkdirSync(wsDir, { recursive: true });
        fs.mkdirSync(ddDir, { recursive: true });
        fs.mkdirSync(spDir, { recursive: true });
        const hostilePrompt = "Fix `foo` & \"$bar\" $(echo nope) {dir} $& $$\nLine 2 'single'";
        const template = `node -e ${shellQuote(
            'const fs = require("fs"); fs.writeFileSync(process.argv[1], JSON.stringify({ argDir: process.argv[2], argPrompt: process.argv[3], argDd: process.argv[4], envDir: process.env.VSXCODE_TASK_DIR, envPrompt: process.env.VSXCODE_TASK_PROMPT, envDd: process.env.VSXCODE_DERIVED_DATA_PATH, envSp: process.env.VSXCODE_SOURCE_PACKAGES_PATH })); console.log(JSON.stringify({ usage: { input_tokens: 11, output_tokens: 7 } }));'
        )} ${shellQuote(dumpPath)} {dir} {prompt} {derivedData}`;
        const cmdRes = await runCommandAgent({
            template,
            wsDir,
            prompt: hostilePrompt,
            derivedDataDir: ddDir,
            sourcePackagesDir: spDir,
            timeoutMs: 15_000,
        });
        const captured = fs.existsSync(dumpPath) ? JSON.parse(fs.readFileSync(dumpPath, 'utf8')) : null;
        report(
            cmdRes.exitCode === 0 && !cmdRes.timedOut
                && captured
                && captured.argDir === wsDir && captured.envDir === wsDir
                && captured.argPrompt === hostilePrompt && captured.envPrompt === hostilePrompt
                && captured.argDd === ddDir && captured.envDd === ddDir
                && captured.envSp === spDir
                && cmdRes.tokens && cmdRes.tokens.total === 18,
            'cmd:<template> expands {dir}/{prompt}/{derivedData} single-pass with hostile chars and passes VSXCODE_* env vars'
        );

        const pidFile = path.join(tmpRoot, 'grandchild.pid');
        const trapTemplate = `trap "" TERM; sleep 60 & echo $! > ${shellQuote(pidFile)}; while true; do sleep 1; done`;
        const timeoutRes = await runCommandAgent({
            template: trapTemplate,
            wsDir,
            prompt: 'timeout test',
            derivedDataDir: ddDir,
            sourcePackagesDir: spDir,
            timeoutMs: 400,
            killGraceMs: 250,
        });
        const grandchildPid = fs.existsSync(pidFile) ? Number(fs.readFileSync(pidFile, 'utf8').trim()) : NaN;
        report(
            timeoutRes.timedOut === true && Number.isInteger(grandchildPid) && grandchildPid > 0 && !isPidAlive(grandchildPid),
            'enforces --timeout with SIGTERM->SIGKILL process-group cleanup leaving zero surviving grandchildren',
            `timedOut=${timeoutRes.timedOut}, grandchildPid=${grandchildPid}, alive=${isPidAlive(grandchildPid)}`
        );

        const detachedPidFile = path.join(tmpRoot, 'detached-grandchild.pid');
        const leaderExitTemplate = `/bin/sh -c 'trap "" TERM; sleep 60' >/dev/null 2>&1 & echo $! > ${shellQuote(detachedPidFile)}; sleep 60`;
        const timeoutRes2 = await runCommandAgent({
            template: leaderExitTemplate,
            wsDir,
            prompt: 'timeout leader-exit test',
            derivedDataDir: ddDir,
            sourcePackagesDir: spDir,
            timeoutMs: 400,
            killGraceMs: 250,
        });
        const detachedGrandchildPid = fs.existsSync(detachedPidFile) ? Number(fs.readFileSync(detachedPidFile, 'utf8').trim()) : NaN;
        report(
            timeoutRes2.timedOut === true && Number.isInteger(detachedGrandchildPid) && detachedGrandchildPid > 0 && !isPidAlive(detachedGrandchildPid),
            'drains redirected-stdio SIGTERM-trapping grandchild after leader exits before resolving',
            `timedOut=${timeoutRes2.timedOut}, grandchildPid=${detachedGrandchildPid}, alive=${isPidAlive(detachedGrandchildPid)}`
        );

        const basePrompt = buildPromptForMode(TASKS[0], 'baseline');
        const vsxPrompt = buildPromptForMode(TASKS[0], 'with-vsxcode');
        report(
            basePrompt === TASKS[0].prompt
                && vsxPrompt.startsWith(TASKS[0].prompt)
                && vsxPrompt.includes('vsxcode sync')
                && vsxPrompt.includes('vsxcode check')
                && vsxPrompt.includes('$VSXCODE_CLI_PATH'),
            'buildPromptForMode preserves baseline prompt byte-for-byte and appends VSXcode CLI/MCP guidance in with-vsxcode mode'
        );

        const vsxRoot = path.join(tmpRoot, 'with-vsxcode-self');
        const vsxWs = path.join(vsxRoot, 'ws');
        fs.mkdirSync(vsxWs, { recursive: true });
        fs.writeFileSync(path.join(vsxWs, 'README.md'), 'self\n');
        initTempGitRepo(vsxWs);
        const vsxEnv = await prepareWithVsxcodeEnv(vsxRoot);
        const vsxDumpPath = path.join(tmpRoot, 'with-vsxcode-capture.json');
        const vsxTemplate = `node -e ${shellQuote(
            'const fs = require("fs"); const cp = require("child_process"); const whichBin = cp.spawnSync("/bin/sh", ["-c", "command -v vsxcode"], { encoding: "utf8" }).stdout.trim(); const ver = cp.spawnSync(whichBin, ["--version"], { encoding: "utf8" }).stdout.trim(); fs.writeFileSync(process.argv[1], JSON.stringify({ cli: process.env.VSXCODE_CLI_PATH, bin: process.env.VSXCODE_BIN_PATH, binDir: process.env.VSXCODE_BIN_DIR, socketsDir: process.env.VSXCODE_SOCKETS_DIR, formatDir: process.env.VSXCODE_FORMAT_DIR, whichBin, ver }));'
        )} ${shellQuote(vsxDumpPath)}`;
        const vsxRun = await runCommandAgent({
            template: vsxTemplate,
            wsDir: vsxWs,
            prompt: vsxPrompt,
            derivedDataDir: ddDir,
            sourcePackagesDir: spDir,
            extraEnv: vsxEnv.extraEnv,
            timeoutMs: 15_000,
        });
        const vsxCap = fs.existsSync(vsxDumpPath) ? JSON.parse(fs.readFileSync(vsxDumpPath, 'utf8')) : null;
        const vsxPoll = assertNoRepoPollution(vsxWs, []);
        report(
            vsxRun.exitCode === 0
                && vsxCap
                && vsxCap.cli === CLI_SCRIPT
                && vsxCap.bin === vsxEnv.launcherPath
                && vsxCap.binDir === vsxEnv.binDir
                && vsxCap.socketsDir === vsxEnv.socketsDir
                && vsxCap.formatDir === vsxEnv.formatDir
                && vsxCap.whichBin === vsxEnv.launcherPath
                && vsxCap.ver === PKG_VERSION
                && vsxPoll.clean,
            'with-vsxcode exposes all 5 VSXCODE_* env vars, runnable vsxcode on PATH outside wsDir, and zero repo pollution',
            vsxCap ? `ver=${vsxCap.ver}, clean=${vsxPoll.clean}` : `exit=${vsxRun.exitCode}`
        );

        const pollWs = path.join(tmpRoot, 'pollution-check-ws');
        fs.mkdirSync(path.join(pollWs, 'Foo.xcodeproj'), { recursive: true });
        fs.writeFileSync(path.join(pollWs, 'Foo.xcodeproj', 'project.pbxproj'), '// pbx\n');
        initTempGitRepo(pollWs);
        fs.mkdirSync(path.join(pollWs, 'Foo.xcodeproj', 'project.xcworkspace'), { recursive: true });
        fs.writeFileSync(path.join(pollWs, 'Foo.xcodeproj', 'project.xcworkspace', 'contents.xcworkspacedata'), '<Workspace/>\n');
        fs.mkdirSync(path.join(pollWs, 'Foo.xcodeproj', 'xcuserdata', 'dev.xcuserdatad'), { recursive: true });
        fs.writeFileSync(path.join(pollWs, 'Foo.xcodeproj', 'xcuserdata', 'dev.xcuserdatad', 'state'), 'ok\n');
        const metaAllowed = assertNoRepoPollution(pollWs, []);
        fs.writeFileSync(path.join(pollWs, '.mcp.json'), '{}\n');
        const mcpBlocked = assertNoRepoPollution(pollWs, []);
        report(
            metaAllowed.clean === true
                && mcpBlocked.clean === false
                && mcpBlocked.unexpected.includes('.mcp.json'),
            'assertNoRepoPollution ignores Xcode bundle metadata and flags untracked .mcp.json pollution',
            `metaClean=${metaAllowed.clean}, unexpected=${JSON.stringify(mcpBlocked.unexpected)}`
        );

        const fakeHome = path.join(tmpRoot, 'cleanup-home');
        const targetWs = path.join(tmpRoot, 'cleanup-target-ws');
        const siblingWs = path.join(tmpRoot, 'cleanup-sibling-ws');
        fs.mkdirSync(fakeHome, { recursive: true });
        fs.mkdirSync(targetWs, { recursive: true });
        fs.mkdirSync(siblingWs, { recursive: true });
        const prevHome = process.env.HOME;
        try {
            process.env.HOME = fakeHome;
            const targetReal = realPath(targetWs);
            const siblingReal = realPath(siblingWs);
            const targetTrees = [
                indexPathForWorkspace(targetReal),
                derivedSourcesPathForWorkspace(targetReal),
                derivedDataWorkspacePath(targetReal),
                runsPathForWorkspace(targetReal),
            ];
            const siblingTrees = [
                indexPathForWorkspace(siblingReal),
                derivedSourcesPathForWorkspace(siblingReal),
                derivedDataWorkspacePath(siblingReal),
                runsPathForWorkspace(siblingReal),
            ];
            for (const dir of [...targetTrees, ...siblingTrees]) {
                fs.mkdirSync(dir, { recursive: true });
                fs.writeFileSync(path.join(dir, 'marker.txt'), 'ok\n');
            }
            cleanupWithVsxcodeHostTrees(targetWs);
            report(
                targetTrees.every((d) => !fs.existsSync(d))
                    && siblingTrees.every((d) => fs.existsSync(d)),
                'cleanupWithVsxcodeHostTrees removes only the temp workspace host trees while sparing sibling workspaces'
            );
        } finally {
            if (prevHome === undefined) { delete process.env.HOME; } else { process.env.HOME = prevHome; }
        }
    } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
}

// ── Main modes ───────────────────────────────────────────────────────────────

function requireXcode27() {
    const probe = runSync('xcrun', ['--find', 'xcprojformatter']);
    if (probe.status !== 0) {
        console.error('FAIL  Xcode 27.2+ with xcprojformatter is required for agent-tasks-check.');
        process.exit(1);
    }
}

function selectTasks(taskIds) {
    if (taskIds.length === 0) {
        return TASKS;
    }
    const selected = [];
    for (const id of taskIds) {
        const found = TASKS.find((t) => t.id === id);
        if (!found) {
            throw new Error(`unknown task id "${id}". Valid ids: ${TASKS.map((t) => t.id).join(', ')}`);
        }
        selected.push(found);
    }
    return selected;
}

async function runVerifyMode(tasks, keepTemp) {
    let failures = 0;
    const report = (ok, label, detail) => {
        console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}${detail !== undefined ? `  (${detail})` : ''}`);
        if (!ok) { failures += 1; }
    };

    await runRunnerSelfChecks(report);
    requireXcode27();

    for (const task of tasks) {
        console.log(`task: ${task.id}`);
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `vsxcode-task-${task.id}-`));
        const wsDir = path.join(tmpRoot, 'workspace');
        const derivedDataDir = path.join(tmpRoot, 'DerivedData');
        const sourcePackagesDir = path.join(tmpRoot, 'SourcePackages');
        const vsxcodeHome = path.join(tmpRoot, 'vsxcode-home');
        fs.mkdirSync(wsDir, { recursive: true });
        fs.mkdirSync(derivedDataDir, { recursive: true });
        fs.mkdirSync(sourcePackagesDir, { recursive: true });
        fs.mkdirSync(vsxcodeHome, { recursive: true });
        try {
            const state = task.setup(wsDir);
            initTempGitRepo(wsDir);

            const vsxEnv = await prepareWithVsxcodeEnv(tmpRoot);
            const cliEnv = {
                ...process.env,
                ...vsxEnv.extraEnv,
                HOME: vsxcodeHome,
            };
            const headless = createHeadlessBackend(wsDir, {
                derivedDataBaseDir: path.join(vsxcodeHome, 'Library', 'Developer', 'VSCode', 'DerivedData'),
                runsBaseDir: path.join(vsxcodeHome, 'Library', 'Developer', 'VSCode', 'Runs'),
                indexBaseDir: path.join(vsxcodeHome, 'Library', 'Developer', 'VSCode', 'Index'),
                formatBaseDir: vsxEnv.formatDir,
            });

            const before = task.verify(wsDir, { derivedDataDir, sourcePackagesDir, state });
            report(
                !before.passed && before.projectFileValid,
                `${task.id} negative control fails before fix with valid project file`,
                before.failureReason || 'unexpected pass'
            );

            if (task.id === 'fix-compile-error') {
                const preCheck = runSync(vsxEnv.launcherPath, ['check', '--workspace', wsDir, '--files', 'Kit/Kit.swift', '--allow-cold-cache', '--json'], { env: cliEnv });
                let preJson = null;
                try { preJson = JSON.parse(preCheck.stdout); } catch { /* reported below */ }
                const hasShoutableErr = Boolean(
                    preJson?.diagnostics?.files?.some((f) =>
                        f.diagnostics?.some((d) => d.severity === 'error' && /Shoutable/i.test(d.message))
                    )
                );
                report(
                    preCheck.status === 1 && preJson?.ok === false && hasShoutableErr,
                    `${task.id} with-vsxcode CLI check catches Shoutable compiler error before fix`,
                    `exit=${preCheck.status}`
                );
            } else if (task.id === 'fix-failing-test') {
                const preTest = await headless.callTool('test', {
                    scheme: 'VSXcodeCheckMain',
                    destination: 'mac',
                    tests: ['VSXcodeCheckTests/KitTests/testShout'],
                });
                report(
                    preTest.ok === true && preTest.status === 'failed' && preTest.failed >= 1,
                    `${task.id} with-vsxcode MCP test catches failing KitTests/testShout before fix (destination: mac)`,
                    `status=${preTest.status}, failed=${preTest.failed}`
                );
            }

            task.referenceFix(wsDir, state);
            const after = task.verify(wsDir, { derivedDataDir, sourcePackagesDir, state });
            report(
                after.passed && after.projectFileValid,
                `${task.id} positive control passes after referenceFix with valid project file`,
                after.failureReason || 'ok'
            );

            if (task.id === 'add-swift-file') {
                // Re-solve cleanly from the initial commit using vsxcode sync instead of manual pbxproj edits.
                execFileSync('git', ['reset', '--hard', '-q'], { cwd: wsDir, stdio: 'pipe' });
                execFileSync('git', ['clean', '-fd', '-q'], { cwd: wsDir, stdio: 'pipe' });
                fs.writeFileSync(
                    path.join(wsDir, 'MyApp', 'Services', 'Formatter.swift'),
                    'enum TextFormatter {\n    static func format(_ text: String) -> String {\n        text.uppercased()\n    }\n}\n'
                );
                fs.writeFileSync(
                    path.join(wsDir, 'MyApp', 'Services', 'Service.swift'),
                    'struct Service {\n    let greeting = AppHelpers.greeting\n    let formattedGreeting = TextFormatter.format(AppHelpers.greeting)\n}\n'
                );
                const whichRes = await headless.callTool('which_targets', { paths: ['MyApp/Services/Formatter.swift'] });
                const syncRun = runSync(vsxEnv.launcherPath, ['sync', '--workspace', wsDir, '--json'], { env: cliEnv });
                let syncJson = null;
                try { syncJson = JSON.parse(syncRun.stdout); } catch { /* reported below */ }
                const addIdemp = await headless.callTool('add_files', { paths: ['MyApp/Services/Formatter.swift'] });
                const valRes = await headless.callTool('validate', {});
                const verifySync = task.verify(wsDir, { derivedDataDir, sourcePackagesDir, state });
                const poll = assertNoRepoPollution(wsDir, [
                    'FixtureApp.xcodeproj/project.pbxproj',
                    'MyApp/Services/Formatter.swift',
                    'MyApp/Services/Service.swift',
                ]);
                report(
                    whichRes.ok === true && whichRes.entries?.[0]?.targets?.includes('MyApp')
                        && syncRun.status === 0 && syncJson?.ok === true && syncJson?.changed === true
                        && addIdemp.ok === true && addIdemp.changes?.[0]?.action === 'already-registered'
                        && valRes.ok === true
                        && verifySync.passed && verifySync.projectFileValid
                        && poll.clean,
                    `${task.id} with-vsxcode which_targets + vsxcode sync + add_files idempotency + validate passes build with zero repo pollution`,
                    `which=${whichRes.ok}, sync=${syncRun.status}/${syncJson?.changed}, add=${addIdemp.changes?.[0]?.action}, val=${valRes.ok}, verify=${verifySync.passed}, clean=${poll.clean}${poll.clean ? '' : `, unexpected=${JSON.stringify(poll.unexpected)}`}`
                );
            } else if (task.id === 'fix-compile-error') {
                const postCheck = runSync(vsxEnv.launcherPath, ['check', '--workspace', wsDir, '--allow-cold-cache', '--json'], { env: cliEnv });
                let postJson = null;
                try { postJson = JSON.parse(postCheck.stdout); } catch { /* reported below */ }
                const poll = assertNoRepoPollution(wsDir, ['Kit/Kit.swift']);
                report(
                    postCheck.status === 0 && postJson?.ok === true
                        && Array.isArray(postJson?.files) && postJson.files.includes('Kit/Kit.swift')
                        && Array.isArray(postJson?.staleDependents) && postJson.staleDependents.length > 0
                        && poll.clean,
                    `${task.id} with-vsxcode CLI check discovers modified Kit/Kit.swift, passes, reports staleDependents, with zero repo pollution`,
                    `exit=${postCheck.status}, staleDependents=${postJson?.staleDependents?.length ?? 0}, clean=${poll.clean}`
                );
            } else if (task.id === 'fix-failing-test') {
                const postTest = await headless.callTool('test', {
                    scheme: 'VSXcodeCheckMain',
                    destination: 'mac',
                    tests: ['VSXcodeCheckTests/KitTests/testShout'],
                });
                const poll = assertNoRepoPollution(wsDir, ['Kit/Kit.swift']);
                report(
                    postTest.ok === true && postTest.status === 'passed' && postTest.passed >= 1 && postTest.failed === 0 && poll.clean,
                    `${task.id} with-vsxcode MCP test passes KitTests/testShout (destination: mac) with zero repo pollution`,
                    `status=${postTest.status}, passed=${postTest.passed}, clean=${poll.clean}`
                );
            } else if (task.id === 'add-local-package') {
                const projRes = await headless.callTool('project', {});
                const valRes = await headless.callTool('validate', {});
                const buildRes = await headless.callTool('build', { scheme: 'VSXcodeCheckMain', destination: 'mac' });
                const hasPkg = Boolean(projRes.ok && projRes.packages?.some((p) => p.name === 'ExtraHelperPackage' || p.path === 'ExtraHelperPackage'));
                const poll = assertNoRepoPollution(wsDir, [
                    'VSXcodeCheck.xcodeproj/project.xcproj',
                    'Main/UsesKit.swift',
                ]);
                report(
                    hasPkg && valRes.ok === true && buildRes.ok === true && buildRes.status === 'passed' && poll.clean,
                    `${task.id} with-vsxcode MCP project + validate + build (destination: mac) passes with zero repo pollution`,
                    `hasPkg=${hasPkg}, build=${buildRes.status}, clean=${poll.clean}`
                );
            }
        } finally {
            if (!keepTemp) {
                fs.rmSync(tmpRoot, { recursive: true, force: true });
            } else {
                console.log(`  kept temp dir: ${tmpRoot}`);
            }
        }
    }

    if (failures > 0) {
        console.log(`\n${failures} agent-tasks check failure(s).`);
        process.exit(1);
    }
    console.log('\nAgent-tasks check OK.');
}

async function runAgentMode(opts, tasks) {
    if (opts.out !== null) {
        const err = checkOutputPathOutsideRepo(opts.out);
        if (err) {
            console.error(`FAIL  ${err}`);
            process.exit(1);
        }
    }
    requireXcode27();

    const template = opts.agent.slice('cmd:'.length);
    const results = [];
    for (const task of tasks) {
        console.log(`running ${task.id} [mode=${opts.mode}]...`);
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `vsxcode-task-${task.id}-`));
        const wsDir = path.join(tmpRoot, 'workspace');
        const derivedDataDir = path.join(tmpRoot, 'DerivedData');
        const sourcePackagesDir = path.join(tmpRoot, 'SourcePackages');
        fs.mkdirSync(wsDir, { recursive: true });
        fs.mkdirSync(derivedDataDir, { recursive: true });
        fs.mkdirSync(sourcePackagesDir, { recursive: true });
        try {
            const state = task.setup(wsDir);
            initTempGitRepo(wsDir);

            const withVsxcode = opts.mode === 'with-vsxcode' ? await prepareWithVsxcodeEnv(tmpRoot) : undefined;
            const run = await runCommandAgent({
                template,
                wsDir,
                prompt: buildPromptForMode(task, opts.mode),
                derivedDataDir,
                sourcePackagesDir,
                extraEnv: withVsxcode?.extraEnv,
                timeoutMs: opts.timeoutSec * 1000,
            });
            let verification;
            try {
                verification = task.verify(wsDir, { derivedDataDir, sourcePackagesDir, state });
            } catch (error) {
                verification = {
                    passed: false,
                    projectFileValid: false,
                    failureReason: `verification error: ${error.message || String(error)}`,
                };
            }
            const failureReason = run.timedOut
                ? `agent timed out after ${opts.timeoutSec}s${verification.failureReason ? `; ${verification.failureReason}` : ''}`
                : verification.failureReason;
            const entry = {
                taskId: task.id,
                mode: opts.mode,
                agent: opts.agent,
                passed: !run.timedOut && verification.passed,
                durationMs: run.durationMs,
                agentExitCode: run.exitCode,
                timedOut: run.timedOut,
                tokens: run.tokens,
                projectFileValid: verification.projectFileValid,
                failureReason,
            };
            results.push(entry);
            console.log(`  ${entry.passed ? 'PASS' : 'FAIL'}  ${entry.taskId}  (${entry.durationMs}ms, projectFileValid=${entry.projectFileValid}${entry.failureReason ? `, ${entry.failureReason}` : ''})`);
        } finally {
            if (!opts.keepTemp) {
                if (opts.mode === 'with-vsxcode') {
                    cleanupWithVsxcodeHostTrees(wsDir);
                }
                fs.rmSync(tmpRoot, { recursive: true, force: true });
            } else {
                console.log(`  kept temp dir: ${tmpRoot}`);
            }
        }
    }

    const report = {
        schemaVersion: 1,
        generatedAt: new Date().toISOString(),
        mode: opts.mode,
        agent: opts.agent,
        timeoutSec: opts.timeoutSec,
        passedCount: results.filter((r) => r.passed).length,
        totalCount: results.length,
        results,
    };
    if (opts.out !== null) {
        const resolvedOut = realPath(opts.out);
        fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
        fs.writeFileSync(resolvedOut, JSON.stringify(report, null, 2) + '\n', 'utf8');
        console.log(`\nWrote report to ${resolvedOut}`);
    }
    console.log(`\nSummary: ${report.passedCount}/${report.totalCount} passed.`);
    if (report.passedCount !== report.totalCount) {
        process.exit(1);
    }
}

async function main() {
    let opts;
    try {
        opts = parseArgs(process.argv.slice(2));
    } catch (error) {
        console.error(`ERROR  ${error.message}`);
        process.exit(1);
    }
    if (opts.help) {
        console.log([
            'Usage: node scripts/agent-tasks-check.js [--verify] [--agent cmd:<template>] [--mode baseline|with-vsxcode] [--out <outside-repo.json>] [--timeout <sec>] [--task <id>] [--keep-temp]',
            '',
            'Placeholders expanded automatically (single-pass, shell single-quoted) in cmd:<template>:',
            '  {dir}          Temp git workspace root for the task',
            '  {prompt}       Task prompt',
            '  {derivedData}  Isolated temp DerivedData path outside the temp git repo',
            '',
            'Environment variables passed to cmd:<template>:',
            '  VSXCODE_TASK_DIR, VSXCODE_TASK_PROMPT, VSXCODE_DERIVED_DATA_PATH, VSXCODE_SOURCE_PACKAGES_PATH',
            '  In --mode with-vsxcode (zero repo files written):',
            '  VSXCODE_CLI_PATH, VSXCODE_BIN_PATH, VSXCODE_BIN_DIR (prepended to PATH), VSXCODE_SOCKETS_DIR, VSXCODE_FORMAT_DIR',
            '',
            'IMPORTANT: Leave {dir}, {prompt}, and {derivedData} UNQUOTED in cmd:<template>.',
            'The harness single-quotes them automatically; wrapping {prompt} in double quotes lets',
            'backticks and $VARS inside prompts execute in /bin/sh. Quoted placeholders are rejected.',
        ].join('\n'));
        process.exit(0);
    }
    let tasks;
    try {
        tasks = selectTasks(opts.taskIds);
    } catch (error) {
        console.error(`ERROR  ${error.message}`);
        process.exit(1);
    }
    if (opts.verify) {
        await runVerifyMode(tasks, opts.keepTemp);
    } else {
        await runAgentMode(opts, tasks);
    }
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
