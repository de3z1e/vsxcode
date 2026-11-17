import { promisify } from 'util';
import { execFile as execFileCallback } from 'child_process';
import type { ExecFileOptionsWithStringEncoding } from 'child_process';
import { promises as fsp } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { isXcodeFirstLaunchComplete } from './version';

const execFile = promisify(execFileCallback) as (
    file: string,
    args?: ReadonlyArray<string>,
    options?: ExecFileOptionsWithStringEncoding
) => Promise<{ stdout: string; stderr: string }>;

export interface SimulatorDevice {
    name: string;
    udid: string;
    state: string;
    runtime: string;
}

export interface PhysicalDevice {
    name: string;
    udid: string;
    deviceIdentifier: string;
    osVersion: string;
    connectionType: string;
    productType: string;
    osBuildVersion: string;
}

export interface MacDestination {
    name: string; // ComputerName, e.g. "My MacBook Pro"
    arch: string; // arm64 | x86_64
}

interface SimctlDevice {
    name: string;
    udid: string;
    state: string;
    isAvailable: boolean;
}

interface SimctlOutput {
    devices: Record<string, SimctlDevice[]>;
}

export async function listAvailableSimulators(): Promise<SimulatorDevice[]> {
    // simctl blocks indefinitely until Xcode first-launch completes — gate rather than hang.
    if (!(await isXcodeFirstLaunchComplete())) { return []; }
    try {
        const { stdout } = await execFile(
            'xcrun',
            ['simctl', 'list', 'devices', 'available', '-j'],
            { encoding: 'utf8' }
        );
        const parsed: SimctlOutput = JSON.parse(stdout);
        const devices: SimulatorDevice[] = [];

        for (const [runtime, deviceList] of Object.entries(parsed.devices)) {
            for (const device of deviceList) {
                if (device.isAvailable) {
                    devices.push({
                        name: device.name,
                        udid: device.udid,
                        state: device.state,
                        runtime
                    });
                }
            }
        }

        return devices
            .filter((d) => d.runtime.includes('iOS') || d.runtime.includes('iphone'))
            .sort((a, b) => {
                const aBooted = a.state === 'Booted' ? 0 : 1;
                const bBooted = b.state === 'Booted' ? 0 : 1;
                if (aBooted !== bBooted) { return aBooted - bBooted; }
                const parseVersion = (runtime: string): number[] => {
                    const match = runtime.match(/(\d+)-(\d+)(?:-(\d+))?$/);
                    return match ? [Number(match[1]), Number(match[2]), Number(match[3] || 0)] : [0, 0, 0];
                };
                const aVer = parseVersion(a.runtime);
                const bVer = parseVersion(b.runtime);
                for (let i = 0; i < 3; i++) {
                    if (bVer[i] !== aVer[i]) { return bVer[i] - aVer[i]; }
                }
                return 0;
            });
    } catch {
        return [];
    }
}

/**
 * Describe the host Mac as a run/debug destination ("My Mac"). Returns null on
 * non-macOS hosts. The arch is display-only; Debug builds compile native-arch
 * via ONLY_ACTIVE_ARCH, so it is not pinned into the xcodebuild destination.
 */
export async function getMyMacDestination(): Promise<MacDestination | null> {
    if (process.platform !== 'darwin') {
        return null;
    }
    try {
        const [nameResult, archResult] = await Promise.all([
            execFile('scutil', ['--get', 'ComputerName'], { encoding: 'utf8' }),
            execFile('uname', ['-m'], { encoding: 'utf8' }),
        ]);
        return {
            name: nameResult.stdout.trim() || 'My Mac',
            arch: archResult.stdout.trim() || 'arm64',
        };
    } catch {
        return { name: 'My Mac', arch: 'arm64' };
    }
}

export async function devicectlInstall(deviceId: string, appPath: string): Promise<void> {
    await execFile(
        'xcrun',
        ['devicectl', 'device', 'install', 'app', '--device', deviceId, appPath],
        { encoding: 'utf8' }
    );
}

