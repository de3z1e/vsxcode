// Pure-Node swift-format binary discovery (zero vscode imports).
import { execFile as execFileCallback } from 'child_process';
import * as fs from 'fs';
import { promisify } from 'util';

const execFile = promisify(execFileCallback);

export async function findSwiftFormatBinary(customPath: string): Promise<string | null> {
    if (customPath) {
        try {
            await fs.promises.access(customPath, fs.constants.X_OK);
            return customPath;
        } catch {
            return null;
        }
    }

    // xcrun (ships with Swift toolchain)
    try {
        const { stdout } = await execFile('xcrun', ['--find', 'swift-format'], { encoding: 'utf8', timeout: 5000 });
        const resolved = stdout.trim();
        if (resolved) {
            await fs.promises.access(resolved, fs.constants.X_OK);
            return resolved;
        }
    } catch { /* not found via xcrun */ }

    const candidates = [
        '/opt/homebrew/bin/swift-format',
        '/usr/local/bin/swift-format',
    ];
    for (const candidate of candidates) {
        try {
            await fs.promises.access(candidate, fs.constants.X_OK);
            return candidate;
        } catch { /* try next */ }
    }

    try {
        const { stdout } = await execFile('which', ['swift-format'], { encoding: 'utf8' });
        const resolved = stdout.trim();
        if (resolved) { return resolved; }
    } catch { /* not in PATH */ }

    return null;
}
