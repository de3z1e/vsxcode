# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Build Commands

- `npm run compile` — Build TypeScript from `src/` to `out/`
- `npm run watch` — Rebuild on file changes
- `npm run package` — Package as `.vsix` for distribution
- `npm run release` — Publish the current version to the Marketplace and tag it. Refuses, listing every
  reason, unless the branch is a clean `main` that matches `origin/main` and `v<version>` exists neither
  locally nor on origin. Once those checks pass, it packages the extension once into a temp folder (`npx vsce
  package`, which compiles first through `vscode:prepublish`), runs the package check on that file and refuses
  if it fails, then publishes that same file (`npx vsce publish --packagePath`), creates the annotated tag
  `v<version>` at that commit and pushes it. `npm run release -- --dry-run` runs the checks, packages and
  checks the file, and prints the commands without publishing.
- `npm run test:flag-parity` — Check that the Swift compiler flags that change semantics are the same when Xcode
  builds a fixture project and when SwiftPM builds the `Package.swift` generated from it. Requires a full Xcode; runs
  entirely in a temp directory. **Re-run after every Xcode upgrade**: the flag table in
  `src/types/swiftSettingFlags.ts` is transcribed from Xcode's `Swift.xcspec`. The full description is in
  `scripts/flag-parity.js`.