export async function devicectlTerminate(deviceId: string, pid: number): Promise<void> {
    try {
        await execFile(
            'xcrun',
            ['devicectl', 'device', 'process', 'terminate', '--device', deviceId, '--pid', String(pid)],
            { encoding: 'utf8' }
        );
    } catch {
        // Best-effort: app may already have exited
    }
}

export async function checkDeviceReady(deviceId: string): Promise<{ ready: boolean; message?: string }> {
    try {
        const { stdout, stderr } = await execFile(
            'xcrun',
            ['lldb', '--batch', '-o', 'platform select remote-ios', '-o', `device select ${deviceId}`, '-o', 'quit'],
            { encoding: 'utf8' }
        );
        const output = stdout + stderr;
        if (output.includes('needs to be unlocked')) {
            return { ready: false, message: 'Device needs to be unlocked.' };
        }
        return { ready: true };
    } catch (error) {
        const message = String((error as { stderr?: string }).stderr || error);
        if (message.includes('needs to be unlocked')) {
            return { ready: false, message: 'Device needs to be unlocked.' };
        }
        // Other errors — let the debug session handle them
        return { ready: true };
    }
}

type Json = Record<string, unknown>;

/** A JSON object, or an empty one for anything else, so nested reads never throw. */
function record(value: unknown): Json {
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Json : {};
}

function text(value: unknown): string {
    return typeof value === 'string' ? value : '';
}

/** devicectl's JSON document version; 5 (Xcode 27's CoreDevice) moved every device field under `properties`. */
const PROPERTIES_JSON_VERSION = 5;

/** The physical iOS devices a devicectl `list devices` document describes; pre-v5 documents fall back to the keys v5 deprecates. */
export function parsePhysicalDevices(document: unknown): PhysicalDevice[] {
    const parsed = record(document);
    const jsonVersion = Number(record(parsed.info).jsonVersion) || 0;
    const entries = record(parsed.result).devices;
    const devices: PhysicalDevice[] = [];
    for (const entry of Array.isArray(entries) ? entries : []) {
        const device = record(entry);
        const properties = record(device.properties);
        const parsedDevice = jsonVersion >= PROPERTIES_JSON_VERSION && Object.keys(properties).length > 0
            ? physicalDeviceFromProperties(device, properties)
            : physicalDeviceFromLegacyKeys(device);
        if (parsedDevice) {
            devices.push(parsedDevice);
        }
    }
    return devices;
}

/**
 * Reachable iOS hardware: paired with a transport (a paired device with no transport can't be
 * built to). CoreDevice lists simulators too (`reality: "simulated"`, in both the new and the
 * deprecated hardware block); simctl remains their source, and an entry with no `reality` is kept.
 */
function isReachablePhysicalIOS(hardware: Json, connection: Json): boolean {
    return hardware.platform === 'iOS'
        && connection.pairingState === 'paired'
        && text(connection.transportType).length > 0
        && hardware.reality !== 'simulated';
}

function physicalDeviceFromProperties(device: Json, properties: Json): PhysicalDevice | null {
    const hardware = record(properties.hardware);
    const connection = record(properties.connection);
    const software = record(properties.software);
    const state = record(properties.state);
    if (!isReachablePhysicalIOS(hardware, connection)) {
        return null;
    }
    const transportType = text(connection.transportType);
    return {
        name: text(state.name) || 'Unknown Device',
        udid: text(hardware.udid) || text(device.identifier),
        deviceIdentifier: text(device.identifier),
        osVersion: text(record(software.osVersionNumber).stringValue),
        connectionType: transportType,
        productType: text(hardware.productType),
        osBuildVersion: text(record(record(software.osBuildVersions).buildVersion).name),
    };
}

