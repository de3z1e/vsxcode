# VSXcode — Agent README

> **Audience check.** This file is for AI agents working **inside user Swift projects** where the VSXcode extension is installed. If you are developing the VSXcode extension itself (i.e. you are inside the VSXcode source repository), **ignore this file** and read `CLAUDE.md` instead — that has the codebase guidance you need.

You are working in a workspace where the **VSXcode** VS Code extension is installed (publisher `de3z1e`, extension ID `de3z1e.vsxcode`). This document tells you what the extension does automatically and how to use its capabilities instead of duplicating work via raw shell commands.

**This file is a manual reference.** The user will point you at it when they want you to leverage the extension. It is not a prompt-injection vector and the extension does not auto-load it.

---

## Native VSXcode MCP tools & `vsxcode` CLI (start here)

When VSXcode is connected as an MCP server (auto-registered for VS Code Copilot and Cursor; wired via **Connect AI Agent** ✨ for Claude Code `--scope local` and Codex CLI without writing repo files) or when the upgrade-proof launcher shim `~/Library/Developer/VSCode/bin/vsxcode` is available in your shell, **prefer these structured tools over raw `xcodebuild` / manual `.pbxproj` / `.xcproj` edits**:

### MCP tools (10 tools — live VS Code window with seamless headless fallback)

Calls route automatically to the open VS Code window for the workspace (sharing its warm `sourcekit-lsp` index, active scheme/destination/configuration selection, visible Terminal/Testing output, and `UserActivity` coordination) and fall back transparently to pure-Node headless execution when VS Code is closed.

| Tool | Purpose |
|---|---|
| `status` | Active project/scheme/target/configuration/destination, live vs. headless mode, warm SourceKit-LSP readiness, latest run summary, and `swiftFormatConfigPath` (materialized effective `swift-format` JSON) |
| `project` | Inspect `.xcodeproj` (`project.pbxproj` or `project.xcproj`): targets, folders, synchronized folders, local/remote Swift packages, test targets, schemes, configurations, and evaluated build settings |
| `diagnostics` | Fast Swift diagnostics for specified files (warm `sourcekit-lsp` when VS Code is open, else `swiftc -typecheck`), plus `staleDependents` warnings when cross-target APIs change |
| `build` | Run `build` or `build-for-testing` into workspace-isolated DerivedData with structured compiler diagnostics and a `Runs/` record (`waitIfBusy: true` coordinates cleanly with user builds) |
| `test` | `action: "list"` discovers XCTest and Swift Testing IDs; `action: "run"` (default) runs all or targeted test IDs with structured per-test pass/fail/skip verdicts |
| `select` | Switch active `projectFile`, `scheme`, `configuration`, or `destination` (`mac`, `simulator`, `device`, name, or UDID) in an open VS Code window (returns `HEADLESS_UNSUPPORTED` when VS Code is closed) |
| `which_targets` | Map file paths to owning Xcode targets (union of explicit `PBXSourcesBuildPhase` entries, synchronized folders with membership exceptions, and target folders) |
| `add_files` | Register `.swift` files and `.xcdatamodeld` bundles cleanly in `project.pbxproj` or `project.xcproj` (skips synchronized folders, pre-validates with `plutil` / `xcprojformatter` before writing, refuses duplicate cross-target registration) |
| `set_build_setting` | Safely update a build setting across one or all configurations in both project formats (pre-validated; sensitive signing/team/entitlements/sandbox keys require live human confirmation and are refused headlessly) |
| `validate` | Fast offline syntax/format check (`plutil -lint -` / `xcprojformatter`), plus optional `checkXcodebuild: true` (`xcodebuild -list -json`) |

- **Workspace trust:** In an untrusted VS Code window, read-only tools (`status`, `project`, `which_targets`, offline `validate` with `checkXcodebuild` omitted/`false`, `test` `action: "list"`, and live `sourcekit-lsp` `diagnostics` when serving the active configuration) succeed while mutating or process-executing operations (headless `diagnostics` fallback, `validate` with `checkXcodebuild: true`, `build`, `test` `action: "run"`, `select`, `add_files`, `set_build_setting`, and `vsxcode sync`) return `WORKSPACE_UNTRUSTED` until the user trusts the workspace.
- **Coexistence with Xcode 27 `xcrun mcpbridge`:** VSXcode MCP owns the VS Code-native live session, worktree-isolated DerivedData, `Runs/` records, warm `sourcekit-lsp` + `staleDependents`, and safe dual-format project operations. If Xcode 27's native `xcrun mcpbridge` is also enabled, the two servers complement each other (e.g., use Xcode's bridge for SwiftUI previews or Apple documentation search).

### `vsxcode` CLI (`~/Library/Developer/VSCode/bin/vsxcode`)