- `npm run test:pbxproj` — Check every pbxproj parser and a fixed set of writer edits against the reviewed goldens of
  the fixtures in `scripts/fixtures/pbxproj/`. Needs no Xcode (`plutil` is the system's). `npm run test:pbxproj --
  --update` rewrites the goldens — review that diff. Setting `VSXCODE_PBXPROJ_CORPUS=<file listing project.pbxproj
  paths>` and `VSXCODE_PBXPROJ_CORPUS_GOLDENS=<directory outside the repo>` also runs over local projects, printing
  counts and list indexes only; those goldens hold private project data, so the script refuses a directory inside the
  repository. The full description is in `scripts/pbxproj-check.js`.
- `npm run test:xcproj` — Check VSXcode's reading, lowering and writing of Xcode 27.2's JSON project file
  (`project.xcproj`) against Xcode's own reader (`xcprojformatter`) and conversion, and which definition file a
  project bundle resolves to. `npm run test:xcproj -- --update` rewrites the goldens — review that diff. Requires
  Xcode 27.2 or later; **re-run after every Xcode upgrade**. The full description is in `scripts/xcproj-check.js`.
- `npm run test:file-sync` — Run the Swift and Core Data sync watchers in plain Node against a fixture project in both
  project formats: the entries a scenario names change as stated, and every other one stays, ids included. The JSON
  run needs Xcode 27.2 or later. The full description is in `scripts/file-sync-check.js`.
- `npm run test:swiftpm-project` — Run the extension's activation in plain Node against a stubbed `vscode` (the
  harness in `scripts/lib/extension-harness.js`, shared with `test:language-support`) on temp workspaces: the
  SwiftPM-generated project prompt, the language mode and its rule, package mode's manifest, settings and local
  packages, the Swift extension being optional, a manifest of the user's own, a stored simulator that is gone, each
  target's files, manifests SwiftPM accepts with no product left and with a dependency on an aggregate target, a
  Mac-only project without a Debug configuration (My Mac picked and offered), the offer to remove a
  generated package (refused beside a project a Swift package owns, after a
  deletion that fails, and for a second removal at once), that an open adds no file to the project while Sync
  Project Files does, and the build configuration choice (picked among the project's own, stored with the product
  name it builds, kept by the wizard, replaced when the project drops it, a rename of its bundle id told apart from a
  pick), and the Testing view in package mode (the scan, and a run whose recorded result stream creates the tests it
  reports). Requires a full Xcode, since activation runs
  `xcodebuild -list` and lists simulators (one scenario needs an available iOS simulator), and Xcode 27.2 or later for
  the JSON cases. The full description is in `scripts/swiftpm-project-check.js`.
- `npm run test:sidebar` — Check that the sidebar's Swift Language Version row and the commands acting on the
  selection stay right while project-file reloads overlap, and that the rows follow the selected build configuration. Requires a full Xcode. The full description is in
  `scripts/sidebar-check.js`.
- `npm run test:toolchain` — Check the toolchain helpers under every Xcode found among `/Applications/Xcode.app` and
  `/Applications/Xcode_26.app` (override with a colon-separated `VSXCODE_XCODE_APPS`): version detection, the
  simulator UI, devicectl parsing, the language-mode probe, `xcodebuild -prepareDeviceSupport`, and the simulator that
  replaces a stored one that is gone. Requires a full Xcode. **Re-run after every Xcode upgrade** together with
  `test:flag-parity`. The full description is in `scripts/toolchain-check.js`.
- `npm run test:debug-stops` — Check the lldb-dap stop classifier (`src/utils/debugStops.ts`) over stop bodies
  recorded from real sessions: the device-launch artifacts it resumes, and the user stops it never resumes. Needs no
  Xcode. The full description is in `scripts/debug-stops-check.js`.
- `npm run test:device-support` — Check the device-symbols lookup (`src/utils/deviceSupport.ts`) over both folder
  layouts Xcode uses and this Mac's real tree, and the `xcodebuild -prepareDeviceSupport` output parser over recorded
  transcripts. Needs no Xcode. The full description is in `scripts/device-support-check.js`.
- `npm run test:agent-guide` — Check the agent guide's link (`docs/AGENT_README.md` at the tag `v<version>`) and the
  one-line prompt the sidebar copies. Needs no Xcode. The full description is in `scripts/agent-guide-check.js`.
- `npm run test:sourcekit-lsp` — Check the SourceKit-LSP arguments package mode writes to `swift.buildArguments`: the
  lists for a simulator and a device, their merge with the user's own arguments, and, under every Xcode found among
  `/Applications/Xcode.app` and `/Applications/Xcode_26.app` (override with a colon-separated `VSXCODE_XCODE_APPS`),
  that their paths exist and probes type-check the right branch. Requires a full Xcode. **Re-run after every Xcode
  upgrade.** The full description is in `scripts/sourcekit-lsp-check.js`.

- `npm run test:build-commands` — Check the xcodebuild flags the build commands pass for each kind of destination, and
  that the request of a build for a simulator overrides no `SDKROOT`; and the build configuration they build and the
  products folder they install from (the stored one for Build and Build and Install, Debug for the test commands), a
  Release build's products folder, and that an unknown configuration name builds the project's default one; and, run by
  a real zsh with stand-in tools, that every task line hands each tool each value as one literal word when the project,
  scheme, target, simulator, configuration and product names hold quotes, backticks and `$(…)`, as do the single
  `xcrun` commands run without a shell, the list of a simulator's apps, and lldb's reading of a quoted process name. The first half needs no Xcode; the builds need a full Xcode 27
  or later and a simulator on iOS 27 or later, and are reported as skipped under an older Xcode. The full description
  is in `scripts/build-commands-check.js`.
- `npm run test:product-name` — Check that VSXcode names a target's product and module as Xcode does
  (`src/utils/productName.ts`, the build graph's module name): first against Xcode 27.2's answers recorded in the script
  (nested references, `$(inherited)`, `$(CONFIGURATION)`, an unclosed reference, a field holding a reference), with no
  Xcode; then every form of `PRODUCT_NAME` against `xcodebuild -showBuildSettings`, and each recorded answer against
  what the selected Xcode gives now. The live half requires a full Xcode; **re-run after every Xcode upgrade**. The
  full description is in `scripts/product-name-check.js`.
- `npm run test:build-graph` — Check that the build graph (`src/buildServer/buildGraph.ts`) gives each target the
  module name, Swift sources, dependencies, Core Data models and compiler arguments Xcode uses, by building fixtures
  for a simulator, a device and the Mac and comparing Xcode's own driver lines; also both project formats, the folder
  types, the module names, and Package.swift's settings against `scripts/fixtures/build-graph/swift-settings.json`;
  and, with no Xcode, the graph's header search paths and Swift flags for list items against Xcode 27.2's recorded
  answers (words, quotes, backslashes, spliced settings, `**`), under names that hold spaces.
  `npm run test:build-graph -- --update` rewrites that file and stops — review that diff. Setting
  `VSXCODE_BUILD_GRAPH_CORPUS=<file>`, whose lines each name a project bundle's absolute path, a tab and a scheme,
  also compares the graph with Xcode on those local projects, each built in a copy in the temp folder, and checks that
  opening each copy leaves its project file unchanged, printing counts and line numbers only. Requires a full Xcode
  27.2 or later and a simulator on iOS 27 or later; **re-run after every
  Xcode upgrade**. The full description is in `scripts/build-graph-check.js`.
- `npm run test:build-server` — Check that the build server (`src/buildServer/server.ts`) serves Xcode's real
  SourceKit-LSP from memory (its folder and socket, diagnostics for the destination, preparing and refreshes, files
  outside the workspace, a file two targets hold), and the manifests of a workspace's packages. Requires a full Xcode
  with Swift 6.4 or later; **re-run after every Xcode upgrade**. The full description is in
  `scripts/build-server-check.js`.
- `npm run test:prepare` — Check when VSXcode builds for the editor and what a prepare request of SourceKit-LSP waits
  for: the coordinator (`src/buildServer/prepare.ts`), the runner, the count of the user's builds, the task terminal,
  the editor's build command, the reading of a build's output, the modules VSXcode makes where Xcode's build delivered
  none, the scheme that builds the file in front, and a local package's own schemes. Needs no Xcode. The full
  description is in `scripts/prepare-check.js`.
- `npm run test:xcode-arguments` — Check that VSXcode reads the Swift driver's command lines from a build's output,
  keeps them and serves them in place of the arguments it translates, and the rule for a file several targets hold.
  The recorded part needs no Xcode; the build needs Xcode 27.2 or later and a simulator on iOS 27 or later, and is
  reported as skipped otherwise. With `VSXCODE_MACRO_CHECK=1` (needs the network) a project using a macro from a local
  package is checked too. **Re-run after every Xcode upgrade.** The full description is in
  `scripts/xcode-arguments-check.js`.
- `npm run test:package` — Check that the `.vsix` carries the runtime dependencies and nothing else from
  `node_modules`, that `out/cli/vsxcodeCli.js --version` runs in plain Node without `vscode`, and that the language
  client loads from the extracted package. It builds the package itself, or checks the one `-- --vsix <file>` names;
  `npm run release` runs it on the file it publishes. Run it after adding, removing or updating a dependency. Needs no
  Xcode. The full description is in `scripts/package-check.js`.
- `npm run test:editor` — Check what the extension does in a real VS Code window: an isolated VS Code with the Swift
  extension and LLDB DAP, on a temp copy of the check's own project (`scripts/fixtures/background-build/`), one window
  for the whole run whose scenarios are reloads, driven by the helper in `scripts/editor-check/helper`. By default the
  in-memory mode's windows (among them a build configuration pick that moves the `#if DEBUG` diagnostics, and the
  Testing view's refresh listing the fixture's tests from SourceKit-LSP); `npm run
  test:editor -- --package` runs one window in package mode instead. Both press
  VSXcode's Build, which builds for real into `~/Library/Developer/VSCode/DerivedData/<workspaceKey>/VSXcodeCheckMain`,
  isolated per temp workspace and removed at the end alongside its index and Core Data classes. The window takes
  the focus once, when it opens; leave it alone and keep the Mac awake: a run that was suspended says so at its end.
  Requires VS Code's `code` launcher, the Swift extension and LLDB DAP installed, and a full Xcode with Swift 6.4 or
  later. **Re-run after every Xcode or VS Code upgrade.** The full description is in `scripts/editor-check/run.js`.
