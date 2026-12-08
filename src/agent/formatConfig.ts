// Pure-Node materialized swift-format config path & atomic writer (zero vscode, zero projectOps/schemes imports).
import * as fs from 'fs';
import { promises as fsp } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { workspaceKey } from '../utils/coreDataCodegen';

const FORMAT_SEGMENTS = ['Library', 'Developer', 'VSCode', 'Format'];

function canonicalWorkspacePath(workspacePath: string): string {
    const resolved = path.resolve(workspacePath);
    try {
        const real = fs.realpathSync.native ? fs.realpathSync.native(resolved) : fs.realpathSync(resolved);
        return process.platform === 'darwin' ? real.normalize('NFC') : real;
    } catch {
        return process.platform === 'darwin' ? resolved.normalize('NFC') : resolved;
    }
}

export function defaultFormatDir(override?: string): string {
    return override ?? process.env.VSXCODE_FORMAT_DIR ?? path.join(os.homedir(), ...FORMAT_SEGMENTS);
}

export function materializedFormatConfigPath(workspacePath: string, baseDir?: string): string {
    const canonical = canonicalWorkspacePath(workspacePath);
    return path.join(defaultFormatDir(baseDir), `${workspaceKey(canonical)}.json`);
}

export function resolveEffectiveFormatConfigPath(workspacePath: string, baseDir?: string): string | null {
    const canonical = canonicalWorkspacePath(workspacePath);
    const materialized = path.join(defaultFormatDir(baseDir), `${workspaceKey(canonical)}.json`);
    if (fs.existsSync(materialized)) {
        return materialized;
    }
    const workspaceLocal = path.join(canonical, '.vscode', '.swift-format');
    if (fs.existsSync(workspaceLocal)) {
        return workspaceLocal;
    }
    return null;
}

const writeChains = new Map<string, Promise<void>>();

export async function writeMaterializedFormatConfig(
    workspacePath: string,
    configJson: string,
    baseDir?: string
): Promise<string> {
    const targetPath = materializedFormatConfigPath(workspacePath, baseDir);
    const dir = path.dirname(targetPath);
    const payload = configJson.endsWith('\n') ? configJson : `${configJson}\n`;

    const previous = writeChains.get(targetPath) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => { release = resolve; });
    const tail = previous.then(() => next);
    writeChains.set(targetPath, tail);

    await previous;
    try {
        try {
            const existing = await fsp.readFile(targetPath, 'utf8');
            if (existing === payload) {
                return targetPath;
            }
        } catch {
            // File does not exist yet or is unreadable; write fresh.
        }

        await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
        try { await fsp.chmod(dir, 0o700); } catch { /* ignore */ }
        const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
        try {
            await fsp.writeFile(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
            try { await fsp.chmod(tmpPath, 0o600); } catch { /* ignore */ }
            await fsp.rename(tmpPath, targetPath);
        } catch (error) {
            await fsp.unlink(tmpPath).catch(() => {});
            throw error;
        }
        return targetPath;
    } finally {
        release();
        if (writeChains.get(targetPath) === tail) {
            writeChains.delete(targetPath);
        }
    }
}
