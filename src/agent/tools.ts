// Pure-Node MCP tool definitions, JSON schemas, instructions, and shared agent contracts (zero vscode imports).
import type {
    AddFilesResult,
    ProjectInspectResult,
    ProjectOpErrorCode,
    ProjectSyncResult,
    ProjectValidateResult,
    SetBuildSettingResult,
    WhichTargetsResult
} from './projectOps';
import type {
    BuildDiagnostic,
    LatestRunsIndex,
    RunDestination,
    RunStatus,
    TestCaseRecord,
    TestFailureRecord
} from '../utils/runRecords';
import type { TestNode } from '../utils/testTree';

export const AGENT_TOOL_NAMES = [
    'status',
    'project',
    'diagnostics',
    'build',
    'test',
    'select',
    'which_targets',
    'add_files',
    'set_build_setting',
    'validate'
] as const;

export type AgentToolName = (typeof AGENT_TOOL_NAMES)[number];

const AGENT_TOOL_NAME_SET: ReadonlySet<string> = new Set(AGENT_TOOL_NAMES);

export function isAgentToolName(name: string): name is AgentToolName {
    return AGENT_TOOL_NAME_SET.has(name);
}

export interface McpToolAnnotations {
    title: string;
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint: boolean;
    openWorldHint: boolean;
}

export interface McpToolDefinition {
    name: AgentToolName;
    description: string;
    inputSchema: {
        type: 'object';
        properties: Record<string, unknown>;
        required?: readonly string[];
        additionalProperties: false;
    };
    annotations: McpToolAnnotations;
}

const DESTINATION_DESCRIPTION =
    'Optional build/run destination: "mac" (or "My Mac"), "simulator", "device", a simulator/device UDID, or a simulator/device display name (e.g. "iPhone 17 Pro").';