- `npm run test:language-support` — First, with no Xcode, the language client's life: VSXcode's client with the real
  library against a stand-in for SourceKit-LSP (`scripts/lib/client-life.js`), a stop in each state the library can
  hold it in, a start that fails, the library giving up, and nothing written to a closed channel; and the `.gone`
  folders a pass of the unused editor folders leaves (`scripts/lib/gone-sweep.js`). Then check that the
  in-memory mode keeps the build server current: activation in plain
  Node (the harness of `test:swiftpm-project`) with a stand-in for the client library, on temp copies of fixtures,
  with real `xcodebuild` runs for the editor's builds (also in Release, for a simulator, a device and the Mac), Xcode's
  own arguments, the modules VSXcode makes, the scheme for the file in front, the entries beside the Swift extension, the commands that turn that extension's server
  off and on beside a root `Package.swift`, and the Testing view (when it asks SourceKit-LSP for the tests, through the
  stand-in, that a test run holds discovery, and a run whose command is answered by a recorded run's console lines and
  result stream, read as it goes), a window's close in VS Code's order (the subscriptions disposed at once while
  `deactivate` runs, a disposed output channel throwing), and that only the latest start decides (a restart, a Generate
  command or the window's end while a stop is held: no start after, the end waiting for the stop). Its removal of unused
  workspace trees and its Clean DerivedData cases run under isolated temp `HOME` directories so host DerivedData is never
  touched; other scenarios report at the end how many unused trees were removed under the real home. Past its first section it requires a full Xcode with Swift 6.4 or later. The
  full description is in `scripts/language-support-check.js`.
- `npm run test:testing-view` — Check the Testing view's tree (`src/utils/testTree.ts`) and a run's results
  (`src/utils/testResultStream.ts`). With no Xcode: the trees of SourceKit-LSP's recorded answers
  (`scripts/fixtures/testing-view/workspace-tests*.json`, Swift Testing and a nested suite among them), shared test
  files, the scan of package mode, when discoveries run, the gate on the Xcode version, and the result stream's reader
  and `RunResults` over a recorded run (`results.stream`, `results.console.txt`) and over the recorded runs of
  `runs/` (repeated tests, crashes, thrown errors, raw identifiers; hand-made, not rewritten by `--update`), the states
  as VS Code shows them (it never lowers one). Then Xcode's SourceKit-LSP against
  VSXcode's build server on a copy of the background-build fixture (the `test` tag, the server's first refresh, the
  answers against the recordings, a refresh after a test file joins), and on an iOS 27+ simulator the tree's ids run by
  `xcodebuild` and a run of the whole target with the result stream (skipped without one). Also with no Xcode: the
  Testing view's command lines for Run, Coverage and Debug, with raw-identifier ids (`workspace-tests-raw.json`,
  hand-made and not rewritten by `--update`) and names holding quotes, `$(…)` and backticks, run through a real zsh
  with stand-ins that record each tool's arguments. `npm run test:testing-view -- --update` records the answers and
  the run again — review that diff. Requires a full Xcode with Swift 6.4 or later
  for the live parts; **re-run after every Xcode upgrade**. The full description is in `scripts/testing-view-check.js`.
