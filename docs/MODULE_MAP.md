# Module Map

```
src/
├── extension.ts                 — Main orchestrator, command registration, workflows, Copilot MCP server provider
│                                  (lean non-Xcode activation), Cursor MCP lifecycle, workspace Unix-socket bridge,
│                                  launcher shim refresh, and Connect AI Agent command
├── agent/
│   ├── connectAgent.ts          — Connect AI Agent QuickPick UX (`showConnectAgentPicker`): Copilot/Cursor status,
│   │                              one-click Claude Code (`--scope local`) & Codex CLI setup, user-level hook &
│   │                              `~/.cursor/mcp.json` snippet copy, async read-only `xcrun mcp-server status` probe,
│   │                              and workspace-trust gating (writes zero repo files)
│   ├── connectAgentCommands.ts  — Pure-Node Connect Agent command/snippet builders (`buildClaudeCodeSetup`,
│   │                              `buildCodexSetup`, `buildCursorMcpJsonSnippet`, `buildClaudeHookCommand`/Snippet,
│   │                              `buildCheckCliCommand`), `findAgentCliBinary`, and `parseXcodeMcpStatus` (no vscode
│   │                              import)
│   ├── cursorMcp.ts             — Proxy-resistant `getCursorMcpApi` feature detection and per-window
│   │                              `startCursorMcpRegistration` lifecycle (`ready`, `isRegistered`, idempotent
│   │                              `dispose`) (no vscode import)
│   ├── formatConfig.ts          — Atomic serialized materialization and lookup of effective `swift-format` JSON under
│   │                              `~/Library/Developer/VSCode/Format/<workspaceKey>.json` (no vscode import)
│   ├── headlessCore.ts          — Pure-Node implementation of all 10 VSXcode MCP tools plus `vsxcode/sync`
│   │                              (`createHeadlessBackend`): `swiftc -typecheck` diagnostics with module-cache warmth
│   │                              and `staleDependents`, isolated `xcodebuild` builds/tests with `Runs/` records,
│   │                              project ops, and `HEADLESS_UNSUPPORTED` for `select` (no vscode import)
│   ├── launcher.ts              — Upgrade-proof POSIX shell launcher shim (`ensureLauncherShim`, `buildLauncherScript`,
│   │                              `posixSingleQuote`, `defaultLauncherPath`) at `~/Library/Developer/VSCode/bin/vsxcode`
│   │                              checking Node >=22 with `ELECTRON_RUN_AS_NODE=1` fallback (no vscode import)
│   ├── lspDiagnostics.ts        — Per-file serialized live SourceKit-LSP `didOpen`/`diagnostic`/`didClose` pull helper
│   │                              (`runLspDiagnostics`) preserving user-open documents (no vscode import)
│   ├── mcpProtocol.ts           — Zero-dependency NDJSON MCP stdio server (`startMcpStdioServer`, JSON-RPC 2.0,
│   │                              protocol `2025-03-26` / `2024-11-05`, `notifications/cancelled`) (no vscode import)
│   ├── projectOps.ts            — Safe dual-format project operations (`inspectProject`, `whichTargets`,
│   │                              `addProjectFiles`, `syncProjectFiles`, `setProjectBuildSetting`, `validateProject`),
│   │                              symlink-safe containment, sensitive-key blocklist, and pre-validation before write
│   │                              (no vscode import)
│   ├── socketBridge.ts          — Workspace-routed Unix domain socket bridge (`startWorkspaceSocketServer`,
│   │                              `createSocketToolClient`, `createRoutedToolBackend`, `findLiveSocketForWorkspace`)
│   │                              pairing `<104`-byte temp socket paths with `~/Library/Developer/VSCode/Sockets/`
│   │                              discovery JSON, stale-PID cleanup, and pre-request headless fallback (no vscode import)
│   ├── tools.ts                 — Canonical 10-tool MCP definitions (`MCP_TOOLS`, `AGENT_TOOL_NAMES`), TypeScript
│   │                              contracts, `formatMcpToolResult`, and shared `toolError` helper (no vscode import)
│   └── windowBridge.ts          — Live VS Code window tool backend (`createWindowToolBackend`): strict `isTrusted`
│                                  enforcement, sensitive build-setting modal confirmation, live SourceKit-LSP
│                                  diagnostics with headless fallback, visible build/test delegation, and selection
│                                  persistence (no vscode import)
├── cli/
│   └── vsxcodeCli.ts            — Standalone headless/routed `vsxcode` CLI (`mcp`, `sync`, `check` with `--format`,
│                                  `--lint`, `--build`, `--allow-cold-cache`, NFC/NFD-safe git `-z -uall` discovery,
│                                  live socket routing, and `SIGINT`/`SIGTERM` cancellation) (no vscode import)
├── types/
│   ├── interfaces.ts            — All TS interfaces (NativeTarget, BuildSettings, TargetOutput, BuildTaskConfig, etc.)
│   ├── constants.ts             — Platform mappings, IMPLICIT_FRAMEWORKS, SWIFT_VERSION_MAP,
│   │                              resource extensions, SPM source/exclude/resource constants
│   └── swiftSettingFlags.ts     — Xcode build setting → compiler flag table transcribed from
│                                  Swift.xcspec; per-row value map, resolved default, language-mode
│                                  gate, approachable-concurrency umbrella flag, ignore list
├── parsers/
│   ├── base.ts                  — parseListValue (a plist list's items, or a string split as Xcode's editor
│   │                              writes it)
│   ├── buildSettings.ts         — XCBuildConfiguration settings from the project index: typed fields plus every
│   │                              string or list setting in `raw` (keys in code-point order, values as plutil
│   │                              unquotes them), configuration lists, project/target settings, targetPlatforms,
│   │                              mergeWithInherited;
│   │                              settingsFromRaw (the typed fields rebuilt from a `raw` whose values were evaluated);
│   │                              LIST_SETTINGS (the list settings whose string form is split into words too);
│   │                              projectConfigurationNames (the project's build configurations, which the sidebar offers)
│   ├── schemes.ts               — the project's and a local package's scheme files and test plans (the shared ones
│   │                              and the user's own):
│   │                              which targets they name; xcodebuild's listing of a scheme's targets read; which
│   │                              paths make what the schemes list be asked anew (no vscode import)
│   ├── projectIndex.ts          — object index of a pbxproj read through plutil, or of a JSON project.xcproj lowered
│   │                              by xcprojIndex.ts (`format` says which; memoized per contents); definition
│   │                              order and text locators (locateObject, locateList, locateDictionary,
│   │                              locateKey, locateDictionaryKey) from a one-pass tokenizer over the text; displayName,
│   │                              buildFilesFor, phasesOf, targetOfPhase, phaseFileNames; element paths: parentOf, ownersOf,
│   │                              resolvedPath (Xcode's source trees), baseFolder, groupForFolder,
│   │                              folderSpellings (which path components name which folder); typed value helpers
│   ├── targets.ts               — targets, target dependencies and build phase IDs read from the project index;
│   │                              isTestTarget
│   ├── packages.ts              — XCRemote/XCLocalSwiftPackageReference and product dependencies from the project
│   │                              index; a package's name from its repository URL or relative path;
│   │                              findLocalPackageFolders (the folders the project lists that hold a manifest,
│   │                              with the library products read from the manifest's text)
│   ├── frameworks.ts            — PBXFrameworksBuildPhase file names from the project index, framework name extraction
│   ├── resources.ts             — PBXResourcesBuildPhase file names from the project index, resource type
│   │                              classification, scanForUnhandledFiles (filesystem scan for SPM compatibility)
│   ├── groups.ts                — PBXGroup hierarchy from the project index; group folders (buildGroupDirectories,
│   │                              from resolvedPath); name-segment path-to-group matching, which decides which
│   │                              targets sync
│   ├── project.ts               — project-level fields from the index: default localization, highest Swift
│   │                              version, deployment targets; synchronized-folder exclusions by target
│   ├── versionGroups.ts         — XCVersionGroups (.xcdatamodeld bundles) from the project index: children,
│   │                              currentVersion, entry offsets; the section marker text the writers keep
│   ├── settingScope.ts          — a target's build settings as Xcode evaluates them: `$(NAME)` and `${NAME}`
│   │                              followed through the names Xcode sets itself, the settings given on xcodebuild's
│   │                              command line, the target's settings, then the project's, with `c99extidentifier`;
│   │                              nested references, `$()`, an unclosed reference (referenceEnd), and a scalar's
│   │                              `$(inherited)` as the next level's value (scalar); a list's words as Xcode splits
│   │                              them (splitWords, expandWord, listWords: quotes, backslashes, nested and plain
│   │                              referenced settings' own words and `$(inherited)`); used by the build graph, the
│   │                              manifest's settings and the product name (no vscode import)
│   ├── xcprojIndex.ts           — lowers a JSON project file into the PBX objects Xcode's own conversion to pbxproj
│   │                              gives: isa names, fields and orders VSXcode reads, stable synthetic ids, each
│   │                              object's JSON pointer; or the reason Xcode would refuse the file; isXcprojText,
│   │                              describeXcprojProblem; the rules the JSON writer shares (elementNaming, childKey,
│   │                              syntheticId, readReference, resolveReference, encodeReference, readPath,
│   │                              formatPath) (no vscode import)
│   └── xcprojText.ts            — position-aware reader for the JSON project file (project.xcproj): Xcode's JSON5
│                                  dialect as xcprojformatter accepts and rejects it, first-wins duplicate keys,
│                                  offsets for every value and key; nodeAt, valueOf, duplicateKeys (no vscode import)
├── generators/
│   ├── targetFiles.ts           — each target's Swift files in Package.swift: who keeps a file several targets hold,
│   │                              whether today's folder rule gives SwiftPM exactly a target's files, and the folder,
│   │                              sources and exclusions of an entry that follows the project's real files (no vscode
│   │                              import)
│   ├── packageSwift.ts          — Main Package.swift builder (platforms, products, deps, targets)
│   ├── swiftSettings.ts         — generateTargetSettings: a target's Swift and C settings for the manifest from
│   │                              its build settings as Xcode evaluates them (language mode, .define(),
│   │                              .unsafeFlags(), the flag-table translation; definitions with a value and header
│   │                              search paths as C settings), only entries SwiftPM accepts; effectiveSwiftMajor;
│   │                              swiftFlagModel, the same flags as plain values (language version, conditions,
│   │                              other flags, table flag groups), which the manifest entries and the build
│   │                              graph's arguments are both rendered from
│   ├── linkerSettings.ts        — .linkedFramework() from linked frameworks
│   ├── resources.ts             — Resource entry formatting (.process/.copy)
│   └── buildTasks.ts            — xcodebuild shell commands (build, build-install, run-and-debug, optional
│                                  `derivedDataPath` override), every value one single-quoted word (shellQuoted), the
│                                  built app's absolute path among them
│                                  (appBundleShellWord), Build & Run's simulator install (simulatorInstallCommandLine),
│                                  the argv of the single xcrun commands run without a shell (simctlUninstallArgs,
│                                  devicectlUninstallArgs, simctlTerminateArgs), lldb's quoting of a process name
│                                  (lldbQuoted), the Testing view's runs
│                                  (testingViewCommandLine: every value a single-quoted word, a raw identifier's
│                                  backticks kept), and the editor's build: one shape for a simulator, a generic iOS
│                                  device and the Mac, unsigned, into the workspace's own folder, each argument quoted
│                                  for the shell
├── writers/
│   ├── projectEdit.ts           — the edit operations the syncs and the setting commands use, routed by format to
│   │                              pbxproj.ts or xcproj.ts; beginChange/endChange around one logical change;
│   │                              projectEditText (what to write) and editDeclined; the Core Data writers (null
│   │                              for a JSON decline, its reason to the given log) and updateBuildSetting (a JSON
│   │                              decline returns the input and goes to onDecline) (no vscode import)
│   ├── xcproj.ts                — JSON project file edits as splices in Xcode's printer layout: the same eight
│   │                              operations as pbxproj.ts, references into the file tree re-encoded when a
│   │                              path changes, input ids kept as handles, new handles never an input id; an
│   │                              unsafe edit declines and undoes its whole change; a read-back gate; Core Data
│   │                              models (add, refresh versions, move, remove) and build settings (one plain
│   │                              key when every configuration agrees, else one [config=…] key each) (no vscode
│   │                              import)
│   └── pbxproj.ts               — pbxproj edits located by id through the project index: add/remove
│                                  PBXBuildFile, PBXFileReference, PBXGroup children, PBXSourcesBuildPhase
│                                  entries and XCVersionGroups, in id order within section markers, in a new
│                                  section in isa order, or before `objects` closes; single-line lists by
│                                  token; tokenized `updateBuildSetting` (`locateDictionaryKey`, OpenStep
│                                  `formatPbxValue`, index-sliced insertion); a session (beginProjectEdit) that batches
│                                  addSwiftFile, removeSwiftFile, renameSwiftFile and rehomeSwiftFile (path, name and
│                                  the comments that show it), setFileReferencePath, setElementPaths (many elements'
│                                  paths in one pass), moveElement and addGroupPath on one read; ID generation
├── sync/
│   ├── pbxprojSync.ts           — Shared sync infrastructure: target-directory mapping, the project's
│   │                              synchronized folders (no sync adds there), on-disk path form
│   │                              (canonicalPath), serialized write queue, Swift batch
│   │                              scheduler with its path and folder filters, per-path debouncer (Core Data),
│   │                              bundle-aware directory walker (no vscode import)
│   ├── swiftFileSyncCore.ts     — Pure-Node Swift file reconciliation engine (`reconcileSwiftFiles`, `settleGone`,
│   │                              `removeMissingSwiftEntries`, rename/move/case repair, optional `projectFile`) shared
│   │                              by editor watchers and headless MCP/CLI sync (no vscode import)
│   ├── swiftFileSync.ts         — FileSystemWatchers for *.swift and for folders feeding batches decided by
│   │                              resolved path, re-exporting `swiftFileSyncCore.ts` for reconciliation: folder
│   │                              renames and moves rewriting every path that spells the folder, file renames and
│   │                              moves paired by VS Code's rename event or identity (dev + ino), adds, same-name
│   │                              re-homes, removals, letter-case fixes, group creation; edits go through
│   │                              writers/projectEdit.ts, each logical change in inChange, whose bookkeeping, logs
│   │                              and counts follow only when it landed
│   ├── dataModelSyncCore.ts     — Pure-Node Core Data `.xcdatamodeld` reconciliation engine (`reconcileDataModels`,
│   │                              `readDataModelBundle`, optional `projectFile` and `pruneMissing`) shared by editor
│   │                              watchers and headless MCP/CLI sync (no vscode import)
│   └── dataModelSync.ts         — FileSystemWatcher for *.xcdatamodeld directory bundles re-exporting
│                                  `dataModelSyncCore.ts`, reads .xccurrentversion, orchestrates the five project-file
│                                  structures; edits go through writers/projectEdit.ts, a JSON decline logged and
│                                  never counted
├── buildServer/
│   ├── buildGraph.ts            — what a build server answers for the project, from the project file alone: each
│                                  native target's module name, Swift sources, dependencies and Swift compiler
│                                  arguments for a destination, by Xcode's own rules (platform per target,
│                                  synchronized folders and their exceptions, evaluated setting values, test
│                                  and header search paths), and per target the Core Data model bundles Xcode
│                                  compiles, what momc is told, and the synchronized folders its files come from;
│                                  for a configuration, with the settings a build is given on its command line
│                                  (commandLineSettings); OPAQUE_FOLDER_EXTENSIONS; used by languageClient.ts (no
│                                  vscode import)
│   ├── server.ts                — the Build Server Protocol endpoint SourceKit-LSP asks for each file's target
│   │                              and arguments, answered from a model (project folder + build graph) its owner
│   │                              supplies: startBuildServer gives the folder for XDG_DATA_HOME (connection
│   │                              file and unix socket under the temp folder), update (buildTarget/didChange
│   │                              when the model differs), changed (the notice with the model unchanged) and
│   │                              dispose; a target of a dependency carries the `dependency` tag; started by
│   │                              languageClient.ts (no vscode import)
│   ├── prepare.ts               — the editor's builds: what a buildTarget/prepare request waits for (nothing
│   │                              while the output is current or when an earlier build left its stamp; a build
│   │                              that runs to its end, also across a build of the user's, when nothing is
│   │                              built yet), when a build is owed, the two second tries (`build` for a scheme
│   │                              refused for testing, once more without updating the packages), each try read
│   │                              on its own (REFUSALS, xcodebuild's refusals; the reader's nextTry), the stamp,
│   │                              the bound for builds that change the workspace themselves, the wait before
│   │                              the first build for the stored selection to be checked, and the command the
│   │                              output was built by;
│   │                              runBackgroundBuild (`zsh -f -c`: no startup files), which stops a build as a
│   │                              task is stopped (or with the
│   │                              signal its caller names), hands on what it prints and resolves once its
│   │                              process is gone; a failed build's first error
│   │                              lines of its last try in the log; unregisterApps, which takes what a Mac build
│   │                              registered out of the system's registry; a build's reader is told how the build
│   │                              ended, its last try's exit code, compiler run and refusal included, and
│   │                              `current` says that the output is current with no build running (no vscode
│   │                              import)
│   ├── sharedSources.ts         — a source file that several targets hold, listed under one of them in the
│   │                              model: a target the selected scheme builds before the others, then one a
│   │                              build has compiled, among those the selected target, else the first by
│   │                              name; the others keep it among their arguments (no vscode import)
│   ├── packageManifests.ts      — the manifests of the workspace's packages as targets of their own, not buildable:
│   │                              the tools-version line as SwiftPM reads it, the language mode, PackageDescription's
│   │                              minimum, SwiftPM's arguments for a manifest (no vscode import)
│   ├── packageSchemes.ts        — a local package's own schemes for a file of it that nothing serves: the package a
│   │                              file lies in, the candidates in order, what a build of one said (built, refused,
│   │                              failed, from its last try's outcome), the drops per file and the lines said once
│   │                              (no vscode import)
│   ├── frontScheme.ts           — which scheme the editor builds for the file in front: the selected one, or one
│   │                              that builds a target it does not, by xcodebuild's own listing of a scheme's
│   │                              targets, asked one at a time and kept until something that can change it
│   │                              changes; a listing made stale brings the next look once it has ended (another
│   │                              selected scheme stops it); the dwell (no vscode import)
│   ├── standInModules.ts        — the modules VSXcode asks the compiler for where the products folder holds none
│   │                              of a target: which targets a build tried and left without one, the look a
│   │                              prepare request brings (the asked targets' dependencies, dependencies first),
│   │                              when a module is made again (sources, arguments, the dependencies' modules),
│   │                              the emit as one whole-module job through a response file in a staging folder,
│   │                              which a stop ends for certain, never beside a build, and the removal once
│   │                              Xcode delivers its own; which of the model's targets that is done for (the
│   │                              project's, and the package targets built to the destination's folder), what a
│   │                              build's end takes from its blocks, and what a target imports of the packages
│   │                              (no vscode import)
│   └── xcodeArguments.ts        — Xcode's own compiler arguments, read from build output: the reader of the Swift
│                                  driver's blocks, the lean arguments kept of a line, the record per DerivedData
│                                  and workspace (read, written, stopped), the fingerprint of a translation,
│                                  applying a record to the build graph's targets (with the sources Xcode
│                                  generates for a target), the products folder a target is built for, and the
│                                  package targets a record holds, each with the products folder it was taken
│                                  from (no vscode import)
├── providers/
│   ├── taskProvider.ts          — vscode.TaskProvider for xcode-build task type (4 subtasks), which name
│   │                              VSXcode's own problem matcher (`$vsxcode-swiftc`, package.json); each build
│   │                              task's process is counted as the user's activity, and in in-memory mode
│   │                              starts once a build of the editor's is out of the way; a process that cannot
│   │                              start ends its task with 1, the reason shown, its activity ended; streams
│   │                              build, test, and simulator/device launch tasks into Run Records (`runRecords.ts`),
│   │                              using transient `.xcresult` bundles for builds, persistent `Logs/Test` `.xcresult`
│   │                              + cleaned-up temp `results.stream` for `Test` tasks, and entry-scoped
│   │                              `attachActiveLaunch()` handles + `onBeforeClose` stop coordination for `lldb-dap`
│   │                              app attach sessions, `runAgentBuild()` for live MCP builds (`waitIfBusy`, `AbortSignal`),
│   │                              and cancellation tracking
│   ├── debugConfigProvider.ts   — vscode.DebugConfigurationProvider for lldb-dap attach configs
│   ├── languageClient.ts        — the in-memory language support: the build graph of the selection handed to
│   │                              the build server, and
│   │                              VSXcode's own SourceKit-LSP client (vscode-languageclient) started against it:
│   │                              files under the workspace folder only, generated interfaces and macro
│   │                              expansions as vsxcode-sourcekit-lsp documents, no formatter; `status()` and
│   │                              `diagnostics()` for the live agent bridge; the refresh (the
│   │                              graph computed again and handed over when it differs), the disk events that
│   │                              start one, the Core Data classes of the graph's targets, the editor's
│   │                              builds (the coordinator's owner: the command and stamp of the selection,
│   │                              what counts as a change, the user's activity it listens to, the window's
│   │                              Xcode it hands the build, making open files look again after a build, and
│   │                              SourceKit-LSP prepare again when a catalog changed that Xcode generates
│   │                              sources from),
│   │                              Xcode's own arguments (a reader per build, the record in the editor's build
│   │                              folder laid over the graph, package checkouts served too), the modules made
│   │                              where Xcode's build delivered none (their folder first in the project
│   │                              targets' search paths, the look after each prepare request, what each build
│   │                              says), and a stop that ends the build's and the server's processes for certain,
│   │                              the client in whatever state the library holds it (endClient), its errors then
│   │                              logged without a popup; the client's own channel, handed over through a guard
│   │                              that drops writes once closed (guardedChannel); the library giving up told once
│   │                              (serverGone)
│   ├── sidebarProvider.ts       — vscode.TreeDataProvider for sidebar UI + autoConfigureBuildTasks
│   ├── swiftFormatProvider.ts   — DocumentFormattingEditProvider for swift-format (format-on-save,
│   │                              binary detection via `utils/swiftFormatBinary.ts`, config file management,
│   │                              lint mode, serialized `materializeEffectiveConfig()` + `getAgentFormatInfo()`)
│   ├── codeQualityWebviewProvider.ts — WebviewViewProvider for Code Format sidebar panel
│   │                              (swift-format config UI, rule toggles, Homebrew install)
│   └── testController.ts        — vscode.TestController ("Xcode Tests"): the Testing view's tree of target →
│                                  class or suite → test from SourceKit-LSP (in-memory mode, through the
│                                  language support's workspaceTests; Swift Testing with Xcode 27.2+) or from
│                                  the scan (package mode), discovered when asked and held during runs (invalidated
│                                  on `projectFile` switch); `listTests()` and `runTestsForAgent()` for the live
│                                  agent bridge; execution (its zsh lines from buildTasks' testingViewCommandLine), XCTest
│                                  console lines and the result stream's events read
│                                  through RunResults (and persisted via `runRecords.ts` across Run, Coverage,
│                                  and 2-phase Debug profiles), and xccov code coverage; each run is counted as
│                                  the user's activity from its build to its end
└── utils/
    ├── version.ts               — Swift/macOS version detection via xcrun, version comparison, cleanup(); the
    │                              first-launch check, one passed answer shared for a minute per selected Xcode
    ├── coreDataCodegen.ts       — momc --action generate runner; DerivedSources tree
    │                              (~/Library/Developer/VSCode/DerivedSources/<key>/) with
    │                              workspace keying + marker file (the workspace and the writing process; its time
    │                              is the tree's last use); staging-dir swap; generateCoreDataClasses, the
    │                              per-target loop both modes run; an output's inputs recorded in its manifest and
    │                              currentCoreDataSources, which tells whether an output still stands (no vscode
    │                              import)
    ├── languageMode.ts          — The mode a workspace's language support runs in, decided when its window
    │                              opens: package mode where the root holds a Package.swift with VSXcode's marker
    │                              line or the toolchain is unfit, else in-memory mode; rootManifest, the toolchain
    │                              probe (Swift 6.4 and a sourcekit-lsp to find), decideLanguageMode, and what users
    │                              read each mode called (FILE_BASED_SUPPORT, OWN_SERVER_SUPPORT); where the generated
    │                              package may be removed (generatedPackageRemovalBlocked) and the deletion of its
    │                              manifest once asked again (deleteGeneratedManifest) (no vscode import)
    ├── path.ts                  — Target path resolution (Sources/, Tests/, shared conventions)
    ├── projectFile.ts           — Which definition file an .xcodeproj holds (project.pbxproj or project.xcproj, or
    │                              why there is none to use: neither, or both, which Xcode refuses), resolved when
    │                              each job runs; the first bundle in a folder, and all of them (projectBundleNames);
    │                              writeProjectFile, which writes only
    │                              into the file that was read and never creates one (no vscode import)
    ├── swiftPMProject.ts        — SwiftPM-generated project choice: the files VSXcode changes in each mode,
    │                              collision-safe backups, per-project decision; "fully" given for the in-memory
    │                              mode's files is kept apart from the released one; whether SwiftPM generated a
    │                              bundle (generatedBySwiftPM) and the bundles in a folder a Swift package owns
    │                              (swiftPMOwnedProjects) (no vscode import)
    ├── xcodeToolchain.ts        — The selected Xcode (developer dir, version, simulator UI app) and the
    │                              simulator reveal: Device Hub's `devices://` URL handed to the selected
    │                              bundle on Xcode 27+, Simulator.app by path before; cached per developer
    │                              dir + version.plist mtime; whether xcodebuild has -prepareDeviceSupport,
    │                              probed lazily from `xcodebuild -help` (stderr) on the same key (no vscode import)
    ├── bundleId.ts              — Bundle id resolution (Info.plist, the project file), Dev Bundle ID suffix, installed
    │                              simulator apps via simctl (no shell); the ids builds produce for a PRODUCT_BUNDLE_IDENTIFIER
    │                              holding build-setting references, from xcodebuild -showBuildSettings -json; a
    │                              target's literal id in every configuration, which the leftover checks expect
    ├── destination.ts           — Destination type, the selection's build configuration (stored, else Debug; one the
    │                              project defines, whatever its name holds), workspace-isolated DerivedData paths
    │                              (`~/Library/Developer/VSCode/DerivedData/<workspaceKey>/<schemeFolder>` with optional
    │                              base-dir override, `/` / `%` /
    │                              `.` / `..` / empty encoded via `schemeFolderName` with inverse `decodeSchemeFolderName`,
    │                              `derivedDataWorkspacePath`), `isLegacyDerivedDataRoot` positive-evidence check for
    │                              pre-4.1.0 DerivedData roots, products folders per configuration, a workspace's index
    │                              folder (`~/Library/Developer/VSCode/Index/<key>`) and in it the editor's build folder,
    │                              its stamps and the record of what a Mac build registered; the destination the editor's
    │                              build names; xcodebuild's destination as plain words (never -sdk); where `Test` task
    │                              and Testing view `.xcresult` bundles go (`testResultBundlePath`, no vscode import)
    ├── workspaceTrees.ts        — removeUnusedWorkspaceTrees: the trees (Index, DerivedSources, DerivedData, Runs)
    │                              of workspaces no window has opened for 30 days, judged by their markers alone; the
    │                              `.gone` folders other passes left, by the pass's process in their name first
    │                              (no vscode import)
    ├── runRecords.ts            — structured per-workspace Run Records under `~/Library/Developer/VSCode/Runs/<workspaceKey>/`
    │                              (`schemaVersion: 1`, `<runId>.json`, 10 MB-capped `<runId>.log`, atomic `latest.json`
    │                              summary index with `byKind` and order-independent `lastFailure` clearing, immediate
    │                              mid-run `crashReason` flush, 20-run retention with `writerPid` liveness protection),
    │                              hybrid Swift 6.4 inline/cross-file note + `xcresulttool get build-results` diagnostic
    │                              parser (filtering XCTest assertion lines), transient `.xcresult` temp-dir boundary
    │                              helpers (`keepResultBundle` opt-out for persistent test bundles), shared
    │                              `resolveLaunchOutcome`, `createDapLaunchObserver` (macOS), and `createDapAttachObserver`
    │                              (Simulator/Device) (no vscode import)
    ├── failureContext.ts        — pure selector and Markdown formatter for `vsxcode.copyFailureContext`: picks the most
    │                              actionable run from `latest.json` (`selectRunForContext`, `readSelectedRunForContext`,
    │                              including paused-at-crash launches) and formats bounded 8 KB UTF-8 failure/latest-run
    │                              context across build, test (including compile-failing `buildErrors`), and launch
    │                              (including `- Crash:` lines) without splitting UTF-8 characters or leaving unclosed code
    │                              fences (no vscode import)
    ├── debugStops.ts            — lldb-dap `stopped` classification for the attach tracker and crash detection: launch
    │                              artifacts (SIGSTOP, negative-id breakpoints, no reason) are resumed; breakpoint, step,
    │                              pause (told apart from the launch SIGSTOP by the client's last request), exception and
    │                              unknown stops stay; `crashStopDescription` extracts exception and Swift runtime/sanitizer
    │                              trap reasons while excluding user breakpoints, SIGSTOP, and Main Thread Checker (no
    │                              vscode import)
    ├── deviceSupport.ts         — Xcode's device-symbols folders (`~/Library/Developer/Xcode/iOS DeviceSupport/
    │                              <productType> <osVersion> (<build>)`): the folder name and the Symbols lookup
    │                              in both layouts, flat (Xcode 26 and earlier) and per-architecture (Xcode 27);
    │                              preparing a missing folder with `xcodebuild -prepareDeviceSupport -destination
    │                              platform=iOS,id=<id>` (spawned detached, abortable, settled on the exit code)
    │                              and the parser of its one-line progress output (no vscode import)
    ├── agentGuide.ts            — The sidebar's agent prompt: the raw GitHub link to `docs/AGENT_README.md` at
    │                              the installed version's tag `v<version>`, and the one-line prompt around it
    │                              that names the selected project and scheme (no vscode import)
    ├── productName.ts           — The name Xcode gives a target's product (`<name>.app`, the executable): the
    │                              `PRODUCT_NAME` setting as Xcode evaluates it, not the target's `productName`
    │                              field, which is only the guess for a value that can't be evaluated, and the
    │                              target's name where the field holds a reference (productNameGuess) (no vscode
    │                              import)
    ├── c99Identifier.ts         — Xcode's `c99extidentifier` operator, which makes a module name of a product
    │                              name: NFC, then `_` for every character outside ASCII letters, digits, `_` and
    │                              the C99 table extracted from Xcode, and for a digit in first place (no vscode
    │                              import)
    ├── testTree.ts              — The Testing view's tree as plain nodes with their kinds: from SourceKit-LSP's
    │                              workspace/tests answer (placed by the files each test target holds; Swift
    │                              Testing's suites, nested ones included, on request), from the scan of a test
    │                              target's folder (`scanTestFiles`, `scanTestSources` for explicit/sync targets), the
    │                              item an XCTest console line names, and DiscoveryQueue, when a discovery runs (no
    │                              vscode import)
    ├── testResultStream.ts      — A test run's result stream (-resultStreamPath): ResultStreamReader, from bytes
    │                              cut anywhere to started, finished (argument, iteration) and issue events; the
    │                              XCTest console line parser; and RunResults, the run's decisions from both: per
    │                              argument and iteration, repeated tests decided as xcodebuild does, given only
    │                              once VS Code can't be asked to lower them (no vscode import)
    ├── userActivity.ts          — What the user has under way in a scheme's build folder: the build tasks and
    │                              the test runs bracket theirs; the in-memory language support listens, so a
    │                              build of the editor's is gone before a build or test run of the user's
    │                              starts (no vscode import)
    ├── packageFolders.ts        — the package folders under the workspace folder (the walk's test for a manifest,
    │                              the folders it found, the events that may change them), outside buildServer/ so
    │                              that package mode, which loads none of that folder, can use them (no vscode import)
    ├── swiftExtensionExclusions.ts — the entries in the workspace's `swift.excludePathsFromActivation` that keep the
    │                              Swift extension off the workspace's packages (`**/<folder>/**`, one per package
    │                              folder, none matching the workspace's own path or holding a glob character),
    │                              what a write makes of the user's own entries, and what VSXcode remembers to have
    │                              written; the Swift extension's id (no vscode import)
    ├── swiftExtensionServer.ts  — turning the Swift extension's own server off on request beside a root
    │                              Package.swift (`swift.sourcekit-lsp.disable`): when the command refuses, its
    │                              question, whether git tracks the settings file, and what VSXcode does with its
    │                              write when its own client stops and starts (no vscode import)
    ├── swiftFormatBinary.ts     — Pure-Node `swift-format` binary discovery (`findSwiftFormatBinary`: custom path,
    │                              `xcrun --find`, Homebrew/PATH) shared by `SwiftFormatProvider` and `vsxcodeCli.ts`
    │                              (no vscode import)
    ├── sourceKitLSP.ts          — SourceKit-LSP arguments for an iOS destination: the iPhoneSimulator or iPhoneOS
    │                              SDK, triple and search paths; the workspace `swift.buildArguments` that carries
    │                              them ahead of the user's own; whether a stored value already matches (no vscode
    │                              import)
    └── simulator.ts             — Simulators via xcrun simctl, and which one takes the place of a stored one
                                   that is gone (replacementSimulator); physical devices via devicectl, read from
                                   the JSON v5 `properties` dictionary (Xcode 27) or the older top-level keys,
                                   simulators excluded; simulator app process discovery
```
