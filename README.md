# VSXcode

Lightweight Xcode project integration for VS Code — IntelliSense, build tasks, full debugging with breakpoints and console output on simulators, physical devices, and your Mac, and native swift-format code formatting. Single dependency: [LLDB DAP](https://marketplace.visualstudio.com/items?itemName=llvm-vs-code-extensions.lldb-dap), for debugging. It answers Xcode's own SourceKit-LSP from the project file, with nothing generated in your folder (Xcode 27 or later). For Xcode 26 and earlier it still has the deprecated [file-based language support](#file-based-language-support-deprecated): a generated `Package.swift` and settings, from which the [Swift extension](https://marketplace.visualstudio.com/items?itemName=swiftlang.swift-vscode) serves the project. It also configures build tasks that let you build, run, and debug iOS and macOS apps directly from VS Code.

### What's new in 4.0.0

**Swift language support with nothing generated in your folder.** With Xcode 27 or later, VSXcode runs Xcode's own SourceKit-LSP and answers it from the project file: which target each file belongs to, and the compiler arguments Xcode uses for it. No `Package.swift`, `.build` folder or SourceKit-LSP settings are written into your project; beside the Swift extension, the one thing written is an entry per local package folder in the workspace's settings (see **Beside the Swift extension** below). Completion, diagnostics, hover and go-to-definition work across your targets, test targets, local and remote packages, macros, Core Data classes and the sources Xcode generates, such as asset symbols, with or without the Swift extension. Older Xcodes keep file-based language support, now deprecated.

**Background builds for the editor.** So that imports of your other targets and packages resolve, VSXcode builds the project for the editor in the background: unsigned, into a folder of its own under `~/Library/Developer/VSCode`, alike for a simulator, a device and My Mac. Once a target has been built, the editor uses the compiler arguments Xcode used for it. It never touches your own build folder or a debug session, and waits while a build or test run of yours is under way. A file of a target your selected scheme doesn't build gets a scheme that builds it, and a test file of a local package gets the package's own test scheme, so those files get full support too.

**Moving an existing workspace.** A workspace that still holds the `Package.swift` VSXcode generated offers once to drop it for the new language support: **Remove and Reload** deletes the generated `Package.swift`, its `.build` and `Package.resolved`, and VSXcode's SourceKit-LSP settings; **Keep** leaves everything as it is. **VSXcode: Remove Generated Package Files** does the same later.

**Beside the Swift extension.** The Swift extension is now optional. When it is installed, VSXcode keeps that extension's own server off your project's local packages with one entry per package folder in the workspace settings, so each file gets one set of answers. Where a `Package.swift` of your own at the workspace root makes that extension answer too, **VSXcode: Turn Off the Swift Extension's Language Server Here** turns its server off in that workspace, when you choose.

**File-based language support is deprecated.** That is how earlier versions worked, and what Xcode 26 and earlier still use: a generated `Package.swift`, SourceKit-LSP arguments in the workspace settings, Core Data classes wired into that manifest, and the Swift extension's server with its `.build` folder. It gets fixes only: new features, such as the editor following a Release build and the Testing view's list of every test, need Xcode 27 or later without it. In this release the generated `Package.swift` lists each target's real files from the project, declares the local packages the project lists as folders, and writes only settings SwiftPM accepts, so it loads for projects where it used to fail. A `Package.swift` VSXcode didn't write is never replaced without asking, and a workspace you keep as a SwiftPM package gets no settings written.

**Opening a project writes only repairs to its project file.** When a folder opens, VSXcode adds no file the project doesn't list: files you create in VS Code are added as you create them, and **Sync Project Files to Xcode Project** adds those created elsewhere when you run it. It adds nothing in a synchronized folder, which Xcode compiles from the folder itself. And it keeps every Core Data model whose bundle exists: earlier versions removed models kept outside a folder named after their target, so the app built without them and failed when it loaded its stores. What still happens on open is repair: files and folders moved or renamed while VS Code was closed are followed, letter case is fixed, a Core Data model's versions are brought in step with its bundle, a model whose bundle is gone everywhere is removed (its entry would fail the build), and entries whose Swift files are gone are removed only when you say so.

**Release builds.** A **Build Configuration** row in the sidebar picks the configuration Build and Build & Run build: Debug, Release, or one your project defines. A bug that only shows in an optimized build can now be reproduced and debugged from VS Code, and the editor follows the choice, so `#if DEBUG` code reads as that configuration compiles it. Tests keep building Debug.

**Every test in the Testing view.** With Xcode 27 or later the Testing view lists every XCTest test of your test targets, as SourceKit-LSP finds them: classes on a base class of your own and test methods declared in extensions included, where earlier versions found only classes declared directly on `XCTestCase`. With Xcode 27.2 or later Swift Testing's suites and tests are listed and run too, and every test's result appears as it ends, with a failure's message at its line. Tests are grouped under their test target, and a target runs as a whole. The list is fetched when you open the view, so a window where you never open it does no extra work.

**Smaller changes:**

- **Mac-only projects without a Debug configuration** now get My Mac selected automatically, and **Configure Build Tasks** offers it.
- **File-based language support** now generates a `Package.swift` that SwiftPM accepts for projects whose only app target holds a `main.swift`, or whose target depends on an aggregate target.
- **Testing view results:** a test that passes when its test plan retries it shows as passed, a test that crashes shows as failed rather than skipped, and an XCTest failure reported at line 0 no longer drops the rest of the run's results.
- **Special characters in names:** project, scheme, target, build configuration, product, simulator and test names holding quotes, `$` or backticks are passed to tools as literal text (never evaluated by the shell), any build configuration your project defines can be picked, and a product name with a space no longer keeps the debugger from attaching on a device.
- **Build-setting evaluation:** the built app follows `PRODUCT_NAME` as Xcode evaluates it (nested references, `$(inherited)` and `$(CONFIGURATION)` included), and multi-word list settings (`OTHER_SWIFT_FLAGS`, `SWIFT_ACTIVE_COMPILATION_CONDITIONS`, `HEADER_SEARCH_PATHS`) split as Xcode splits them — multi-word items become separate arguments, quoted words lose their quotes while keeping spaces, and `**` and `dir/**/` search paths are walked.
- **Build & simulator reliability:** when an Xcode update removes the selected simulator, VSXcode selects one of the same name; simulator builds no longer force `-sdk` (which broke package macros); a build task whose folder is gone fails cleanly instead of hanging; and VSXcode's background builds ignore `~/.zshenv`.
- **Clean DerivedData & automatic cleanup:** **Clean DerivedData** offers the editor's build folder and index as a pick of its own, and the editor's folders for workspaces you haven't opened for 30 days are removed automatically.

### How It Works

Open a folder containing an `.xcodeproj` — whether its project file is `project.pbxproj` or Xcode 27.2's JSON `project.xcproj` — and the extension handles the rest:

1. **Gives the editor its Swift language support with nothing generated in your project folder.** With Xcode 27 or later, VSXcode runs Xcode's own SourceKit-LSP and answers its questions from the project file: which target a file belongs to, and the compiler arguments Xcode would use for it. Code completion, diagnostics, hover and go-to-definition work for the project's targets, with or without the Swift extension, and no `Package.swift` or `.build` folder is created. The one thing written is, beside the Swift extension, an entry per local package folder in the workspace's settings, which keeps that extension's own server off it (see **Beside the Swift extension** below). Older Xcodes, and folders that already hold a `Package.swift` VSXcode generated, keep the deprecated [file-based language support](#file-based-language-support-deprecated).
2. **Auto-configures build tasks** with sensible defaults (target, scheme, device/simulator). Bundle id is sourced live from the project file on every operation, so renames take effect immediately.
3. **Follows the run destination** so IntelliSense resolves the right SDK — the iOS simulator SDK for a simulator, the iOS device SDK for a physical device, or the macOS SDK when targeting My Mac — and switches when you do, without restarting the language server.
4. **Follows the project** — a changed project file, a file added to a synchronized folder, a changed build setting or Core Data model reaches the editor within a moment.
5. **Syncs project files to the Xcode project** — when `.swift` files or `.xcdatamodeld` model bundles are added or removed in a target directory while VS Code is open, the `.xcodeproj` is updated automatically (build file, file reference, group, and Sources-phase entries — plus the XCVersionGroup for model bundles). Swift files are matched by path, so a renamed or moved file or folder keeps its project entries and target memberships, and a new folder gets its group. Opening a folder adds nothing to the project, as Xcode doesn't: it follows files and folders moved or renamed while VS Code was closed, and asks before removing entries whose Swift files are gone; files created meanwhile join when you run **Sync Project Files to Xcode Project**.
6. **Resolves Core Data codegen in IntelliSense** — models using class/category codegen get their `NSManagedObject` subclasses generated with the same tool Xcode's build uses and fed to SourceKit-LSP, so generated types resolve without touching your model, project file, or repository — and regenerate automatically when you edit entities.
7. **Builds for the editor in the background** so that imports of other targets and of Swift packages resolve: VSXcode builds the project unsigned into a folder of its own, alike for a simulator, a device and My Mac, and waits while a build or test run of yours is under way.

**SwiftPM-generated projects** — an `.xcodeproj` made by `swift package generate-xcodeproj` (its object ids look like `OBJ_12`) sits beside the package's own `Package.swift`, so VSXcode asks when the folder opens, before changing anything. The dialog lists the exact files involved:

- **Use VSXcode fully** first copies each of those files that exists to a backup beside it (`project.pbxproj_backup`, then `_backup-2`, `_backup-3`… so no earlier backup is overwritten), then turns everything above on. With Xcode 27 or later the files are `.vscode/.swift-format` and the project file (`project.pbxproj` or `project.xcproj`), and, where the Swift extension is installed, the workspace's settings file (`.vscode/settings.json`, or the `.code-workspace` file you opened), into which VSXcode writes the entries that keep that extension off the workspace's packages: `Package.swift` stays the package's own, and VSXcode writes no SourceKit-LSP settings. With the deprecated [file-based language support](#file-based-language-support-deprecated) (Xcode 26 and earlier) they are also `Package.swift` and `.vscode/settings.json` (or your `.code-workspace` file), which VSXcode then generates and writes.
- **Keep it a SwiftPM package** leaves the workspace untouched and remembers the choice. The commands still work when you run them, and **Generate Package.swift** offers both options again, for file-based language support, so you can switch later.
- Closing the dialog changes nothing; it asks again the next time the folder opens.

### Sidebar

The extension adds a panel to the Activity Bar with configurable build settings:

- **Project** — select which `.xcodeproj` to use (when multiple exist)
- **Target** — select the build target
- **Scheme** — select the build scheme. The editor builds it in the background to know the other targets' modules; when a file of a target this scheme does not build stays in front, it builds a scheme that does (one named like the target, or one of the project's scheme files that names it), so that file gets full language support too; a test file of a local package the project lists as a folder gets the package's own test scheme built the same way, where the package keeps one
- **Bundle ID** — read directly from the project file; click to edit (writes `PRODUCT_BUNDLE_IDENTIFIER` back to it). The row shows the id a build actually produces, followed by the **Dev: On/Off** state, and carries an inline toggle button on the right (hover the row) — `○` turns dev mode on, `✓` turns it off. Also shows a ⚠ warning when an app with the same product name but a different bundle id is installed on the selected simulator — usually a leftover from a previous rename. Use the row's trash action to uninstall the orphan.
- **Swift Language Version** — read from the target's (or project's) `SWIFT_VERSION`; click to switch among the language versions the selected Xcode supports (writes back to the project file).
- **Strict Concurrency Checking** — shown when `SWIFT_STRICT_CONCURRENCY` is set on the target or project; click to switch between Minimal, Targeted, and Complete.
- **Build Configuration** — the configuration Build and Build & Run build: Debug (the default), Release, or another one your project defines. Release builds what you ship: optimized (`-O`, whole module), without `DEBUG`, with a dSYM beside the app, so a bug that only shows in a release build can be reproduced and debugged from VS Code. The debugger still attaches and stops at breakpoints, though optimized code steps less predictably and shows some variables as unavailable, as in Xcode. The editor's language support follows it too, as it follows the device, so `#if DEBUG` code reads as the chosen configuration compiles it (with the deprecated [file-based language support](#file-based-language-support-deprecated) the editor keeps reading Debug). Tests keep building Debug, as Xcode's Test action does. A configuration the project no longer defines is replaced by Debug (or else the project's first configuration) when the folder opens, and VSXcode's log says so
- **Device** — select **My Mac**, a connected physical device (USB or Wi-Fi), or an available iOS simulator (My Mac appears only for macOS-capable targets). When the selected simulator no longer exists (an Xcode update removes the simulators of old iOS versions), VSXcode selects one of the same name, or else an iPhone, the next time the folder opens

**Dev Bundle ID** appends `-dev` to the bundle id at build time (`com.example.MyApp` → `com.example.MyApp-dev`), so development builds install alongside the App Store build instead of replacing it. It's an `xcodebuild` setting override (`PRODUCT_BUNDLE_IDENTIFIER=$(inherited)-dev`) — the project file is never modified, so the shipping bundle id stays exactly as committed, and the suffix follows any later rename automatically. The dev and production apps are treated as an expected pair, never flagged as orphans of each other.

> **Note:** the suffix applies to every target the scheme builds. Projects with embedded app extensions (whose bundle ids must stay prefixed by the host app's) will be warned once, as those targets may fail to build or install. On physical devices the new id needs provisioning — automatic signing handles it via `-allowProvisioningUpdates`; manual profiles must cover the `-dev` id.

Title bar actions: **Build**, **Build & Run**, **Refresh**, **Sync Project Files to Xcode Project**, **Clean DerivedData** (deletes the current scheme's build cache, all schemes', or the editor's own build folder and index, whichever you pick, along with the workspace's Core Data codegen when present; it reports the disk space reclaimed and regenerates the codegen immediately), and **Copy Prompt for AI Agent** (copies a prompt that points your AI agent at the [agent guide](docs/AGENT_README.md)).

### Commands

| Command | Description |
|---------|-------------|
| **Swift: Generate Package.swift from Xcode Project** | Generates `Package.swift` using the Debug configuration with a diff view, and switches the workspace to the deprecated [file-based language support](#file-based-language-support-deprecated). |
| **Swift: Generate Package.swift from Xcode Project (with Options)** | Same as above but lets you choose Debug or Release configuration. |
| **VSXcode: Restart Language Server** | Restarts the language server that serves the workspace: VSXcode's own SourceKit-LSP, or the Swift extension's with the deprecated [file-based language support](#file-based-language-support-deprecated). |
| **VSXcode: Turn Off the Swift Extension's Language Server Here** | Where a `Package.swift` of your own at the workspace root makes the Swift extension answer beside VSXcode, turns that extension's server off in this workspace, after a question that says what it writes and what goes with it (see [Language Support](#language-support)). |
| **VSXcode: Turn On the Swift Extension's Language Server Here** | Undoes the command above. |
| **VSXcode: Remove Generated Package Files** | With Xcode 27 or later, where the workspace root holds a `Package.swift` with VSXcode's header: deletes that `Package.swift` and VSXcode's SourceKit-LSP settings and reloads the window, which then removes the package's `.build` folder and `Package.resolved` (see [Moving an existing workspace](#file-based-language-support-deprecated)). It refuses, and says why, while a project generated from a Swift package is in the folder, while files are unsaved, and with an older Xcode. In a workspace VSXcode's own server already serves, it removes a leftover settings block. |
| **Swift: Configure Build Tasks** | Manually configure build target, scheme, and device/simulator (bundle id is read from the project file). |
| **Swift: Sync Project Files to Xcode Project** | Catches the `.xcodeproj` up with Swift files and Core Data models added, removed, renamed or moved while the watchers weren't running, asking before it removes entries whose files are gone. Opening a folder makes the same repairs but adds nothing. |

### Language Support

With Xcode 27 or later (Swift 6.4), VSXcode starts Xcode's own SourceKit-LSP and acts as its build server, answering from the project file: nothing is generated in the folder, and no other extension is needed.

- **Other targets and Swift packages** resolve from a build VSXcode runs for the editor: the project as it is, unsigned, into a folder of its own per workspace under `~/Library/Developer/VSCode/Index/`. It is the same for a simulator, a physical device (no phone has to be connected) and My Mac, needs no signing and no account, and never touches your own build folder or a debug session. It runs when files have changed, waits while a build or test run of yours is under way, and stops the moment you start one. Your own Build compiles for itself, into its own folder. A project's script phases run in the editor's builds too, with `VSXCODE_EDITOR_BUILD=YES` in their environment, so a script can skip itself there.
- **Xcode's own compiler arguments** replace the ones read from the project file once a build has compiled a target, which covers what the project file doesn't say: `.xcconfig` values, header maps, the plugins of package macros. With them come the Swift sources Xcode generates for the target, so the symbols of asset and string catalogs (`ColorResource.myColor`) are known in the editor. When a catalog changes, the editor's build follows by itself, and the new symbols are known once it has ended.
- **Where Xcode's build delivers no module** — the first build of a workspace that stops at a declaration that does not compile, or builds that cannot start because the project's packages cannot be resolved — VSXcode asks the compiler for the modules itself, for the project's own targets and for the targets of its packages that a build has started on, so files that import them keep their answers. A module Xcode has delivered is never replaced: after an error in a target that was built before, the files that import it keep reading its last module, as in Xcode's own build, and see what was added beside the error once it compiles again.
- **Local packages' manifests** — the `Package.swift` of every package folder in the workspace gets completion, hover and diagnostics, checked as SwiftPM checks it: the language and package-description versions of its `swift-tools-version` line, against the selected Xcode's PackageDescription. A manifest needs no build, so it answers at once.
- **Beside the Swift extension** — that extension starts a language server of its own for a folder that holds a `Package.swift`, and every Swift file would then get its answers twice. So VSXcode adds one entry per package folder in the workspace (`**/<folder>/**`) to the workspace's `swift.excludePathsFromActivation`, which keeps that extension off them, and takes its entries out again when VSXcode's own language server stops serving the window. If that settings file is shared, a teammate whose editor uses the Swift extension's server for these packages (as with file-based language support) loses its answers for their files. To keep an entry out, set its value to `false` rather than deleting it: VSXcode leaves an entry whose value you changed, while a deleted one is written again. A `Package.swift` of your own at the workspace root is different: the Swift extension takes the whole workspace for that package, so some answers come twice (hover, completion, the outline). **VSXcode: Turn Off the Swift Extension's Language Server Here** writes `"swift.sourcekit-lsp.disable": true` to the workspace's settings, after a question, and **VSXcode: Turn On the Swift Extension's Language Server Here** removes it. With it off, the root `Package.swift` and any code of that package your Xcode project doesn't build get no answers, and the Swift extension stops finding the package's swift-testing tests. Don't commit that setting: it turns the Swift extension's server off for everyone who opens the repository, teammates without VSXcode included. VSXcode takes it back whenever its own server stops serving the window and writes it again when that server runs, until you turn it on again or change it yourself; turn it on before uninstalling VSXcode, which can't take it back after.
- **If VSXcode's language server can't start**, a warning says why and offers **Try Again** and **Generate Package.swift**. Nothing is generated unless you choose it.
- **After switching Xcode versions** (`xcode-select -s`), reload the window: the toolchain is read when the window opens.

### File-based language support (deprecated)

With Xcode 26 and earlier, and in a workspace whose root still holds the `Package.swift` VSXcode generated, the editor gets its language support as in earlier versions, from files in the workspace:

- **A generated `Package.swift`**, which the **Generate Package.swift** commands write too.
- **A block of SourceKit-LSP arguments** for the selected destination, in the workspace settings (`swift.buildArguments`).
- **Core Data classes wired into that `Package.swift`** (VSXcode's own server gets them directly).
- **The [Swift extension](https://marketplace.visualstudio.com/items?itemName=swiftlang.swift-vscode)'s SourceKit-LSP**, which runs on that package and leaves a `.build` folder and `Package.resolved` beside it.

All of it is deprecated: it gets fixes only, and new features, such as the editor following a Release build and the Testing view's list of every test, need Xcode 27 or later without it. Building, running, debugging, running tests and swift-format don't depend on it.

**Generate Package.swift** switches a workspace to it: with Xcode 27 or later it stops VSXcode's own language server, writes the settings and then the manifest, and the Swift extension takes over from there. A `Package.swift` of your own in the workspace root is left alone unless you run that command and confirm the diff. That holds with Xcode 26 or earlier too: VSXcode then generates nothing for the Xcode project there — no `Package.swift`, no SourceKit-LSP arguments, no Core Data classes — says so once, and **Generate Package.swift** shows the difference and asks before replacing your file.

**Moving an existing workspace.** A workspace that still holds the `Package.swift` VSXcode generated keeps using it. With Xcode 27 or later, VSXcode offers once to drop it: **Remove and Reload** deletes the generated `Package.swift` and VSXcode's SourceKit-LSP settings, reloads the window, and then removes the package's `.build` folder and `Package.resolved`, unless a `Package.swift` is back in the folder by then; **Keep** leaves everything as it is, and the offer doesn't come again in that workspace. With unsaved files open nothing is removed, since reloading the window would lose their changes; save them and choose it again. **VSXcode: Remove Generated Package Files** does the same at any time, and in a workspace VSXcode's own server already serves removes a leftover settings block. Only what VSXcode generated goes: a `Package.swift` of your own, a package's own files, and launch configurations the Swift extension wrote for an executable stay, and nothing goes while a project generated from a Swift package is in the folder.

#### What the generated Package.swift holds

With file-based language support, unless the workspace root holds a `Package.swift` that VSXcode did not write (see above), and whenever you run a Generate command:

- Detects the first `.xcodeproj` in the workspace (or lets you pick when multiple exist) and reads its project file, `project.pbxproj` or `project.xcproj`.
- Extracts Swift tools version, platform deployment targets, targets, and product metadata.
- Gives each target the Swift files the project gives it: a target whose folder holds exactly those keeps its folder, as before; another names the folder that holds its files, lists them (a synchronized folder as a folder, so a file you create there joins it) and excludes the rest. A file two targets share goes to the one with the most files.
- Resolves resource file paths on disk relative to the target directory, for a target that keeps its folder.
- Declares the Swift packages the project uses and ties each product a target links to its package: remote ones with their requirement, local ones by their path, also a local package the project lists as a plain folder (as Xcode shows one dragged into the project).
- Includes per-target Swift settings translated from the target's build settings — `.swiftLanguageMode`, `.define`, `.enableUpcomingFeature`, `.enableExperimentalFeature`, `.defaultIsolation`, `.strictMemorySafety`, `.treatWarning`, `.treatAllWarnings` and `.interoperabilityMode`, falling back to `.unsafeFlags` where the tools version has no first-class form — plus preprocessor definitions with a value (as C settings), linked system frameworks, resources, header search paths, target dependencies, and excluded files. Build-setting references in these values (`$(SRCROOT)`, a setting of your own) are followed as Xcode follows them, and a setting SwiftPM would refuse the whole manifest for is left out, with a line in the output channel.
- Runs Core Data class generation (momc) for targets with `.xcdatamodeld` models and wires the generated sources into the manifest, so codegen types resolve in IntelliSense.
- Automatically configures SourceKit-LSP for the selected destination through the workspace's `swift.buildArguments` — the iOS simulator or device SDK (SDK path, target triple, framework search paths), or the host macOS SDK when targeting My Mac — keeping any build arguments of your own, and restarts the language server when they change.
- Shows a diff view before overwriting when run manually from the command palette — except right after choosing **Use VSXcode fully** for a SwiftPM-generated project, whose files were just backed up.

### Build Tasks

Build tasks are integrated directly into the extension — no shell scripts, `tasks.json`, or `launch.json` files are written to the workspace.

- Uses VS Code's `TaskProvider` API to provide build, build-install, run-and-debug, and test tasks.
- Full debug support with breakpoints and `print()` console output for **simulator**, **physical device**, and **macOS** builds. Simulator and device output streams into the task terminal (the same panel as the build output), with each line prefixed by a wall-clock timestamp; the Debug Console shows only LLDB messages on those runs.
- Simulator debugging uses `simctl launch --console-pty --wait-for-debugger` with LLDB DAP attach. The simulator's screen is shown in **Device Hub** on Xcode 27 and later (the device is brought to the front through Device Hub's `devices://` URL) and in **Simulator.app** on Xcode 26 and earlier, whichever the selected Xcode ships.
- Physical device debugging uses `devicectl --console --start-stopped` with LLDB DAP remote-ios attach. Supports USB and Wi-Fi connected devices (requires Xcode 15+). Code signing uses the project's existing settings from Xcode. Before installing, VSXcode checks that Xcode's symbols for the device's iOS version are on this Mac (Xcode 27's per-architecture folder and the earlier flat layout are both recognized); when they aren't, it prepares them with `xcodebuild -prepareDeviceSupport` under a cancellable notification so the debugger attaches with system symbols, and a re-run started during that copy waits for the same copy. On an Xcode whose `xcodebuild` lacks that option, VSXcode asks you to open Xcode with the device connected instead. Xcode 27's devicectl lists simulators alongside hardware in its JSON version 5 output; VSXcode reads that format and keeps only physical devices, and reads earlier devicectl output as before.
- macOS debugging launches the built `.app` directly under LLDB DAP (`request: launch`) — no simulator boot or install step; the app's output streams to the Debug Console.
- The selection (project, target, scheme, build configuration, device) is stored in VS Code's workspace state (persists across sessions).
- Build and Build & Run build the configuration picked in the sidebar, Debug unless you pick another, and install the app from that configuration's products folder (`Release-iphonesimulator`, `Release-iphoneos`, `Release` for the Mac). Release builds every architecture (its *Build Active Architecture Only* is No), so a Release build for a simulator compiles both arm64 and x86_64 and takes about twice as long. A project whose Release signs for distribution by hand builds, but can't be installed or debugged on a device, as with Xcode's own Run in Release.
- Build output is colorized: errors in red, warnings in yellow.
- Your build products are isolated per scheme under `~/Library/Developer/VSCode/DerivedData/`; the editor's own build folder and index are kept per workspace under `~/Library/Developer/VSCode/Index/`, and are removed for a workspace no window has opened for 30 days (they are rebuilt when it is opened again). The **Clean DerivedData** title-bar action offers the current scheme's tree, all schemes' and the editor's folder, and deletes the one you pick, along with the workspace's Core Data codegen when present, after confirmation. Cleaning a scheme leaves the editor's folder alone, so the editor keeps its answers; it reports the reclaimed disk space and regenerates the codegen immediately.
- After a successful macOS build, the `.app` wrapper's mod date is bumped so the Dock/Finder icon cache picks up app-icon changes — incremental builds rewrite the bundle's contents without touching the wrapper, which otherwise leaves a stale icon on long-lived build trees.

### Code Format (swift-format)

A dedicated Code Format panel in the sidebar provides native [swift-format](https://github.com/apple/swift-format) integration — the formatter bundled with Xcode. No extra tools to install.

- **Format on Save** — automatically formats Swift files when saving using `swift-format format`.
- **Lint Mode** — shows swift-format violations as diagnostics in the Problems panel using `swift-format lint`.
- **18 formatting options** — indentation, line length, line breaks, trailing commas, and more. All configurable from the sidebar with true/false dropdowns and number inputs.
- **43 rules** organized into Format Rules (21 auto-fix rules) and Lint Rules (22 report-only rules). Each rule has a toggle, description, default state, and reset button.
- **Per-section controls** — enable/disable all rules in a section with a single toggle. Partial state indicator when some rules are enabled.
- **Global / Local profiles** — Global profile shares formatting options and rules across all projects. Local profile keeps settings per-project. Switch between them with an option to save local changes to global.
- **Config file sync** — settings auto-generate `.vscode/.swift-format`. Manual edits to the config file are synced back to the UI.

### Testing

XCTest and Swift Testing in the VS Code Testing sidebar: tests are listed under their test target and run with `xcodebuild`.

- **Every test in the project** (Xcode 27 and later): SourceKit-LSP lists each XCTest class and method of the test targets, classes on a base class of your own and methods declared in extensions included, and the list follows saved changes. With Xcode 27.2 and later it lists Swift Testing's suites and tests too, under their display names. With the deprecated [file-based language support](#file-based-language-support-deprecated) the Testing view finds classes declared directly on `XCTestCase` in a folder named after the test target.
- **Live results** (Xcode 27.2 and later, on a simulator or My Mac): each test's result appears as it ends, Swift Testing's included, read from `xcodebuild`'s result stream. A failure's message is placed at its line, a known issue passes, a disabled test is skipped, and a parameterized test fails if one of its arguments does. A test the list doesn't show, such as a method a subclass inherits, is added when the run reports it.

- **Run, Debug, and Coverage** profiles in the Testing sidebar, powered by `xcodebuild test`.
- **Test debugging with breakpoints** — the Debug profile builds for testing, arms an LLDB DAP attach, then runs `test-without-building` so the debugger catches the test host as it launches: by process id on simulators, by name with `--waitfor` on physical devices. Tests on My Mac run without a debugger.
- **Code coverage** — the Coverage profile enables `xcodebuild -enableCodeCoverage`, then parses the xcresult via `xcrun xccov` to show per-file percentages and per-line green/red gutter annotations.
- **Test results** in the Testing sidebar with pass/fail/skip status, durations, and failure messages with source locations. Runs on a physical device and with an earlier Xcode read XCTest's console output only, so Swift Testing results don't show there.

### Keyboard Shortcuts

| Shortcut | Context | Action |
|----------|---------|--------|
| ⌘R | Build tasks configured | Build, install, and launch with debugger attached |
| ⌘⇧B | Build tasks configured | Build (or build-for-testing when a test target is selected) |

### AI agent usage

Working with an AI coding assistant in a Swift project that uses VSXcode? Click **Copy Prompt for AI Agent** (✨) in the Xcode Build view's title bar and paste the prompt into your agent's chat. It points the agent at [docs/AGENT_README.md](docs/AGENT_README.md) as published for your installed version, and names your selected project and scheme. The guide documents what the extension does automatically (so the agent doesn't duplicate the work) and how to invoke its build/run/debug/test capabilities (so the agent uses the wired-up tasks instead of constructing raw `xcodebuild` commands).

### Dependencies

- [LLDB DAP](https://marketplace.visualstudio.com/items?itemName=llvm-vs-code-extensions.lldb-dap) — automatically installed as a dependency. Debugs the app on simulators, devices and your Mac.
- [Swift for VS Code](https://marketplace.visualstudio.com/items?itemName=swiftlang.swift-vscode) — not installed automatically, and not needed with Xcode 27 or later, where VSXcode runs SourceKit-LSP itself. With the deprecated [file-based language support](#file-based-language-support-deprecated) it provides the code completion and diagnostics, from the generated `Package.swift`; without it there VSXcode still builds, runs, debugs, tests and formats, and tells you once per window that the editor's language support needs it.

### Installation

- Install from the VS Code Marketplace (search for `VSXcode`).
- Install the bundled package directly: `code --install-extension vsxcode-4.0.0.vsix`.
- VS Code UI alternative: **Extensions → … → Install from VSIX…** and pick the packaged file.

#### Build from source

```bash
npm install              # install dependencies
npm run package          # runs tsc build and produces vsxcode-<version>.vsix
code --install-extension vsxcode-4.0.0.vsix
```