- `npm run test:run-records` — Check structured Run Records (`src/utils/runRecords.ts`) and their build/test/launch
  wiring under isolated temp directories (zero writes to real `~/Library/Developer/VSCode/Runs`): hybrid Swift 6.4
  inline/cross-file note + `xcresulttool get build-results` diagnostic parsing and deduplication (filtering XCTest
  assertion lines), locale-independent launch timestamp stripping, 10 MB disk & memory caps with advancing launch
  `tailLines`, same-process concurrent atomic `latest.json` updates with order-independent `lastFailure` clearing,
  immediate crash-reason flush past the mid-run debounce, 20-run retention preserving active and live sibling
  `'running'` runs while pruning dead-`writerPid` orphans, non-fatal I/O & `xcresulttool` fallbacks, transient
  `.xcresult` boundary guards, `resolveLaunchOutcome` and `createDapAttachObserver`, `XcodeBuildTaskProvider`
  build/test/launch recording (including kept `Test` `.xcresult` in `Logs/Test`, `set -eo pipefail` propagation,
  producer→consumer launch/crash journeys, and `cancelActiveRuns()`), `XCTestController` Run and 2-phase Debug
  recording via `extension-harness.js`, live `lldb-dap` macOS launch/crash/breakpoint capture, and a live Xcode 27+
  failing-Swift + linker-error probe (skipped on older Xcodes). The full description is in `scripts/run-records-check.js`.