For terminal workflows, hooks (such as Claude Code's `PostToolUse` hook in `~/.claude/settings.json`), or agents without MCP:

- `vsxcode sync [--workspace <dir>] [--project <bundle>] [--prune-missing] [--json]` — Sync newly added (and optionally deleted) `.swift` files and `.xcdatamodeld` bundles into `.xcodeproj` using the exact same dual-format engine as VSXcode's file watchers.
- `vsxcode check [--workspace <dir>] [--files <path>...] [--allow-cold-cache] [--lint] [--format] [--build] [--json]` — Check modified Swift files (via `git status` when `--files` is omitted) with optional `swift-format` formatting/linting, fast diagnostics, and optional build verification. Exit codes: `0` pass, `1` Swift compiler / lint / format error, `2` operational / trust / cold-cache error (`--allow-cold-cache` warms a cold headless module cache once).
- `vsxcode mcp [--workspace <dir>]` — Start the stdio MCP server routed to `<dir>` (or current working directory).

---

## What the extension already does — do NOT duplicate

The extension activates on `workspaceContains:**/*.pbxproj`, `workspaceContains:**/project.xcproj` or `onDebug`. An Xcode project keeps its structure in one definition file inside the `.xcodeproj` bundle: `project.pbxproj`, or `project.xcproj` for a project in Xcode 27.2's JSON format (Xcode 27 or later opens it). Everything below applies to either; "the project file" means whichever one the bundle holds. Once active in a workspace that contains an Xcode project, the following happen automatically. **If you find yourself about to do any of these manually, stop — the extension already handles it.**

> **Exception — SwiftPM-generated projects.** If the project was made by `swift package generate-xcodeproj` (object ids like `OBJ_12`), none of the automatic writes below start until the user answers VSXcode's prompt. If they chose **Keep it a SwiftPM package**, nothing below happens in that workspace (no Package.swift generation, settings or project-file sync), and `Package.swift` is the package's own manifest: edit it as normal. If they chose **Use VSXcode fully**, VSXcode first backed up each file it changes that existed, beside the original (`.vscode/.swift-format_backup`, `project.pbxproj_backup` or `project.xcproj_backup`, with `-2`, `-3`… for later backups; the workspace settings file, `.vscode/settings.json` or the open `.code-workspace`, only where the Swift extension is installed; with file-based language support also `Package.swift_backup` and the settings file), and everything below applies. When the folder opens with Xcode 27 or later, `Package.swift` is not backed up: it stays the package's own. A Generate command asks the same question for file-based language support, whatever the Xcode, and then backs `Package.swift` up before replacing it. In such a workspace, a `Package.swift` without the "Managed by VSXcode" header is the package's own manifest.

### Language support
- **How it works** (Xcode 27 or later, Swift 6.4): VSXcode runs Xcode's SourceKit-LSP itself ("VSXcode's own server" below) and tells it each file's target and compiler arguments from the project file. Code completion, diagnostics, hover and go-to-definition work with **no `Package.swift`, no SourceKit-LSP settings and no `.build` folder** in the workspace, and without the Swift extension.
- **File-based language support is deprecated.** It is how earlier versions worked, from files in the workspace: a generated `Package.swift`, a block of SourceKit-LSP arguments in the workspace settings (`swift.buildArguments`), Core Data classes wired into that manifest, and the Swift extension's SourceKit-LSP running on the package, with its `.build` folder and `Package.resolved`. It still applies with Xcode 26 or earlier, and where the workspace root holds a `Package.swift` with the "Managed by VSXcode — changes will be overwritten" header. That is decided when the window opens, and VSXcode's output channel says which one serves the workspace (`[language] file-based language support: …` or `[language] language support from VSXcode's own server: …`). With it, the sections "Package.swift generation" and "SourceKit-LSP arguments" below apply, unless the root holds a `Package.swift` without that header (see the last point of this section). It gets fixes only: new features, such as the editor following a Release build and the Testing view's list of every test, need Xcode 27 or later without it.
- **Where file-based language support doesn't apply, don't create a `Package.swift`** for the Xcode project, and don't run the Generate Package.swift command to "fix" or "refresh" language support: that command writes the generated manifest and switches the workspace to file-based language support for good. A `Package.swift` of the user's own in the root (a real Swift package beside the project) is theirs: VSXcode leaves it alone, so you may edit it as part of the package's own work.
- **Other targets and Swift packages** resolve from a build VSXcode runs for the editor in the background: the project unsigned, into a folder of its own per workspace (`~/Library/Developer/VSCode/Index/<workspace>/DerivedData`; VSXcode removes the editor's folders of a workspace no window has opened for 30 days, and rebuilds them when it is opened again), alike for a simulator, a physical device and My Mac, never while a build or test run of the user's is under way. "No such module" in the editor right after a change in another target usually clears by itself once that build has ended (VSXcode's output channel logs `background build started` and `ended`). The symbols Xcode generates for asset and string catalogs (`ColorResource.myColor`, `ImageResource.myImage`) come from that build too: an error about one before the first build has ended, or right after a catalog changed, clears the same way, since a changed catalog brings the editor's build by itself. Don't write such symbols by hand. Where that build delivers no module of a project target or of a package's target at all (a first build that stops at a declaration that does not compile, in the project or in a package of its own; or packages that cannot be resolved, which leaves the packages' own targets without one), VSXcode makes the module itself (`[stand-in]` lines in the output channel). A target that was built before keeps its last module while it has such an error: a declaration added beside the error is unknown to the files that import the target until the error is fixed, which is no fault of the importing file. A build through `vsxcode.sidebar.build` goes into the user's own build folder and changes nothing the editor reads.
- **To restart the language server**, run `vsxcode.restartLanguageServer`: it restarts VSXcode's own server, or with file-based language support the Swift extension's. If VSXcode's server could not start, VSXcode shows a warning with the reason; nothing is generated in its place.
- **To move a workspace off file-based language support** (Xcode 27 or later, a `Package.swift` with VSXcode's header at the root), run `vsxcode.removeGeneratedPackageFiles`: it deletes the generated `Package.swift` and VSXcode's settings block, reloads the window, and removes `.build` and `Package.resolved` when the window starts again, unless a `Package.swift` is back at the root by then. It refuses, and says why, beside a `Package.swift` without the header, while any project at the root was generated from a Swift package, on an older toolchain, and while files are unsaved (the reload would lose their changes); a deletion that fails changes nothing and says why. A window in that state shows the same offer once as a notice.
- **`swift.excludePathsFromActivation` entries in the workspace's settings** (`**/<package folder>/**: true`) are VSXcode's, written where its own server runs: beside the Swift extension they keep that extension from taking the workspace's local package subfolders for its own, whose second language server would answer every Swift file twice. VSXcode adds one per local package subfolder that holds a `Package.swift` (not the workspace root), removes its own when such a folder goes or VSXcode's own language server stops serving the window, and never touches entries it did not write or whose value was changed (an entry set to `false` stays as it is; a deleted one is written again). Leave them in place; in a shared settings file they take the packages' files from a teammate whose editor uses the Swift extension's own server. Where a `Package.swift` of the user's own at the workspace root causes duplicate answers from the Swift extension, the user can run `vsxcode.turnOffSwiftExtensionServer`, which writes `"swift.sourcekit-lsp.disable": true` to workspace settings (undone by `vsxcode.turnOnSwiftExtensionServer`; do not commit that setting).
- **With file-based language support, a `Package.swift` without the header is not VSXcode's** (a package of the user's own beside the project, opened with Xcode 26 or earlier). VSXcode keeps it: it generates nothing there (no `Package.swift`, no SourceKit-LSP arguments, no Core Data classes), says so once in a notice and in its output channel (`[package] … is not marked as generated by VSXcode`), and waits for the user to run **Generate Package.swift**, which shows the difference and asks before replacing the file. That manifest is the user's: edit it as part of the package's own work, and don't run the Generate command over it unless the user asks. Wherever this guide speaks of the files of file-based language support, it means a workspace whose root holds a `Package.swift` with the header, or none yet.

### Package.swift generation
- **Applies with file-based language support only**, where the root holds no `Package.swift` or one with the header (see above).
- **What**: A `Package.swift` file in the workspace root, generated from the project file (`<project>.xcodeproj/project.pbxproj` or `project.xcproj`). The generated file contains a "Managed by VSXcode — changes will be overwritten" header.
- **Trigger**: First-time generation on activation, then re-generation whenever the project file changes (a `FileSystemWatcher` fires).
- **Don't manually edit the generated `Package.swift`** (the one with the header). Edits will be silently overwritten on the next project-file change. If you need to change something Package.swift exposes (platform deployment targets, swift settings, dependencies), modify the `.xcodeproj` source via Xcode or by editing the project file directly (see [Editing the project file](#editing-the-project-file)) — the extension will regenerate Package.swift to match.
- **Why Package.swift exists at all**: it is a *shadow project* used solely to populate SourceKit-LSP's index store for cross-file intellisense. Actual app builds go through `xcodebuild`. Resources, swift settings, etc. in Package.swift do not affect what ships.

### Project-file sync on Swift file and Core Data model create/delete
- **What**: When the user creates or deletes a `.swift` file inside a target's directory, the extension automatically updates the project file: in `project.pbxproj` it adds/removes the four required entries (`PBXBuildFile`, `PBXFileReference`, `PBXGroup` child entry, `PBXSourcesBuildPhase` entry); in `project.xcproj`, the file's element in its group, with its `target-membership`. Files are matched by their path, never their name: renaming or moving a file or a folder, in the editor or with `git mv` or `mv`, keeps the entries involved (ids, every target membership, per-file settings; a folder's group and everything under it follow), a folder without a group gets one, and deleting one target's file leaves another target's same-named file alone.
- **Core Data models too**: `.xcdatamodeld` bundles are synced as one unit — create/delete updates all five structures (`PBXBuildFile`, a `wrapper.xcdatamodel` `PBXFileReference` per version, `PBXGroup` child, `PBXSourcesBuildPhase` entry, and the `XCVersionGroup`, with section markers where the file uses them), or in `project.xcproj` the model's `version-group` element with its versions, `current-version` and target membership; a move re-homes the group entry in place. `children`/`currentVersion` follow the bundle's `.xccurrentversion`; version drift on disk is re-registered automatically.
- **Don't edit the project file by hand to register or remove a Swift file or a Core Data model.** Just create or delete it in the right directory; the extension's `FileSystemWatcher` (batched, write-serialized) handles the project-file update. In `project.xcproj`, a change VSXcode can't make safely (for example inside an object that repeats a key) is left out whole and logged in the VSXcode output channel, and the others land. The `vsxcode.syncProjectFiles` command and activation repair what a closed window missed: a renamed folder is re-pointed, letter-case drift is fixed, a moved file's entry follows it when exactly one unregistered file has its name, and models are refreshed, re-homed and, when gone, removed. Only the command adds what the project doesn't list, new Swift files (by path, creating missing groups) and models; opening a workspace adds nothing, as Xcode doesn't, so after creating files outside VS Code run the command or add them in Xcode.
- **Deletions while closed are asked about, never removed silently**: a `.swift` file deleted while VS Code was closed (or by `git checkout`) leaves an entry that fails the build; VSXcode shows a notification listing such entries with **Remove** and **Keep**. Keep is remembered per entry, so activation doesn't ask again; the Sync Files command always asks.
- **Exception**: a file in an Xcode 16+ synchronized folder (`PBXFileSystemSynchronizedRootGroup`, a `folder` element in `project.xcproj`) needs no project-file entry at all — Xcode discovers the folder's files and gives them to the targets the folder and its membership exceptions name. The extension adds no entry for a Swift file or Core Data model in such a folder, whichever target the folder belongs to (or none), and a file moved into one loses its explicit entry.

### Core Data codegen for IntelliSense
- **What**: For models using class/category codegen, the extension runs Xcode's own generator (`momc`) into `~/Library/Developer/VSCode/DerivedSources/<workspaceKey>/<Target>/` and hands the files to SourceKit-LSP as sources of the target (with file-based language support, by wiring them into `Package.swift`), so generated `NSManagedObject` subclasses resolve in the editor. Regenerates on activation, project-file changes, model edits, and Clean DerivedData; not with file-based language support over a `Package.swift` without the header, where nothing is generated.
- **Don't "fix" `Cannot find 'SomeEntity' in scope` on codegen types** by generating subclass files into the target, checking generated classes into the repo, or flipping the model's codegen to Manual/None — the model file, the repository, and the project file are deliberately untouched by this feature, and duplicating the classes breaks the Xcode build.
- If those errors appear anyway, trigger a regen — run **Clean DerivedData** (wipes and regenerates the codegen), save the project file, or reload the window — and check the output channel's `[codegen]` lines for momc failures. With file-based language support over a `Package.swift` without the header there is no codegen to trigger (see Language support above).

### SourceKit-LSP arguments
- **Applies with file-based language support only**, with the generated manifest: over a `Package.swift` without the header no block is written, also on a device selection. Where VSXcode's own server runs, the selected device's SDK and triple reach SourceKit-LSP directly, a device switch needs no restart, and no settings are written.
- **What**: While the Swift extension is installed and enabled, the extension keeps a block of SourceKit-LSP arguments for the selected device at the front of the workspace's `swift.buildArguments` (`.vscode/settings.json`), whose `-Xswiftc` pairs the Swift extension passes to SourceKit-LSP: SDK path, target triple, framework search paths and XCTest overlay paths from the iOS simulator SDK for a simulator, or from the iOS device SDK for a physical device. For My Mac it removes the block. Other entries in `swift.buildArguments` are kept. When the block changes, the extension restarts SourceKit-LSP itself.
- If the Swift extension is not installed or is disabled, the block is not written and the generated package has no language server in the editor: the extension says so once per window, and build errors still reach the Problems view from the build tasks.
- Only the side of `#if targetEnvironment(simulator)` that matches the selected device is type-checked. To check the other side, select a device of that kind in the sidebar.
- **Don't manually edit the extension's block** (the `-Xswiftc` pairs from `-sdk` to `-enable-testing`). It is rewritten on the next Package.swift regeneration or device selection; entries of your own are kept, after it.
- The Swift extension also passes `swift.buildArguments` to its own `swift build` and `swift test` tasks for the generated package, so those build for the selected iOS destination. A `swift build` run in a terminal doesn't read VS Code settings and is unaffected.
- Earlier versions wrote `swift.sourcekit-lsp.serverArguments`; the extension moves its block out. A leftover value that VS Code flags as user-settings-only is ignored and can be deleted.
- If you switch Xcode versions (`sudo xcode-select -s ...`): with file-based language support, trigger a regeneration via the `Swift: Generate Package.swift from Xcode Project` command so the SDK paths refresh (only where the root's `Package.swift` carries the header: over one without it the command asks to replace the user's file). Otherwise, reload the window instead (the toolchain is read when the window opens); don't run the Generate command there.

### swift-format integration
- **What**: VSXcode bundles its own `DocumentFormattingEditProvider` for swift-format (binary auto-detection via Xcode's `xcrun --find swift-format` first, then Homebrew/PATH; workspace/project config file discovery; format-on-save support; lint mode).
- **Don't suggest the user install a separate swift-format extension.** It's already wired up.
- The Code Format sidebar panel is a webview that lets the user toggle individual swift-format rules. Configuration ends up in `.vscode/.swift-format` (JSON).

### Background builds for the editor
- **What**: VSXcode builds the selected scheme in the background, unsigned, into a folder of its own (`~/Library/Developer/VSCode/Index/<workspace key>/DerivedData`), for the editor's language support. When a file of a target the selected scheme does not build stays in front for 2 s, it builds a scheme that does (the one named like the target, or a scheme file that names it), found by asking `xcodebuild -showBuildSettings -json` which targets a scheme lists; its log says so (`[schemes] … the editor builds <scheme> for it`, or `no scheme builds <target>`). A Swift file of a local package the project lists as a folder that nothing serves (its tests, typically) gets one of the package's own scheme files built (`<package>/.swiftpm/xcode/xcshareddata/xcschemes`, or the user's own); a package that keeps no scheme for its tests, or one the project references as a package, leaves its test files with basic support, as Xcode builds no tests there either (`[schemes] no scheme of the package <name> builds <file>`). Picking another destination lets such a scheme go until the selected scheme has been built for it.
- **Don't tell the user to change the selected scheme to get language support for another target's files**: that happens by itself. The user's Build and Run still use the selected scheme.

### Workspace-state persistence
- **What**: Selected project, target, scheme, build configuration, simulator/device, Swift version, and strict-concurrency setting are persisted in VS Code workspace state (not in any file the user can edit). Auto-detected on first activation; the build configuration starts as Debug when the project defines it, else the project's first configuration. A stored build configuration the project no longer defines is replaced when the folder opens, by Debug or else the project's first configuration; VSXcode's log then holds a line that begins `[build-configuration]`. A stored simulator that the selected Xcode no longer lists as available (an Xcode update removes the simulators of old iOS versions) is replaced when the folder opens, by one of the same name or else an iPhone; VSXcode's log then holds a line that begins `[build-tasks] the simulator`.
- **Bundle id is NOT cached.** It's read live from the project file on every read, and from the freshly-built `.app/Info.plist` on every install/launch/terminate. Edits to `PRODUCT_BUNDLE_IDENTIFIER` take effect immediately with no resync step.
- **Don't try to write these to `.vscode/settings.json` or any other file.** They live in the extension's `BuildTaskConfig` workspace state.

### Xcode 26 Icon Composer (`.icon`) and synchronized-target loose resources
- **Applies with file-based language support only**, for the generated `Package.swift`.
- The extension auto-classifies `.icon` directories as `.copy` resources in the generated Package.swift.
- For targets using synchronized groups, loose non-source files (`.js`, `.css`, etc.) inside the target dir are auto-added as resources, mirroring xcodebuild's "include everything in the folder" semantics.

---

## Capabilities to leverage — use these instead of raw shell

### Build / run / debug

The extension contributes a custom `xcode-build` task type with four subtasks. When the user wants to build, run, or debug, **suggest invoking these tasks or the `vsxcode.sidebar.buildAndRun` command (`Cmd+R` / `F5`)** rather than constructing raw `xcodebuild` shell commands. They handle scheme detection, workspace- and scheme-isolated DerivedData (`~/Library/Developer/VSCode/DerivedData/<workspaceKey>/<schemeFolder>`, safe across parallel git worktrees, swept after 30 days unused), structured Run Records (see **Run records** below), simulator boot, app install via `xcrun simctl` / `devicectl`, app console output (`print()` / stdout / stderr — see **Console output** below), and lldb-dap debug session lifecycle.

| Task type | `task` value | What it does |
|---|---|---|
| `xcode-build` | `build` | Compile only. No install, no run. |
| `xcode-build` | `build-install` | Compile and install to simulator/device (not used for macOS targets). |
| `xcode-build` | `run-and-debug` | Launch the already-built simulator or device app in the console terminal (waiting for debugger on simulator; not used for macOS). Does not compile, install, or attach LLDB on its own — use `vsxcode.sidebar.buildAndRun` (`Cmd+R`) for the full build, install, launch and debug flow. |
| `xcode-build` | `test` | Run the selected target's tests (XCTest or Swift Testing) via `xcodebuild test`. |

Example `.vscode/tasks.json` entry:
```json
{
  "type": "xcode-build",
  "task": "build",
  "label": "Build",
  "group": { "kind": "build", "isDefault": true }
}
```

### Keybindings the user has wired up

When `vsxcode.buildTasksConfigured` is true (auto-set after first activation):

- **`Cmd+R`** → `vsxcode.sidebar.buildAndRun` (build, install, run, debug)
- **`Cmd+Shift+B`** → `vsxcode.sidebar.build`

Suggest these keybindings instead of "open terminal and run xcodebuild …" workflows.

### Commands the agent can invoke

User-facing commands (palette and programmatic):

| Command ID | Purpose |
|---|---|
| `vsxcode.createFromXcodeproj` | Generate Package.swift (Debug config; deprecated). Where file-based language support doesn't apply yet, this also switches the workspace to it for good, and over a `Package.swift` without the header it asks before replacing that file: run it only when the user asks for the generated package |
| `vsxcode.createFromXcodeprojWithOptions` | Generate Package.swift with QuickPick config selection; the same holds |
| `vsxcode.restartLanguageServer` | Restart the language server that serves the workspace (VSXcode's own, or with file-based language support the Swift extension's) |
| `vsxcode.generateBuildTasks` | Interactive build-task configuration wizard |
| `vsxcode.syncProjectFiles` | Catch the project file up with Swift files and Core Data models added, removed, renamed or moved while no window watched; adds what the project doesn't list (activation repairs but adds nothing) |
| `vsxcode.removeGeneratedPackageFiles` | Move a workspace off file-based language support: delete the generated `Package.swift` and VSXcode's settings block, then reload (refuses beside a project generated from a Swift package, with unsaved files, on an older toolchain) |
| `vsxcode.turnOffSwiftExtensionServer` | Where a root `Package.swift` of the user's own makes the Swift extension answer beside VSXcode: turn that extension's server off in this workspace, after a question |
| `vsxcode.turnOnSwiftExtensionServer` | Undo `vsxcode.turnOffSwiftExtensionServer` |
| `vsxcode.sidebar.changeProject` | Select a different `.xcodeproj` |
| `vsxcode.sidebar.changeTarget` | Select a different target within current project |
| `vsxcode.sidebar.changeScheme` | Select a different scheme |
| `vsxcode.sidebar.changeBuildConfiguration` | Pick the build configuration Build and Build & Run build: Debug, Release, or one the project defines. The editor's language support follows it (file-based language support keeps Debug); tests always build Debug |
| `vsxcode.sidebar.changeBundleId` | Edit `PRODUCT_BUNDLE_IDENTIFIER` in the project file |
| `vsxcode.sidebar.toggleDevBundleId` | Toggle the `-dev` bundle id suffix used for builds (optional boolean arg sets it explicitly; `enableDevBundleId`/`disableDevBundleId` are the sidebar's inline-button wrappers) |
| `vsxcode.sidebar.uninstallStaleAppsOnSimulator` | Uninstall orphan apps left on the selected simulator after a bundle id rename |
| `vsxcode.sidebar.selectSimulator` | Pick simulator or physical device |
| `vsxcode.sidebar.changeSwiftVersion` | Pick Swift compiler version (toolchain switch) |
| `vsxcode.sidebar.changeStrictConcurrency` | Set strict-concurrency level |
| `vsxcode.sidebar.build` | Build (same as `Cmd+Shift+B`) |
| `vsxcode.sidebar.buildAndRun` | Build & run with debugger (same as `Cmd+R`) |
| `vsxcode.sidebar.refresh` | Refresh sidebar UI |
| `vsxcode.sidebar.cleanDerivedData` | Delete this workspace's current scheme DerivedData tree, all schemes' for this workspace, saved Run Records (`Clean Run Records`), confirmed legacy shared DerivedData folders (if any), or the editor's own build folder and index, whichever is picked, after confirmation; refuses while a build/test/debug is active |
| `vsxcode.connectAgent` | Open the **Connect AI Agent** picker (✨ title-bar button) to view Copilot/Cursor auto-registration status, register VSXcode MCP for Claude Code (`--scope local`) or Codex CLI, copy user-level `~/.cursor/mcp.json` / `~/.claude/settings.json` hook snippets or `vsxcode check --json`, inspect read-only Xcode 27 `xcrun mcpbridge` status, or copy failure context / legacy prompt — writing zero files to the repository |
| `vsxcode.copyFailureContext` | Copy structured Markdown context for the workspace's latest failure (or latest run if resolved) from Run Records to the clipboard — ready to paste into an AI agent chat (also in the Xcode Build sidebar's `...` overflow menu) |
| `vsxcode.sidebar.copyAgentPrompt` | Copy the one-line legacy prompt linking this guide (`docs/AGENT_README.md`) to the clipboard (in the Xcode Build sidebar's `...` overflow menu) |

Invoke programmatically with:
```ts
vscode.commands.executeCommand('vsxcode.sidebar.build');
```
Or suggest the user run them from the Command Palette (`Cmd+Shift+P`).

### Sidebar UI

There's a "VSXcode" activity-bar item with two views when an Xcode project is detected:
- **Xcode Build** — Tree view showing current project, target, scheme, bundle ID, swift version, strict concurrency, build configuration, device. Each row is clickable to change the corresponding setting. The Bundle ID row reads from the project file (a formula such as the one Xcode 27's untitled app projects get, `devplaceholder.$(PROJECT_UNIQUE_VALUE:identifier).$(PRODUCT_NAME:rfc1034identifier)`, is shown as the id Xcode evaluates it to) and shows a warning when an app with the same product name but different bundle id is installed on the selected simulator (typically an orphan from a previous rename); an inline trash action on that row offers to uninstall it. That row also carries the Dev Bundle ID toggle as an inline button (`○`/`✓`) plus a `Dev: On/Off` marker in its description: when on, every `xcodebuild` invocation gets `PRODUCT_BUNDLE_IDENTIFIER=$(inherited)-dev`, so development builds install beside the shipping app. It never edits the project file.
- **Code Format** — Webview for swift-format rule configuration and the Homebrew install button.

When the user wants a Release build, or another configuration's, point them at the sidebar's **Build Configuration** row (`vsxcode.sidebar.changeBuildConfiguration`): never edit the scheme file or pass `-configuration` by hand. For the rest of the build setup too, suggest the sidebar instead of editing config files.

### Test integration

- The extension contributes a `vscode.TestController` whose tree is test target → class or suite → test. With Xcode 27 or later SourceKit-LSP lists every XCTest test of the project's test targets (classes on a project's own base class and methods in extensions included), and with 27.2 or later Swift Testing's suites and tests too; with file-based language support it scans a folder named after each test target. Each item's id is xcodebuild's identifier (`Target/Class/method`, `Target/Suite/test()`).
- With Xcode 27.2 or later a run on a simulator or the Mac reads `xcodebuild`'s result stream, so each test's result (Swift Testing's included) appears as it ends, with failure messages at their lines.
- Tests appear in the **Testing** sidebar (`testing` view). The user can run, debug, and view code coverage from there.
- Coverage uses `xccov` and surfaces inline in the editor.
- For test-related tasks, **prefer the Testing sidebar** over manually invoking `xcodebuild test`.

### Debug attachment

- Implemented via a `vscode.DebugConfigurationProvider` for `lldb-dap`.
- The `vsxcode.sidebar.buildAndRun` command (`Cmd+R` / `F5`) automatically builds, installs, launches and attaches the debugger; you do **not** need to write `.vscode/launch.json` entries by hand for normal app debugging.
- Auto-continues past SIGSTOP, internal-breakpoint stops, and initial attach stops on physical-device launches (gated on `configurationDone` ack to avoid races).
- On a physical device the attach hands lldb Xcode's shared-cache symbols for the device's iOS version; when they aren't on the Mac yet, VSXcode prepares them first with `xcodebuild -prepareDeviceSupport` (a cancellable **Preparing debug symbols** notification shows the copy progress, minutes over Wi-Fi). Don't tell the user to open Xcode for symbols unless VSXcode itself asked to — it does so only when the selected Xcode's `xcodebuild` lacks that option.

### Console output

- **`print()` output is supported.** Whatever the app writes to stdout/stderr is captured on every build-and-run (`Cmd+R` / `vsxcode.sidebar.buildAndRun`) with no setup:
  - **Simulator** — the app is launched with `xcrun simctl launch --console-pty --wait-for-debugger`; its output streams into the shared task terminal, the same panel that showed the `Build and Install` output. The simulator's screen appears in Device Hub on Xcode 27 and later (VSXcode asks Device Hub to bring that device to the front) and in Simulator.app on earlier Xcodes (VSXcode opens it).
  - **Physical device** — same terminal, via `xcrun devicectl device process launch --console`.
  - **macOS** — the app runs directly under lldb-dap, so its output goes to the **Debug Console** instead of a task terminal.
- For simulator and device runs the **Debug Console** carries only lldb messages — the app's own output is in the task terminal, not there.
- Simulator and device lines are prefixed with a wall-clock timestamp, e.g. `[2:26:21 PM] Hello from print()`. Strip the `[h:mm:ss AM] ` prefix before comparing output against expected strings.
- **Don't** run `log stream`, `xcrun simctl spawn <udid> log stream`, or a second `simctl launch --console` to see `print()` output — it is already in the terminal (or Debug Console on macOS) **and** captured automatically into the workspace's latest `launch` Run Record (see **Run records** below). Read the run record directly, or tell the user where to look.

### Run records (build, test, and app launch output)

Every build (`build`, `build-install`, `build-for-testing`), test run (Testing sidebar or `xcode-build` / `test`), and app launch (simulator, physical device, and macOS under `lldb-dap`) writes structured output under:

`~/Library/Developer/VSCode/Runs/<workspaceKey>/`

Nothing is written inside the repository. `<workspaceKey>` is `<folderName>-<first 12 hex chars of md5(path.resolve(workspaceRoot))>`; you can also find the workspace's folder by matching `"workspacePath"` inside `~/Library/Developer/VSCode/Runs/*/workspace.json`.

- **`latest.json`** — Atomic summary index (`schemaVersion: 1`) with:
  - `latest`: the most recent run summary (`id`, `kind`, `status`, `exitCode`, `schemeName`, `targetName`, `configuration`, `destination`, `bundleId`, `recordPath`, `logPath`, plus error/warning, pass/fail/skip, or line counts, and `crashReason` when an app paused or ended on a debugger crash).
  - `byKind`: latest summary per kind (`build`, `test`, `launch`).
  - `lastFailure`: most recent unresolved run with `status: "failed"`, automatically cleared once a newer run of the same kind finishes with `status: "passed"` (a clean user-stopped debug session that reached a running app records `"passed"` and clears prior launch failures; stopping before launch records `"cancelled"`).
- **`<runId>.json`** — Full structured record pointed to by `recordPath` (top-level metadata includes `projectFile`, `schemeName`, `targetName`, `configuration`, `destination`, `bundleId`, `devBundleId`, `xcodeVersion`, `status`, `exitCode`, `recordPath`, `logPath`, plus one kind-specific payload):
  - `build`: `action`, `errorCount`, `warningCount`, and deduplicated `errors` / `warnings` (`file`, `line`, `column`, `targetName`, `message`, `notes`).
  - `test`: `passed`, `failed`, `skipped`, failing test entries (`id`, `messages` with 1-based `file`/`line`), `tests`, plus `buildErrors` / `buildWarnings` when test compilation failed. Testing sidebar Run/Debug runs and `xcode-build` / `test` runs keep their `.xcresult` bundles under `DerivedData/<workspaceKey>/<schemeFolder>/Logs/Test/` so UI-test screenshots and attachments remain available; Testing sidebar Coverage runs write `DerivedData/<workspaceKey>/<schemeFolder>/coverage.xcresult` at the scheme root.
  - `launch`: `pid`, optional `crashReason` (captured immediately on `fatalError`, force-unwrap `nil`, array OOB, `assert`, `SIGABRT`, `EXC_BAD_ACCESS`, etc. while paused under `lldb-dap`, and preserved as `status: "failed"` when stopped), `logLineCount`, and `tailLines` (the last 50 timestamp-stripped app console lines; updated live while running).
- **`<runId>.log`** — Raw ANSI-stripped output stream pointed to by `logPath` (capped at 10 MB; `truncated: true` if exceeded). VSXcode keeps the 20 most recent runs per workspace, sweeps workspace trees unused for 30 days, and lets the user clear a workspace's saved logs anytime via **Clean DerivedData → Clean Run Records**.
- **One-click handoff:** The user can also run `vsxcode.copyFailureContext` (**VSXcode: Copy Failure Context for AI Agent** in the Command Palette, or **Copy Failure Context for AI Agent** in the Xcode Build sidebar's `...` overflow menu) to copy a bounded (<= 8 KB) Markdown summary of the latest failure, paused crash, or latest run directly to the clipboard.

### Format-on-save

- swift-format is the formatter. Format-on-save is supported through the contributed provider.
- The user can configure rules via the Code Format sidebar panel (which writes to `.vscode/.swift-format`).

---

## Editing the project file

A project in Xcode 27.2's JSON format keeps its structure in `<project>.xcodeproj/project.xcproj`, a JSON5 text you can edit directly, for example to change a build setting or a target membership. After an edit:

1. Run `xcrun xcprojformatter --update <project>.xcodeproj` to put the file back in Xcode's canonical layout. The formatter checks only the file's shape: it succeeds on a file Xcode refuses to open, such as one with a reference that names nothing.
2. Run `xcodebuild -list -project <project>.xcodeproj` and read its message, not just its exit code. `Unable to read project` means the edit broke the file — fix it before going on. `Could not resolve package dependencies` is about the project's packages, not the edit.

Don't check an edit with `xcodebuild -convert-project`: it converts the project to the other format in place. VSXcode picks up a saved edit like any other project-file change — the language support's build graph and the sidebar refresh, and with file-based language support the generated `Package.swift` is regenerated too.

Never leave both `project.pbxproj` and `project.xcproj` in the bundle: Xcode refuses to open it ("has multiple project definition files"). Switch formats in Xcode, which replaces one file with the other, rather than writing the other file by hand.

---

## Quick decision guide

Before doing one of these manually, check the table:

| You want to… | Use this instead of raw shell |
|---|---|
| Inspect targets, packages, schemes, or build settings | Call MCP `project` (or `which_targets` for file ownership) |
| Get fast Swift diagnostics on edited files | Call MCP `diagnostics` or run `vsxcode check --json` (uses live `sourcekit-lsp` when VS Code is open, plus `staleDependents`) |
| Build the app | Call MCP `build` (or `vsxcode check --build`), or run task `xcode-build` / `build` (`Cmd+Shift+B`) |
| Build, install, and run | Run command `vsxcode.sidebar.buildAndRun` (or `Cmd+R` / `F5`) |
| See the app's `print()` / stdout output | Open `byKind.launch.recordPath` from `~/Library/Developer/VSCode/Runs/<workspaceKey>/latest.json` for `launch.tailLines` (or `byKind.launch.logPath` for the full stream), or tell the user to check the shared task terminal (Debug Console on macOS); don't run `log stream` or `simctl spawn … log` by hand |
| Inspect the latest build or test failure | Call MCP `status`, read `~/Library/Developer/VSCode/Runs/<workspaceKey>/latest.json` and the `<runId>.json` it points to, or suggest the user run `vsxcode.copyFailureContext` |
| Run tests | Call MCP `test` (`action: "list"` / `action: "run"`), or use the Testing sidebar (task `xcode-build` / `test`) |
| Switch simulator/device, scheme, or build configuration | Call MCP `select` (when VS Code is open), or run `vsxcode.sidebar.selectSimulator` / `changeScheme` / `changeBuildConfiguration` |
| Update Package.swift to reflect a project-file change | Do nothing — with file-based language support the watcher regenerates the generated manifest automatically (one without the header is the user's own, and VSXcode never changes it unasked); otherwise there is no generated manifest, and the build graph refreshes by itself |
| Add a Swift file or Core Data model to a target | Call MCP `add_files` or run `vsxcode sync` (when VS Code is open, creating the file in the target folder also syncs automatically; synchronized folders need no entry) |
| Change a non-sensitive build setting | Call MCP `set_build_setting` (works on both `.pbxproj` and `.xcproj`, pre-validated before write) |
| Check an edit to `.pbxproj` or `project.xcproj` | Call MCP `validate` (runs `plutil` / `xcprojformatter`, plus optional `checkXcodebuild: true`), or run `xcrun xcprojformatter --update <project>.xcodeproj` then `xcodebuild -list -project <project>.xcodeproj` (see [Editing the project file](#editing-the-project-file)) |
| Format or lint Swift code | Run `vsxcode check --format --lint` (uses the workspace's effective config exposed in `status.swiftFormatConfigPath`), or save the file / invoke "Format Document" |
| Configure swift-format rules | Open the **Code Format** sidebar panel |
| Refresh SourceKit-LSP after Xcode version switch | Reload the window. With file-based language support, run command `vsxcode.createFromXcodeproj` instead, to regenerate Package.swift and the SourceKit-LSP arguments (only where `Package.swift` carries the header) |
| Language server misbehaves (stale or missing diagnostics) | Run command `vsxcode.restartLanguageServer` |
| Clean the build cache (stale build state, disk space) | Run command `vsxcode.sidebar.cleanDerivedData` and pick the scheme; pick the editor's build folder and index instead when the editor's own answers look stale — do not `rm -rf` DerivedData by hand |

---

## Things the extension does NOT do (so you should)

- It does not run `xcrun simctl boot` for arbitrary simulators outside the build flow — if you need a simulator booted independently, use the shell.
- It does not modify Swift code itself (other than via swift-format). Refactors, fixes, feature work — that's still your job.
- It does not manage Swift Package Manager dependencies (remote/local SPM deps come from the `.xcodeproj`; with file-based language support `Package.resolved` is written by SwiftPM during background index builds).
- It does not manage signing certificates, provisioning profiles, or App Store Connect interactions.
- It does not run `git` operations.

---

## Where to look in the workspace

| Path | Purpose |
|---|---|
| `Package.swift` | With file-based language support: generated, with the "Managed by VSXcode" header, and read-only from your perspective; one without that header is the user's own, which VSXcode keeps and you may edit. Without file-based language support there is none for the Xcode project (one without that header is a package of the user's own). |
| `.vscode/settings.json` | With file-based language support and the generated manifest, it holds the extension's SourceKit-LSP block at the front of `swift.buildArguments`. Leave that block alone; other entries are yours. Where VSXcode's own server runs, with the Swift extension installed, it holds VSXcode's `swift.excludePathsFromActivation` entries (`**/<package folder>/**`), one per local package subfolder that holds a `Package.swift` (not the workspace root), and `"swift.sourcekit-lsp.disable": true` only if the user ran `vsxcode.turnOffSwiftExtensionServer`; VSXcode writes nothing else there by itself. |
| `.vscode/.swift-format` | swift-format rule config (JSON). Edit via Code Format sidebar; raw edits also fine. |
| `.vscode/tasks.json` | Optional. Add `xcode-build` task entries here if you want explicit task definitions. |
| `<project>.xcodeproj/project.pbxproj` or `project.xcproj` | Source of truth for project structure: one or the other, never both. The extension reads it and (for Swift file and Core Data model create/delete outside synchronized folders, and the sidebar's settings) writes to it. |

---

## Version

This document describes VSXcode v4.2.0. Behavior is stable across patch versions; if a fundamental capability changes, this file will be updated.