export const MCP_TOOLS: readonly McpToolDefinition[] = [
    {
        name: 'status',
        description:
            'Inspect active VSXcode session state: window vs. headless mode, workspace/project/format, selected scheme/target/configuration/destination, DerivedData & index paths, SourceKit-LSP readiness, swiftFormatConfigPath, and latest Runs/ summaries.',
        inputSchema: {
            type: 'object',
            properties: {
                projectFile: {
                    type: 'string',
                    description: 'Optional workspace-relative .xcodeproj path when a workspace contains multiple projects.'
                }
            },
            additionalProperties: false
        },
        annotations: {
            title: 'VSXcode Status',
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false
        }
    },
    {
        name: 'project',
        description:
            'Inspect Xcode project structure (.pbxproj or .xcproj): native targets, folders, synchronized folders, local/remote Swift packages, test targets, schemes, configurations, and evaluated build settings.',
        inputSchema: {
            type: 'object',
            properties: {
                projectFile: { type: 'string', description: 'Optional workspace-relative .xcodeproj path.' },
                target: { type: 'string', description: 'Optional target name whose evaluated build settings should be returned.' },
                configuration: { type: 'string', description: 'Optional build configuration name (defaults to Debug or first project configuration).' },
                settingKeys: {
                    type: 'array',
                    items: { type: 'string' },
                    description: 'Optional list of build setting keys to evaluate via SettingScope.'
                }
            },
            additionalProperties: false
        },
        annotations: {
            title: 'Inspect Xcode Project',
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false
        }
    },
    {
        name: 'diagnostics',
        description:
            'Fast typecheck & compiler diagnostics for one or more workspace Swift files (warm SourceKit-LSP when VS Code is open, or warm-cache swiftc -frontend when headless), including related note chains and cross-target staleDependents warnings.',
        inputSchema: {
            type: 'object',
            properties: {
                files: {
                    type: 'array',
                    items: { type: 'string' },
                    minItems: 1,
                    description: 'One or more workspace-relative or absolute Swift file paths inside the workspace.'
                },
                projectFile: { type: 'string', description: 'Optional workspace-relative .xcodeproj path.' },
                scheme: { type: 'string', description: 'Optional scheme override (headless mode).' },
                configuration: { type: 'string', description: 'Optional build configuration override (headless mode).' },
                destination: { type: 'string', description: DESTINATION_DESCRIPTION },
                allowColdCache: {
                    type: 'boolean',
                    description:
                        'Headless mode only: when true and Index/<workspaceKey>/ModuleCache is cold, warms the implicit Swift module cache once (~10-25s) so subsequent checks run in ~40-120ms. Defaults to false.'
                }
            },
            required: ['files'],
            additionalProperties: false
        },
        annotations: {
            title: 'Swift File Diagnostics',
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false
        }
    },
    {
        name: 'build',
        description:
            'Build the Xcode project using VSXcode worktree-isolated DerivedData and write a structured BuildRunRecord under Runs/. Visible in VS Code Terminal when a window is open.',
        inputSchema: {
            type: 'object',
            properties: {
                projectFile: { type: 'string', description: 'Optional workspace-relative .xcodeproj path.' },
                scheme: { type: 'string', description: 'Optional scheme name override.' },
                target: { type: 'string', description: 'Optional target name override.' },
                configuration: { type: 'string', description: 'Optional configuration override (e.g. Debug, Release).' },
                destination: { type: 'string', description: DESTINATION_DESCRIPTION },
                forTesting: { type: 'boolean', description: 'When true, runs build-for-testing in Debug configuration.' },
                waitIfBusy: {
                    type: 'boolean',
                    description: 'Window mode: when false, fails immediately with BUSY if a build or test run is active (ignores long-lived run-and-debug consoles); defaults to true.'
                }
            },
            additionalProperties: false
        },
        annotations: {
            title: 'Build Xcode Project',
            readOnlyHint: false,
            destructiveHint: false,
            idempotentHint: false,
            openWorldHint: false
        }
    },
    {
        name: 'test',
        description:
            'List discovered tests (action: "list") or execute targeted XCTest/Swift Testing runs (action: "run") with -only-testing:/-skip-testing: filters, writing a structured TestRunRecord under Runs/.',
        inputSchema: {
            type: 'object',
            properties: {
                action: {
                    type: 'string',
                    enum: ['run', 'list'],
                    description: 'Whether to run tests ("run", default) or list discovered test targets/classes/methods ("list").'
                },
                targets: {
                    type: 'array',
                    items: { type: 'string' },
                    description: 'Optional test target names to include (-only-testing:).'
                },
                tests: {
                    type: 'array',
                    items: { type: 'string' },
                    description: 'Optional test identifiers to include (-only-testing:, e.g. "AppTests/MyTests/testFoo").'
                },
                exclude: {
                    type: 'array',
                    items: { type: 'string' },
                    description: 'Optional test target/class/method identifiers to skip (-skip-testing:).'
                },
                projectFile: { type: 'string', description: 'Optional workspace-relative .xcodeproj path.' },
                scheme: { type: 'string', description: 'Optional scheme name override.' },
                destination: { type: 'string', description: DESTINATION_DESCRIPTION }
            },
            additionalProperties: false
        },
        annotations: {
            title: 'List or Run Xcode Tests',
            readOnlyHint: false,
            destructiveHint: false,
            idempotentHint: false,
            openWorldHint: false
        }
    },
    {
        name: 'select',
        description:
            'Update the active scheme, build configuration, or run destination in an open VS Code window so the sidebar, SourceKit-LSP, and builds stay in sync.',
        inputSchema: {
            type: 'object',
            properties: {
                scheme: { type: 'string', description: 'Scheme name to select.' },
                configuration: { type: 'string', description: 'Build configuration name to select (e.g. Debug, Release).' },
                destination: { type: 'string', description: DESTINATION_DESCRIPTION },
                projectFile: { type: 'string', description: 'Optional workspace-relative .xcodeproj path.' }
            },
            additionalProperties: false
        },
        annotations: {
            title: 'Select Scheme / Destination',
            readOnlyHint: false,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false
        }
    },
    {
        name: 'which_targets',
        description:
            'Report which native Xcode targets compile the given workspace files, accounting for explicit build phases, synchronized folders, owner exclusions, lending exceptions, and target folders.',
        inputSchema: {
            type: 'object',
            properties: {
                paths: {
                    type: 'array',
                    items: { type: 'string' },
                    minItems: 1,
                    description: 'Workspace-relative or absolute paths to inspect.'
                },
                projectFile: { type: 'string', description: 'Optional workspace-relative .xcodeproj path.' }
            },
            required: ['paths'],
            additionalProperties: false
        },
        annotations: {
            title: 'Query File Target Membership',
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false
        }
    },
    {
        name: 'add_files',
        description:
            'Safely register existing .swift files or .xcdatamodeld bundles in project.pbxproj or project.xcproj with syntax pre-validation, skipping synchronized folders and already-registered files.',
        inputSchema: {
            type: 'object',
            properties: {
                paths: {
                    type: 'array',
                    items: { type: 'string' },
                    minItems: 1,
                    description: 'Existing workspace-relative or absolute .swift file or .xcdatamodeld bundle paths.'
                },
                target: {
                    type: 'string',
                    description: 'Optional explicit target name (required when a file lies outside every target folder).'
                },
                projectFile: { type: 'string', description: 'Optional workspace-relative .xcodeproj path.' }
            },
            required: ['paths'],
            additionalProperties: false
        },
        annotations: {
            title: 'Add Files to Xcode Project',
            readOnlyHint: false,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false
        }
    },
    {
        name: 'set_build_setting',
        description:
            'Safely set a plain build setting key on the project or a specific target across one or all configurations in project.pbxproj or project.xcproj, with signing/entitlements/sandbox protection and syntax pre-validation.',
        inputSchema: {
            type: 'object',
            properties: {
                key: {
                    type: 'string',
                    description: 'Plain Xcode build setting identifier (e.g. SWIFT_VERSION, OTHER_SWIFT_FLAGS).'
                },
                value: {
                    type: 'string',
                    description: 'New build setting value.'
                },
                target: {
                    type: 'string',
                    description: 'Optional target name; omit to update project-level build settings.'
                },
                configuration: {
                    type: 'string',
                    description: 'Optional configuration name (e.g. Debug); omit to update every configuration in scope.'
                },
                projectFile: { type: 'string', description: 'Optional workspace-relative .xcodeproj path.' }
            },
            required: ['key', 'value'],
            additionalProperties: false
        },
        annotations: {
            title: 'Set Xcode Build Setting',
            readOnlyHint: false,
            destructiveHint: true,
            idempotentHint: true,
            openWorldHint: false
        }
    },
    {
        name: 'validate',
        description:
            'Validate project.pbxproj or project.xcproj integrity with readProject + plutil/xcprojformatter (fast, offline) and optional xcodebuild -list verification.',
        inputSchema: {
            type: 'object',
            properties: {
                projectFile: { type: 'string', description: 'Optional workspace-relative .xcodeproj path.' },
                checkXcodebuild: {
                    type: 'boolean',
                    description: 'When true, also runs xcodebuild -list -json (slower; separates unresolved package warnings from unreadable project errors).'
                }
            },
            additionalProperties: false
        },
        annotations: {
            title: 'Validate Xcode Project',
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false
        }
    }
];