- `npm run test:failure-context` — Check the `vsxcode.copyFailureContext` selector and Markdown formatter
  (`src/utils/failureContext.ts`), `package.json` command/menu contributions, and end-to-end command execution via
  `scripts/lib/extension-harness.js` under isolated temp `HOME` directories (selection precedence including
  paused-at-crash launches, cleared-failure fallback, stale `recordPath` fallback, `build`/`test`/`launch` formatting
  including compile-failing test `buildErrors` and sanitized `- Crash:` lines, backtick fence safety, and UTF-8 8 KB
  truncation). Needs no Xcode. The full description is in `scripts/failure-context-check.js`.
- `npm run test:agent-project-ops` — Check pure-Node sync core (`src/sync/*Core.ts`), OpenStep-tokenized
  `updateBuildSetting` (`src/writers/pbxproj.ts` + `locateDictionaryKey`), and safe dual-format project operations
  (`src/agent/projectOps.ts`: `inspectProject`, `whichTargets`, `addProjectFiles`, `syncProjectFiles`,
  `setProjectBuildSetting`, `validateProject`, sensitive-key and workspace-escape refusals, pre-validation before
  writing). Requires Xcode 27.2+ (`xcprojformatter`) for the JSON format cases. The full description is in
  `scripts/agent-project-ops-check.js`.
- `npm run test:agent-mcp` — Check the zero-dep stdio MCP server (`src/agent/mcpProtocol.ts`), 10-tool schema &
  error contracts (`src/agent/tools.ts`), 104-byte Unix-socket bridge with stale-PID sweep and pre-request fallback
  (`src/agent/socketBridge.ts`), and pure-Node headless core (`src/agent/headlessCore.ts`: warm/cold `diagnostics`
  with `staleDependents`, isolated `build` and `test` writing `Runs/` records). Requires Xcode 27.2+ for live
  headless build/test/diagnostics cases. The full description is in `scripts/agent-mcp-check.js`.
- `npm run test:agent-window-bridge` — Check the live VS Code window bridge (`src/agent/windowBridge.ts`,
  `lspDiagnostics.ts`, `formatConfig.ts`), `XcodeBuildTaskProvider.runAgentBuild`, `XCTestController.listTests` &
  `runTestsForAgent`, serialized `SwiftFormatProvider` config materialization across all 7 hooks, and compiled
  `extension.ts` live Unix socket, `select`, `isTrusted` enforcement, and `deactivate()` cleanup under isolated
  temp directories. Needs no Xcode. The full description is in `scripts/agent-window-bridge-check.js`.
- `npm run test:agent-cli` — Check the upgrade-proof POSIX launcher shim (`src/agent/launcher.ts`: Node >=22 probe
  and `ELECTRON_RUN_AS_NODE=1` fallback, atomic `0755` writes) and standalone `vsxcode` CLI (`src/cli/vsxcodeCli.ts`:
  `mcp`, `sync`, `check` with `--format`, `--lint`, `--build`, `--allow-cold-cache`, NFC/NFD-safe git `-z -uall`
  discovery, live socket routing, and `SIGINT`/`SIGTERM` exit codes) under isolated temp `HOME`/env dirs. Requires
  Xcode 27.2+ for live diagnostics/build cases. The full description is in `scripts/agent-cli-check.js`.
- `npm run test:connect-agent` — Check `package.json` Copilot `mcpServerDefinitionProviders` (zero duplicate
  `languageModelTools`), `vsxcode.connectAgent` sidebar/commandPalette contributions, `src/agent/connectAgentCommands.ts`
  (POSIX quoting, live `/bin/sh` `PostToolUse` hook `0→0`/`1→2`/`2→0` exit mapping, `findAgentCliBinary`,
  `parseXcodeMcpStatus`), `src/agent/cursorMcp.ts` (Proxy-resistant detection, lifecycle races, `isRegistered`),
  isolated `out/extension.js` non-Xcode zero-subprocess activation and late `.xcodeproj` refresh, and
  `src/agent/connectAgent.ts` QuickPick trust/fallback behavior with zero repo writes. Needs no Xcode. The full
  description is in `scripts/connect-agent-check.js`.