function physicalDeviceFromLegacyKeys(device: Json): PhysicalDevice | null {
    const hardware = record(device.hardwareProperties);
    const connection = record(device.connectionProperties);
    const deviceProperties = record(device.deviceProperties);
    if (!isReachablePhysicalIOS(hardware, connection)) {
        return null;
    }
    const transportType = text(connection.transportType);
    return {
        name: text(deviceProperties.name) || 'Unknown Device',
        udid: text(hardware.udid) || text(device.identifier),
        deviceIdentifier: text(device.identifier),
        osVersion: text(deviceProperties.osVersionNumber),
        connectionType: transportType,
        productType: text(hardware.productType),
        osBuildVersion: text(deviceProperties.osBuildUpdate),
    };
}

export async function listPhysicalDevices(): Promise<PhysicalDevice[]> {
    // devicectl also wedges until first-launch completes — same gate.
    if (!(await isXcodeFirstLaunchComplete())) { return []; }
    const tmpFile = path.join(os.tmpdir(), `sph-devices-${Date.now()}.json`);
    try {
        await execFile(
            'xcrun',
            ['devicectl', 'list', 'devices', '--json-output', tmpFile],
            { encoding: 'utf8' }
        );
        const content = await fsp.readFile(tmpFile, 'utf8');
        return parsePhysicalDevices(JSON.parse(content));
    } catch {
        return [];
    } finally {
        try { await fsp.unlink(tmpFile); } catch { /* ignore cleanup errors */ }
    }
}

/**
 * Whether a `devicectl device info ddiServices` document says the device's development services are usable: what a
 * build that names the device needs. A result without the metadata, an error and anything else read as no.
 */
export function parseDDIServicesUsable(document: unknown): boolean {
    return record(record(record(document).result).ddiMetadata).isUsable === true;
}

/** How long one answer about a device's services is used again before the device is asked anew. */
const DEVICE_SERVICES_ANSWER_MS = 5000;

/**
 * Asks a device whether its development services are usable, by the id devicectl takes (the CoreDevice identifier,
 * or the UDID). They stay usable when the device locks again; the listing's connection state says something else,
 * whether a tool is talking to the device. `--no-auto-mount-ddis` reads the state as it is: the default mounts or
 * updates the developer disk image first. Any failure reads as no. Ask only after the first-launch check, before
 * which devicectl hangs.
 */