export const MCP_INSTRUCTIONS = [
    'VSXcode manages Xcode projects inside VS Code with worktree-isolated DerivedData and live SourceKit-LSP.',
    'Workflow rules:',
    '1. Call `status` first to learn the active scheme, destination, mode (window vs. headless), and `swiftFormatConfigPath`.',
    '2. Prefer `diagnostics` for the fast edit-check inner loop (~20-200ms in window mode). Always check `staleDependents`: if a changed target has downstream dependents, run `build` to verify cross-target API compatibility.',
    '3. Use `build` and `test` instead of running raw `xcodebuild` in the shell so DerivedData stays isolated per worktree, Runs/ records stay accurate, and Terminal/Testing UI stays coordinated.',
    '4. Never hand-edit `project.pbxproj` or `project.xcproj`. Use `which_targets`, `add_files`, `set_build_setting`, and `validate`.',
    '5. When formatting Swift code, use `swift-format` with `--configuration <swiftFormatConfigPath>` from `status` when present.',
    '6. If Apple `xcrun mcpbridge` is also configured, keep build, test, diagnostics, target selection, and project edits in VSXcode; use `xcrun mcpbridge` only for Xcode-exclusive capabilities (e.g. SwiftUI previews or Apple documentation search).'
].join('\n');

// ── Shared Tool & RPC Contracts ──────────────────────────────────────────────

export type AgentToolErrorCode =
    | ProjectOpErrorCode
    | 'UNKNOWN_TOOL'
    | 'INVALID_ARGUMENTS'
    | 'HEADLESS_UNSUPPORTED'
    | 'WORKSPACE_UNTRUSTED'
    | 'USER_DECLINED'
    | 'BUSY'
    | 'NO_DESTINATION'
    | 'DESTINATION_NOT_FOUND'
    | 'SCHEME_NOT_FOUND'
    | 'NO_TEST_TARGETS'
    | 'SOCKET_DISCONNECTED'
    | 'CANCELLED'
    | 'INTERNAL_ERROR';

export interface AgentToolErrorResult {
    ok: false;
    code: AgentToolErrorCode;
    error: string;
    mode?: 'window' | 'headless';
    [extra: string]: unknown;
}