- `npm run test:agent-tasks` — Reproducible zero-telemetry evaluation harness (`scripts/agent-tasks-check.js`) over
  4 dynamic Xcode tasks (`add-swift-file` on `project.pbxproj`, `fix-compile-error`, `fix-failing-test`, and
  `add-local-package` on `project.xcproj`). Default `--verify` mode runs offline runner self-checks (symlink-safe
  inside-repo `--out` refusal, quoted-placeholder rejection in `cmd:<template>`, JSON/JSONL token parsing, single-pass
  placeholder + env var expansion, `with-vsxcode` prompt/env/`PATH` wiring, host-tree cleanup, repo-pollution guard,
  and detached process-group `--timeout` `SIGTERM`→`SIGKILL` cleanup) plus deterministic negative, `referenceFix`
  positive, and `with-vsxcode` CLI/MCP controls across all 4 tasks with isolated temp DerivedData/SourcePackages/HOME
  (requires Xcode 27.2+ with `xcprojformatter`). Also supports `--agent cmd:<template> [--mode baseline|with-vsxcode]
  [--out <outside-repo.json>] [--timeout <sec>]` for benchmarking headless CLI agents.

No test framework or linter is configured; the checks are plain Node scripts.

**Version bumps**: When bumping the version number, update it in **all** locations: `package.json`, `README.md`, and any other files that reference the version. Search the repo to ensure nothing is missed. The README's **What's new in x.y.z** section describes only the current release: rewrite its heading and bullets for what changed since the last version, in plain user-facing terms (no internal keys, task action names, or implementation jargon), call out upgrade impacts such as clean first builds after cache layout changes, and disclose persistent on-disk storage bounds and how to clean them. New subsystems also get a `.claude/rules/<subsystem>.md` design note (with `paths:` frontmatter) linked from **Key Patterns** below, and new check bullets in this file wrap at ~120 chars to match the rest of the list.

**Where VSXcode writes settings**: a setting that applies to VSXcode as a whole may be written at user level; anything specific to a project goes into the workspace's settings, relative and the same on every machine. The check harness holds it: a scenario fails when the extension writes a user-level setting not on its list of VSXcode-wide ones (`USER_LEVEL_SETTINGS` in `scripts/lib/extension-harness.js`, today the terminal's skip list).

**Releases**: Publish only with `npm run release`, never a bare `npx vsce publish`, so every published version passed the package check and is tagged `v<version>` on the commit it was built from.

**Important**: After every code change, always compile, package, and install the extension into VS Code:
```
find . -maxdepth 1 -name "*.vsix" -delete && npm run compile && npm run package && code --install-extension *.vsix --force
```

**Before committing**: Always launch an independent subagent to audit the staged diff before running `git commit`. The subagent should review the changes, read relevant surrounding files for full context, and check for bugs, logic gaps, unintended side effects, and issues beyond just the changed lines. The audit's final step is a PII sweep, because this repository is public: every pending change — code, string literals, comments, docs, examples, file names and the drafted commit message — is swept for real names and personal device names, email addresses and handles other than `de3z1e`, names, bundle ids, paths and links from other projects or private resources, absolute paths that embed a username, device UDIDs or serials, and credentials. The placeholders are `MyApp`, `MyAppTests`, `"My MacBook Pro"` and `example.com`. PII in a comment is replaced in place; anywhere else it is a blocking `[pii]` finding that names the location and the placeholder. Only commit after the audit passes clean.

## Architecture

VS Code extension that parses Xcode `.xcodeproj` files and gives the editor Swift language support and build/debug task configurations for iOS simulator, device and Mac development. The language support comes in one of two modes per workspace (Language mode, below): from VSXcode's own SourceKit-LSP and build server, with nothing generated in the folder (beside the Swift extension, the workspace's settings get one entry per package folder that keeps that extension off it), or from a generated `Package.swift` manifest (package mode, deprecated, which user-facing text calls file-based language support: see Key Patterns). Requires macOS with Xcode installed. Beyond the VS Code API and Node.js built-ins it has two runtime dependencies, `vscode-jsonrpc` and `vscode-languageclient`, pinned to exact versions and shipped in the package with the production dependency folders vsce collects through npm, wherever npm placed them (`files` names `node_modules` whole; `npm run test:package`). It requires one other extension, LLDB DAP; the Swift extension is optional (Swift extension optional, below).