async function queryDeviceServices(deviceId: string): Promise<boolean> {
    const tmpFile = path.join(os.tmpdir(), `sph-ddi-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
    try {
        await execFile(
            'xcrun',
            ['devicectl', 'device', 'info', 'ddiServices', '--device', deviceId, '--no-auto-mount-ddis', '--timeout', '15', '--json-output', tmpFile],
            { encoding: 'utf8', timeout: 20000 }
        );
        return parseDDIServicesUsable(JSON.parse(await fsp.readFile(tmpFile, 'utf8')));
    } catch {
        return false;
    } finally {
        try { await fsp.unlink(tmpFile); } catch { /* ignore cleanup errors */ }
    }
}

/**
 * The question above, asked once per device at a time: one under way is shared by every caller asking about that id,
 * and its answer serves that id for 5 s more, so a burst of requests asks the device once.
 */
export function createDeviceServicesQuestion(
    ask: (deviceId: string) => Promise<boolean> = queryDeviceServices,
    now: () => number = Date.now
): (deviceId: string) => Promise<boolean> {
    const asked = new Map<string, { answer: Promise<boolean>; answeredAt?: number }>();
    return (deviceId) => {
        const known = asked.get(deviceId);
        if (known && (known.answeredAt === undefined || now() - known.answeredAt < DEVICE_SERVICES_ANSWER_MS)) {
            return known.answer;
        }
        const entry: { answer: Promise<boolean>; answeredAt?: number } = { answer: Promise.resolve(false) };
        entry.answer = Promise.resolve().then(() => ask(deviceId)).then((usable) => usable === true, () => false).then((usable) => {
            entry.answeredAt = now();
            return usable;
        });
        asked.set(deviceId, entry);
        return entry.answer;
    };
}

export interface SimulatorAppProcess {
    pid: number;
    /** Raw ps STAT field, e.g. "Ts" (stopped) or "SXs" (traced). */
    stat: string;
}

/**
 * A simulator app is an ordinary host process, so matching by executable *name*
 * would also hit that app on any other booted simulator. Both forms below stay
 * device-scoped because simulator bundle paths embed the device UDID.
 */
export interface SimulatorAppQuery {
    udid: string;
    productName: string;
    /** Exact executable path when known — strictest match. */
    executablePath?: string;
}

function matchesSimulatorApp(command: string, query: SimulatorAppQuery): boolean {
    // Device scope gates every form, so no widening below can ever reach another
    // simulator. Bundle paths look like .../Devices/<udid>/data/.../<Product>.app.
    if (!command.includes(`/${query.udid}/`)) { return false; }
    if (query.executablePath
        && (command === query.executablePath || command.startsWith(`${query.executablePath} `))) {
        return true;
    }
    // Union rather than either/or: if get_app_container ever reported a path that
    // didn't match argv[0], an exclusive branch would silently burn the whole
    // timeout waiting for a match that can never arrive.
    // Locate the suffix rather than splitting on spaces — a product name may
    // contain them, and argv beyond argv[0] may follow.
    const suffix = `/${query.productName}.app/${query.productName}`;
    const at = command.indexOf(suffix);
    if (at < 0) { return false; }
    const after = at + suffix.length;
    return after === command.length || command[after] === ' ';
}

export async function listSimulatorAppProcesses(query: SimulatorAppQuery): Promise<SimulatorAppProcess[]> {
    let stdout: string;
    try {
        ({ stdout } = await execFile(
            'ps',
            ['-Ao', 'pid=,stat=,command='],
            { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
        ));
    } catch {
        return [];
    }
    const processes: SimulatorAppProcess[] = [];
    for (const line of stdout.split('\n')) {
        const match = /^\s*(\d+)\s+(\S+)\s+(.*)$/.exec(line);
        if (!match) { continue; }
        const [, pid, stat, command] = match;
        if (matchesSimulatorApp(command, query)) {
            processes.push({ pid: Number(pid), stat });
        }
    }
    return processes;
}

/**
 * Polling can only miss a process the caller didn't suspend — `simctl launch
 * --wait-for-debugger` holds it indefinitely. `excludePids` disambiguates a stopped
 * same-device orphan, which `simctl terminate` cannot reap (SIGTERM stays pending).
 */
export async function waitForNewSimulatorAppProcess(
    query: SimulatorAppQuery,
    excludePids: ReadonlySet<number>,
    options: { timeoutMs?: number; intervalMs?: number; signal?: AbortSignal } = {},
): Promise<SimulatorAppProcess | undefined> {
    const timeoutMs = options.timeoutMs ?? 60000;
    const intervalMs = options.intervalMs ?? 150;
    const deadline = Date.now() + timeoutMs;
    // Each poll forks a full `ps -A`; widen the gap so a cold boot that takes the
    // whole timeout costs ~70 of them rather than ~400. The sleep is abort-aware,
    // so a longer gap never delays cancellation.
    let delayMs = intervalMs;
    while (Date.now() < deadline) {
        if (options.signal?.aborted) { return undefined; }
        const candidates = (await listSimulatorAppProcesses(query))
            .filter((p) => !excludePids.has(p.pid));
        if (candidates.length > 0) {
            // A stopped process is the one waiting for us; prefer it if several match.
            return candidates.find((p) => p.stat.startsWith('T')) ?? candidates[0];
        }
        await sleepUntilAborted(delayMs, options.signal);
        delayMs = Math.min(delayMs * 1.5, 1000);
    }
    return undefined;
}

function sleepUntilAborted(ms: number, signal?: AbortSignal): Promise<void> {
    // An already-aborted signal never fires the event, so check before waiting.
    if (signal?.aborted) { return Promise.resolve(); }
    return new Promise<void>((resolve) => {
        const finish = () => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', finish);
            resolve();
        };
        const timer = setTimeout(finish, ms);
        signal?.addEventListener('abort', finish, { once: true });
    });
}