export interface StatusResult {
    ok: true;
    mode: 'window' | 'headless';
    workspacePath: string;
    projectFile?: string;
    format?: 'pbxproj' | 'xcproj';
    scheme?: string;
    target?: string;
    configuration?: string;
    destination?: RunDestination;
    devBundleId?: boolean;
    derivedDataPath?: string;
    indexPath: string;
    moduleCacheWarm: boolean;
    languageServer?: {
        serving: boolean;
        targetCount: number;
        swiftVersion?: string;
        moduleCachePath?: string;
        productsRoot?: string;
    };
    xcodeVersion?: string;
    swiftVersion?: string;
    swiftFormatConfigPath: string | null;
    latestRuns?: LatestRunsIndex;
    projectError?: string;
    code?: AgentToolErrorCode;
}

export interface DiagnosticNoteEntry {
    file?: string;
    line?: number;
    message: string;
}

export interface FileDiagnosticEntry {
    severity: 'error' | 'warning' | 'note';
    line: number;
    column: number;
    message: string;
    notes: DiagnosticNoteEntry[];
}

export interface FileDiagnosticsReport {
    path: string;
    target: string | null;
    unsavedBuffer: boolean;
    diagnostics: FileDiagnosticEntry[];
    warning?: string;
}

export interface StaleDependentWarning {
    target: string;
    dependsOn: string;
    reason: string;
}

export type DiagnosticsResult =
    | {
        ok: true;
        engine: 'sourcekit-lsp' | 'swiftc-frontend';
        cacheState?: 'warm' | 'warmed' | 'cold';
        files: FileDiagnosticsReport[];
        staleDependents: StaleDependentWarning[];
        warnings: string[];
    }
    | AgentToolErrorResult;

export type BuildToolResult =
    | {
        ok: true;
        status: Exclude<RunStatus, 'running'>;
        action: 'build' | 'build-for-testing';
        scheme: string;
        target: string;
        configuration: string;
        destination: RunDestination;
        durationMs: number;
        exitCode: number;
        errorCount: number;
        warningCount: number;
        errors: BuildDiagnostic[];
        warnings: BuildDiagnostic[];
        recordPath: string;
        logPath: string;
    }
    | AgentToolErrorResult;

export type TestListResult =
    | {
        ok: true;
        source: 'sourcekit-lsp' | 'scan';
        targets: TestNode[];
        counts: { targets: number; classes: number; tests: number };
        warnings: string[];
    }
    | AgentToolErrorResult;

export type TestRunToolResult =
    | {
        ok: true;
        status: Exclude<RunStatus, 'running'>;
        passed: number;
        failed: number;
        skipped: number;
        failures: TestFailureRecord[];
        tests: TestCaseRecord[];
        buildErrors?: BuildDiagnostic[];
        buildWarnings?: BuildDiagnostic[];
        durationMs: number;
        exitCode: number;
        recordPath: string;
        logPath: string;
    }
    | AgentToolErrorResult;

export type SelectResult =
    | {
        ok: true;
        scheme: string;
        target: string;
        configuration: string;
        destination: RunDestination;
        projectFile: string;
    }
    | AgentToolErrorResult;

export type AgentToolResult =
    | StatusResult
    | ProjectInspectResult
    | DiagnosticsResult
    | BuildToolResult
    | TestListResult
    | TestRunToolResult
    | SelectResult
    | WhichTargetsResult
    | AddFilesResult
    | SetBuildSettingResult
    | ProjectValidateResult
    | AgentToolErrorResult;

export interface SyncRpcParams {
    projectFile?: string;
    pruneMissing?: boolean;
}

export interface AgentToolBackend {
    callTool(
        name: AgentToolName,
        args: Record<string, unknown>,
        signal?: AbortSignal
    ): Promise<AgentToolResult>;
    syncProject(
        params: SyncRpcParams,
        signal?: AbortSignal
    ): Promise<ProjectSyncResult | AgentToolErrorResult>;
}

export function toolError(
    code: AgentToolErrorCode,
    error: string,
    extra: Record<string, unknown> = {}
): AgentToolErrorResult {
    return { ok: false, code, error, ...extra };
}

export interface McpToolCallResponse {
    content: Array<{ type: 'text'; text: string }>;
    isError: boolean;
}

export function formatMcpToolResult(result: AgentToolResult): McpToolCallResponse {
    return {
        content: [{ type: 'text', text: JSON.stringify(result) }],
        isError: result.ok === false
    };
}