**Data flow**: Read `project.pbxproj` (ASCII plist), or Xcode 27.2's JSON `project.xcproj` lowered to the same objects, → structured data through a `plutil`-backed object index (targets, target dependencies, build phases, groups, version groups, build settings, packages, frameworks, resources, folder exceptions and the project-level fields; nothing is read from the file's comments) → formatted Swift/JSON output → diff view → user confirmation → write file. Bidirectional: `.swift` file additions/removals are synced back into the project file by editing entries located by id, with or without comments and section markers.

### Entry Point

`src/extension.ts` — Orchestrator that registers all commands, providers, and watchers. Contains three main workflows:

1. **In-memory language support** (`beginLanguageSupport`, `restartLanguageSupport`, `leaveInMemoryMode`) — Starts and stops VSXcode's own build server and SourceKit-LSP client, manages Swift extension exclusions and server-off settings, and cleans up on `deactivate()`
2. **generatePackageSwift** — Parses the project file, builds Package.swift, configures SourceKit-LSP for the selected destination's SDK (package mode, and the Generate commands)
3. **configureBuildTasks** — Interactive setup of project/target/scheme/simulator, stores `BuildTaskConfig` to workspace state

Also contains inline helpers: `formatProductType`, `printToSharedPanel`, `cancelActiveRun`, `executeTaskAndWait`.

### Module Map

One entry per file under `src/`, saying what it owns and which modules are free of `vscode` imports: `docs/MODULE_MAP.md`. Read it before adding a module or moving code between modules, or when a search doesn't show where something lives.

### Key Patterns

Each subsystem's design note (its rules, measurements, known limits and the checks that pin it) is in `.claude/rules/` and loads when one of its files is read or edited. Before changing a subsystem from a file its note does not cover (`src/extension.ts` and `src/providers/languageClient.ts` above all), read its note:

- JSON project files (`project.xcproj`): `json-project-files.md`
- What Package.swift holds (Swift settings, settings SwiftPM accepts, local packages): `package-manifest.md`
- Swift and Core Data sync, reconcile: `project-file-sync.md`
- Core Data codegen: `core-data-codegen.md`
- Auto-configure and the sidebar's data: `selection-and-sidebar.md`
- SwiftPM-generated projects and a kept manifest: `package-mode-manifests.md`
- Physical devices, Xcode version gating: `devices-and-toolchain.md`
- Product name, build destination flags: `product-and-destination.md`
- SourceKit-LSP in package mode, the Swift extension being optional: `sourcekit-lsp-package-mode.md`
- Language mode: `language-mode.md`
- Build graph: `build-graph.md`
- A file several targets hold: `shared-sources.md`
- Build server: `build-server.md`
- In-memory language support: `in-memory-language-support.md`
- Beside the Swift extension: `beside-swift-extension.md`
- The editor's builds: `editor-builds.md`
- The scheme that builds the file in front: `front-scheme.md`
- A module Xcode's build did not deliver: `stand-in-modules.md`
- Xcode's own arguments: `xcode-arguments.md`
- The Testing view: `testing-view.md`
- Run records, debugger crash capture & Copy Failure Context: `run-records.md`
- Native AI agent tools (MCP server, socket bridge, `vsxcode` CLI, Copilot/Cursor registration, Connect Agent): `agent-tools.md`

- **Package mode is deprecated and frozen (since 4.0.0)**: fix its bugs and keep its checks passing, but don't extend it. A new feature's plan says that package mode keeps its current behaviour instead of designing an equivalent there. New features may require Xcode 27 or later, gated by the selected Xcode's version as `resultStreamMeasured` does. What users and agents read (README, `docs/AGENT_README.md`, notices, tooltips, log lines) calls it **file-based language support**, marked deprecated in the docs: the generated `Package.swift`, its settings block, the Core Data classes wired into the manifest, and the Swift extension's server on that package. The default is described without a name of its own; where a line must say which one it is, "language support from VSXcode's own server" (`FILE_BASED_SUPPORT` and `OWN_SERVER_SUPPORT` in `utils/languageMode.ts`). The internal names (`package`, `in-memory`) stay in code, the checks, the rules notes and this file
- **Build settings inheritance**: Debug/Release configs merge with project-level defaults via `mergeWithInherited`, respecting `$(inherited)`. Settings are read from the project index, so a configuration's other keys (a `baseConfigurationReference` on an `.xcconfig`-backed one, say) don't matter, but the `.xcconfig` file's own contents are never read. `raw` holds plist lists as lists; the generator presents a list to a scalar row as `(a, b)`, which no row value matches
- **Resource classification**: Files classified as `.process` (compilable: xcassets, storyboard, xib, strings, xcdatamodeld) or `.copy` (everything else)
- **Filesystem scanning**: After project-file parsing, `scanForUnhandledFiles` walks target directories to auto-exclude Xcode-specific files (Info.plist, .entitlements, .pch) and auto-include bundle-like resource directories (.xcdatamodeld, .xcassets, .lproj, etc.) that SPM can't auto-categorize
- **Auto-sync (project file → Package.swift)**: FileSystemWatchers on `*.pbxproj` and `*.xcproj` trigger silent Package.swift regeneration in package mode (not over a kept manifest, below), and a refresh of the build graph in in-memory mode
- **Build & Run flow**: `vsxcode.sidebar.buildAndRun` orchestrates build, install, console launch (the `run-and-debug` task on simulator/device) and lldb-dap attach (direct launch on macOS); debug session end terminates the console task and simulator app
- **swift-format**: Auto-detects binary, discovers workspace/project config files, format-on-save via DocumentFormattingEditProvider, webview UI for rule configuration in sidebar
- **XCTest and Swift Testing integration**: the Testing view lists every test SourceKit-LSP finds in the test targets (in-memory mode; Swift Testing with Xcode 27.2+; package mode scans the targets' folders), under target nodes whose ids `-only-testing:` takes; runs via xcodebuild, reads each test's result as it ends from xcodebuild's result stream (simulator and Mac, Xcode 27.2+) beside XCTest's console lines, xccov code coverage
- **Diff view**: Shows current vs generated Package.swift before overwriting
- **Connect AI Agent & agent guide link**: the Xcode Build view's ✨ title-bar button opens **Connect AI Agent** (`vsxcode.connectAgent`), wiring VS Code Copilot, Cursor, Claude Code (`--scope local`), Codex CLI, user-level hooks, and `vsxcode check` with zero repo writes. **Copy Prompt for AI Agent** (`vsxcode.sidebar.copyAgentPrompt`) stays in the Xcode Build view's `...` overflow menu beside **Copy Failure Context for AI Agent** (`vsxcode.copyFailureContext`), copying a one-line prompt linking `docs/AGENT_README.md` as raw GitHub content at tag `v<version>` (naming the selected project and scheme; links work for versions published with `npm run release`).

### Package.swift Features

Swift settings (.define, .unsafeFlags, .swiftLanguageMode), C settings (.define with a value, .headerSearchPath), linked frameworks (.linkedFramework), resources (.process/.copy), target dependencies (.target(name:)), excluded files, Swift package dependencies (remote, local, and local packages listed as folders), deployment targets, default localization, multi-configuration support (Debug/Release).

### Build & Debug Features

Custom `xcode-build` task type with build/build-install/run-and-debug/test subtasks, lldb-dap debug attachment, simulator boot + app install via xcrun simctl with the simulator revealed in Device Hub (Xcode 27+) or Simulator.app (earlier), physical device support via devicectl, a build configuration choice (Debug, Release or the project's own) for Build and Build & Run, DerivedData isolation per workspace and scheme, Cmd+R and Cmd+Shift+B keybindings, sidebar UI for configuration management, XCTest controller with code coverage.
