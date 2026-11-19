# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Build Commands

- `npm run compile` — Build TypeScript from `src/` to `out/`
- `npm run watch` — Rebuild on file changes
- `npm run package` — Package as `.vsix` for distribution
- `npm run release` — Publish the current version to the Marketplace and tag it. Refuses, listing every
  reason, unless the branch is a clean `main` that matches `origin/main` and `v<version>` exists neither
  locally nor on origin; then runs `npx vsce publish` (which compiles first through `vscode:prepublish`),
  creates the annotated tag `v<version>` at that commit and pushes it. `npm run release -- --dry-run` runs
  the checks and prints the commands without running them.
- `npm run test:flag-parity` — Build a fixture Xcode project with `xcodebuild`, generate a
  `Package.swift` from the same pbxproj, build that with SwiftPM, and diff the
  semantics-affecting flags the two toolchains pass to the Swift compiler. **Re-run after
  every Xcode upgrade**: the flag table in `src/types/swiftSettingFlags.ts` is transcribed
  from Xcode's `Swift.xcspec` and rots when Apple changes it. Requires a full Xcode; runs
  entirely in a temp directory.
- `npm run test:pbxproj` — Run every exported pbxproj parser, plus a fixed set of pbxproj writer
  edits, over the fixtures in `scripts/fixtures/pbxproj/` and diff the results against the
  reviewed goldens in `scripts/fixtures/pbxproj/goldens/`. Each fixture must pass `plutil -lint`
  with and without its comments, every entry must reproduce the commented golden when the comments
  are stripped (the script's `COMMENT_FREE` table lists the entry families and must cover every one
  recorded), and every writer edit's output must lint. `npm run test:pbxproj -- --update` rewrites
  the goldens — review that diff. Setting `VSXCODE_PBXPROJ_CORPUS=<file listing project.pbxproj
  paths>` and `VSXCODE_PBXPROJ_CORPUS_GOLDENS=<directory outside the repo>` also runs the parsers
  and four writer edits over local projects, printing counts and list indexes only; those goldens
  hold private project data, so the script refuses a directory inside the repository.
- `npm run test:xcproj` — Check that VSXcode's JSON5 reader (`src/parsers/xcprojText.ts`) reads Xcode 27.2's JSON
  project file (`project.xcproj`) the way Xcode's own reader does. It runs over the fixtures in
  `scripts/fixtures/xcproj/` (each pbxproj fixture converted by `xcodebuild -convert-project xcproj` and
  stored as Xcode wrote it, plus `json5-syntax`, a hand-written project in the JSON5 syntax Xcode accepts)
  and over a table of syntax cases embedded in a valid project. Every case must get the verdict
  `xcprojformatter` (Xcode's own reader) gives, live, and every accepted value must match plutil's, except
  where plutil differs from Xcode: a duplicated key, where Xcode keeps the first and plutil the last, and
  `Infinity`/`NaN`, which only Xcode accepts. Every node's offsets must re-read to its value. Then the lowering
  into the project index (`src/parsers/xcprojIndex.ts`): for every valid fixture, including `features` (every
  construct the lowering handles, in `xcprojformatter`'s canonical form), what VSXcode reads from the index must
  equal what it reads from Xcode's own `xcodebuild -convert-project pbxproj` of the file on a temp copy (offline;
  result bundles kept in the temp folder); every `invalid-*` fixture, one fault each, must be refused by Xcode and
  by the reader, for the reason its header names; `json5-syntax` must lower exactly as its canonical form does; and
  every parser's output must match the reviewed goldens in `scripts/fixtures/xcproj/goldens/`. The JSON writer's
  cases (each operation, the sync's sequences, path edge cases, membership forms, declines undoing only their
  change, new handles, a hand-written CRLF project, 300 adds into a 5,000-file project within 5 s) must each read
  back with the expected change, keep every other id, be left unchanged by `xcprojformatter` and convert. So must the
  Core Data cases (add, refresh, move, remove, declines) and the build-setting cases, whose values are read back from
  Xcode's own conversion of the output, each differing from the input only inside its edited spans. Last, the
  definition file (`src/utils/projectFile.ts`): which of `project.pbxproj` and `project.xcproj` a bundle resolves to
  (both, neither, backups beside it ignored); `writeProjectFile` writing only into the file that was read and never
  creating one (a switched, doubled, missing or vanishing file gives false and changes nothing, a shorter text truncates);
  and whether a JSON project needs a newer Xcode than the selected one.
  `npm run test:xcproj -- --update` rewrites the goldens — review that diff. Requires Xcode 27.2 or later;
  **re-run after every Xcode upgrade**.
- `npm run test:file-sync` — Run the compiled Swift and Core Data sync watchers in plain Node, with
  `vscode` stubbed, against the Xcode-format project in `scripts/fixtures/file-sync/`, then against Xcode's
  JSON conversion of it (`scripts/fixtures/xcproj/FixtureApp.xcproj.txt`). Each scenario lays the project and
  `sources.json` out in a temp directory, applies real file operations, fires the watcher events VS Code
  would deliver (creates before deletes), and reads the result through `plutil`: the entries a scenario
  names must change as stated, and every other Swift file reference and Core Data model must stay
  unchanged, ids included. The JSON run reads its result through Xcode itself (`xcodebuild -convert-project
  pbxproj` on a copy beside the project, then the same `plutil` read), so a result Xcode can't open fails;
  Xcode's conversion draws new ids for file elements, so that run compares by resolved path, targets and
  settings, and translates the entry ids a scenario's result names. JSON-only scenarios cover declined
  edits: the rest of a batch lands, and a repair's adds and removals and a Core Data add or move count only
  what landed. The JSON run needs Xcode 27.2 or later.
- `npm run test:swiftpm-project` — Run the compiled extension's `activate()` in plain Node against a stubbed
  `vscode` (the harness in `scripts/lib/extension-harness.js`, one child process per activation, shared with
  `test:language-support`), on temp workspaces, to check the SwiftPM-generated project prompt and the mode a
  workspace gets. The harness always puts its stand-in in place of the client library, so no scenario starts a real
  SourceKit-LSP. The scenarios about package mode run with `scripts/lib/xcrun-shim.js` first on the child's `PATH`,
  an `xcrun` that finds no `sourcekit-lsp`, so the rule gives package mode by the toolchain, as on an older Xcode;
  the others run in the mode the rule gives their folder. A project with SwiftPM's `OBJ_n`
  ids gets a modal choice before VSXcode changes anything: **Use VSXcode fully** backs up the files VSXcode
  would change and turns everything on; **Keep it a SwiftPM package** leaves the workspace untouched and is
  remembered; dismissing asks again on the next open. The Generate command offers the same choice, and an
  ordinary project behaves as before, including one created deeper in the tree after the folder opens; a
  SwiftPM-generated project in the JSON format lists and backs up `project.xcproj`. The same harness checks the
  extension's handling of the project file: a setting command writes only a changed text, which
  `xcprojformatter` leaves as it is; a bundle id formula (as Xcode 27's untitled app projects have) opens in the
  edit box as written, with the resolved id noted in its prompt; the selection's product name is the one Xcode
  builds by (a target whose `productName` field says `MyApp` and whose `PRODUCT_NAME` is `$(TARGET_NAME)` gets the
  target's name), a name stored by an earlier version is corrected when the workspace opens, and it follows a
  `PRODUCT_NAME` edited in the project file; the device picker opened while the sidebar's
  data is dropped (a project-file change with the view not drawn) still lists My Mac; picking a device keeps the
  sidebar's data in place; a project file appearing in a package checkout, or the workspace project's own file
  saved atomically, changes nothing; a second definition file in the bundle is reported once, in Xcode's words,
  after a 1 s re-check; and the switch to the JSON file refreshes once. And the Swift extension being optional:
  with `vscode.extensions.getExtension` giving nothing for it (the harness's `missingExtensions`), package mode
  generates `Package.swift`, writes none of the settings that are the Swift extension's (a block an earlier version
  left in its server arguments stays where it is), shows no warning and one notice with **Show Extension** and
  **Don't Show Again**, also after a second configuration in the window; Show Extension runs `extension.open` with
  its id; Don't Show Again holds in a later activation (the harness keeps global state in a file for that scenario);
  when the harness reports the extension as newly there the settings block is written, once, and in a workspace
  kept as a SwiftPM package nothing is; a device picked there, or the build-task wizard run there, with the Swift
  extension or without, stores the selection and writes no settings. And package mode undoing what the
  in-memory mode wrote: where workspace state says VSXcode turned the Swift extension's language server off and the
  workspace's `swift.sourcekit-lsp.disable` is still on, the pass writes the destination's arguments, then removes
  the entry, runs no `swift.restartLSPServer` (which the same workspace without the entry does run) and clears the
  mark; an entry VSXcode did not write is left alone and logged once; a mark whose entry is gone or changed is only
  cleared; a removal VS Code refuses keeps the mark. And a manifest VSXcode did not write, in package mode: on the
  ordinary project with a `Package.swift` of the user's own (given the Mac as a second platform, so that My Mac can
  be picked) and a block of VSXcode's already in the settings, the opening, a project-file change, a model-contents
  change, a simulator pick, a pick of My Mac and the wizard leave the manifest byte for byte, write no setting and
  restart nothing; the log says so once per window and a notice once per workspace, whose button runs the Generate
  command; declined at the difference that command writes nothing; accepted, it writes the block once, after the
  question and while the root's manifest is not yet VSXcode's, after which the same events regenerate, write the
  block and, for the Mac, remove it; the Swift extension appearing writes nothing there; and a SwiftPM-generated
  project used fully is not kept (the harness records with each setting whether the root's manifest carried
  VSXcode's marker). And the mode itself (`src/utils/languageMode.ts`): the rule
  for every combination of manifest (none, the user's own, VSXcode's, by its marker line) and toolchain; a project
  with no `Package.swift` gets none, no settings and VSXcode's own language support; with VSXcode's manifest in the
  folder everything is as before and the client library is never asked; a manifest of the user's own stays byte for
  byte, also when the start fails, which brings one warning with **Try Again** and **Generate Package.swift** and
  generates nothing, after which a project-file change, a device pick and the wizard start nothing and the restart
  command starts; with nothing selected (a target that builds for no listed destination) nothing starts or warns,
  and the selection the wizard stores starts the support and with it the watch on the Swift extension; a
  project-file change delivered at the moment auto-configure stores its pick is read by activation's own start, the
  only one; a Generate command in an in-memory window stops the support and writes the settings before the manifest
  (the harness records with each setting whether the root held a `Package.swift`), after which the window and the
  next one are in package mode, and declined at the diff prompt it changes nothing; a SwiftPM-generated project
  used fully from memory is asked with two files, backs up those, leaves `Package.swift` and the settings, and
  keeps the choice under a key of its own, so that a window in package mode asks again with the four files before
  it replaces the manifest; Generate there asks with the four files and ends the mode, with "fully" as with "keep";
  a workspace kept as a SwiftPM package, or dismissed, starts nothing, and kept it does not look `sourcekit-lsp` up
  (the shim writes the lookups down); and the restart command in each mode. Requires a full Xcode, since activation
  runs `xcodebuild -list` and lists simulators, and Xcode 27.2 or later for the JSON cases.
- `npm run test:sidebar` — Run the compiled sidebar provider in plain Node against a stubbed `vscode`, on a temp copy of
  the JSON SyncApp fixture: two Swift version changes, each followed by the refresh the project-file watcher makes, with
  chosen `xcodebuild -list` calls delayed so two loads overlap and the older finishes last (and the controls: the newer
  last, no overlap). The Swift Language Version row must end on the value the file holds and never go blank, a written
  value must show at once without a load, a command during a reload must wait for that load rather than start one, one
  acting on the selection must wait for the newest running load, also one that overtakes the awaited one, and no load
  may run more than one first-launch check; with no Xcode identity, a first-launch pass must not be shared. Requires a
  full Xcode.
- `npm run test:toolchain` — Run the compiled toolchain helpers in plain Node under every Xcode found among
  `/Applications/Xcode.app` and `/Applications/Xcode_26.app` (override with a colon-separated
  `VSXCODE_XCODE_APPS`), selecting each through `DEVELOPER_DIR`: the detected version, the simulator UI it
  picks (Device Hub from Xcode 27, Simulator.app before) and the reveal snippet's shape; devicectl device-list
  parsing over placeholder documents in both JSON shapes; and the supported-language-mode probe under both
  compiler wordings, live and recorded; and `xcodebuild -prepareDeviceSupport` live under each Xcode (the
  capability is reported, an unknown device is rejected once its search times out, an abort kills xcodebuild).
  Requires a full Xcode. **Re-run after every Xcode upgrade** together with `test:flag-parity`.
- `npm run test:debug-stops` — Run the compiled lldb-dap stop classifier (`src/utils/debugStops.ts`) over stop
  bodies recorded from real sessions: the device-launch artifacts it must resume (SIGSTOP, negative-id internal
  breakpoints, a no-reason initial-attach stop) and the user stops it must never resume (breakpoint, step, a pause
  that lldb-dap reports exactly like the launch SIGSTOP, crashes, anything unrecognized), plus the pending-request
  transitions. Needs no Xcode.
- `npm run test:device-support` — Run the compiled device-symbols lookup (`src/utils/deviceSupport.ts`) over
  temp folders in both layouts Xcode uses under `~/Library/Developer/Xcode/iOS DeviceSupport` (flat up to
  Xcode 26, per-architecture from Xcode 27), the partial states a copy leaves behind, and every device folder
  in this Mac's real tree; and the `xcodebuild -prepareDeviceSupport` output parser over transcripts recorded
  from Xcode 27.0 and 26.6, whole and cut mid-line. Needs no Xcode.
- `npm run test:agent-guide` — Run the compiled agent guide link builder (`src/utils/agentGuide.ts`) over the
  repository URL forms `package.json` may use; check that this repository's `package.json` links
  `docs/AGENT_README.md` at `v<version>` and that the guide exists at that path; and check the copied prompt
  stays on one line, naming the selected project and scheme only when there is a selection. Needs no Xcode.
- `npm run test:sourcekit-lsp` — Run the compiled SourceKit-LSP argument builder (`src/utils/sourceKitLSP.ts`): the
  simulator list must stay what earlier versions wrote, the device list must name the iPhoneOS platform, and a
  stored value must compare equal only to the same list. Merging into `swift.buildArguments` must strip every block
  VSXcode wrote (any destination, Xcode or deployment version) and nothing else, keep the user's own arguments in
  order, carry the user setting over while the workspace has no value, and leave a value that isn't a list of
  strings alone. Under every Xcode found among `/Applications/Xcode.app` and `/Applications/Xcode_26.app` (override
  with a colon-separated `VSXCODE_XCODE_APPS`), every path in both lists must exist, and probes type-checked with
  `swiftc`, the lists after a host `-target` as SwiftPM passes them, must reach the `#else` of
  `#if targetEnvironment(simulator)` under the device list only and resolve `import XCTest` under both with the
  test targets' simulator search paths. Requires a full Xcode. **Re-run after every Xcode upgrade.**

- `npm run test:build-commands` — Check the xcodebuild flags the build commands pass for a destination
  (`src/utils/destination.ts`, `src/generators/buildTasks.ts`): a simulator or a device is named by
  `-destination "id=…"` alone, in the flag list and in each of the four command lines, with no `-sdk`; a device
  keeps `-allowProvisioningUpdates`; My Mac's flags are unchanged. Then, under Xcode 27 or later, it builds the
  SwiftUI fixture for a simulator with those flags and requires that the build request Xcode records overrides
  no `SDKROOT` (the override reaches package macro targets and breaks them on the simulator); a control build
  with `-sdk iphonesimulator` put back must show the override. The first half needs no Xcode; the build needs a
  full Xcode 27 or later and a simulator on iOS 27 or later, and is reported as skipped under an older Xcode.
- `npm run test:product-name` — Check that VSXcode names a target's product as Xcode does
  (`src/utils/productName.ts`). For sixteen variants of the Xcode 27 app fixture's `PRODUCT_NAME` (the template's
  `$(TARGET_NAME)`, literals, curly braces, text around a reference, `$(PROJECT_NAME)`, `c99extidentifier`, a value set
  at the project only or inherited from it, another setting of the target's or the project's, one value per
  configuration), each laid out under a project file of another name, the selected Xcode is asked for the setting
  (`xcodebuild -showBuildSettings`) and VSXcode must give the same, which is never the target's `productName` field
  (`MyApp` in that fixture). For the four variants VSXcode cannot evaluate from the project file (a name defined
  nowhere in it, alone or with text; `rfc1034identifier`; no value anywhere) it must give that field, and the check
  prints what Xcode says beside it. Requires a full Xcode; **re-run after every Xcode upgrade**.
- `npm run test:build-graph` — Check that the build graph (`src/buildServer/buildGraph.ts`) gives each target the
  module name, Swift sources and compiler arguments Xcode itself uses. It builds for testing, with signing off: the
  fixture in `scripts/fixtures/build-graph/` (an app, four frameworks, unit tests and a local package, in the JSON
  format) for a simulator, for a generic iOS device and, through its multi-platform framework, for My Mac; the
  SwiftUI fixture for a simulator and for My Mac; the flag-parity fixture at Swift 6.0 and 5.0. For every target of
  the project Xcode compiled, its Swift driver line and file list must agree with the graph on the module name, the
  source set, the semantic flags (flag parity's families plus `-parse-as-library` and `-enable-testing`), the SDK,
  the triple and every search path, and `swiftc -typecheck` must pass with the graph's arguments; the fixture's
  files don't compile when a file Xcode leaves out is added or a condition is missing. The fixture's recursive
  header search path is given more folders than the 1,024 Xcode takes from one. It also holds Core Data model
  bundles in four places (a synchronized folder its target owns, the same but in the target's exclusions, another
  target's folder that lists it for this one, a version group in the Sources phase): for each target Xcode built,
  the bundles its log names in `DataModelCompile` must be the graph's `dataModels`, momc must get the graph's
  module name, VSXcode's own momc run must generate the files Xcode's did, and a file using a generated class must
  type-check with them and not without. Each target's `synchronizedFolders` must be the folders it owns or is
  listed in. Then: Xcode's own conversion
  of the fixture to a pbxproj must give the same graph; the module's list of folders that are one item to Xcode
  must be the folder-like types of the selected Xcode's file-type specs plus three measured ones, and with a probe
  folder of every type `xcodebuild -dumpPIF` must give the app target the graph's sources; Xcode's
  `c99extidentifier`, asked through `-showBuildSettings` for a list of product names and for the edges of every
  range of the character table (`src/utils/c99Identifier.ts`), must equal the module's; and
  `generateSwiftSettings`' entries and log lines for every fixture target, for Debug and Release at three tools
  versions, must equal `scripts/fixtures/build-graph/swift-settings.json`. `npm run test:build-graph -- --update`
  rewrites that file and stops — review that diff. Requires a full Xcode 27.2 or later and a simulator on iOS 27 or
  later; **re-run after every Xcode upgrade**. The checks share `scripts/lib/xcodebuild.js`: how a Swift driver
  line is split and which flags count as semantic, the simulator pick, and the reader of Xcode's file-type specs.
- `npm run test:build-server` — Check that the build server (`src/buildServer/server.ts`) serves the real
  SourceKit-LSP from memory. The one-target fixture in `scripts/fixtures/build-server/` is laid out in a temp
  folder; its probe file holds a different error in each branch of `#if targetEnvironment(simulator)`. The compiled
  server is started in the check's process with the fixture's build graph for a simulator, and Xcode's
  `sourcekit-lsp` is launched with only `XDG_DATA_HOME` pointing at the server's folder and driven over stdio as an
  editor that pulls diagnostics. It must see: the folder (mode 700), the socket (mode 600, a path that fits a unix
  socket address) and the connection file naming `nc`; the server reached; the simulator branch's error and no
  other; hover on a type from the other file; preparing reaching the owner's callback and a refresh request after
  it returns (the server answers `{}`: with `null` SourceKit-LSP skips that refresh); an equal model bringing no
  refresh; `changed()` making the next diagnostics request ask to prepare again, which none did before it; the
  device model bringing a refresh, then the device branch's error; the index written where the server said
  and the workspace folder unchanged; a clean shutdown; socket and folder gone after dispose. The server's
  folder must carry its process id, and a start must remove a folder left by a process that is gone while leaving
  those of live processes (the check's own, another's) and one whose name carries no id. Requires a full Xcode
  with Swift 6.4 or later; **re-run after every Xcode upgrade**.
- `npm run test:prepare` — Check when VSXcode builds for the editor and what a prepare request of SourceKit-LSP
  waits for. The compiled coordinator (`src/buildServer/prepare.ts`) runs with a build the check starts and ends by
  hand and with stamps the check keeps: with nothing built the first request waits for a build, the one for testing,
  run in the environment the coordinator is handed (the window's Xcode), and one that arrives meanwhile waits for the
  same; a build that succeeded, or that failed after it compiled something, leaves its stamp; one that compiled
  nothing leaves none, answers the request at its end, also when files changed while it ran, and is not started
  again while nothing has changed; after a change it is tried again beside the reply, with no second wait in the
  same window, while a coordinator started anew on the same folder waits for a build again; with a
  stamp a request is answered at once, so is every request while the owed build runs, and open files are asked to
  look again when it ends; nothing is built while a build or test run of the user's is under way: with a stamp a
  request is answered meanwhile and the owed build follows, without one it waits across the user's build for the
  editor's that comes after it; a build of the user's stops a running one and may start only once that one's
  process is gone, and makes the output neither older nor newer; a build under way for another selection is
  stopped, not waited for; a scheme xcodebuild refuses for testing before anything is compiled (exit 70 with its
  line about the scheme, or with the line that finds no destination for the action) is built by the same command
  with `build`, which the scheme keeps once that has compiled or succeeded, while a refusal for both actions and an
  exit 70 with neither line (a device that is not there) are followed by nothing and remember nothing; a build that
  ended with exit 74 before compiling runs once more with `-skipPackageUpdates`, and no third time; a build that
  changes the workspace each time it runs gets two builds and no more until something changes while none runs,
  also when the editor reports its writes just after it has ended, while a change the language support reports
  itself (a changed translation or selection) is built whenever it comes; no command or a pending first launch
  builds nothing, and with a stamp a request does not wait for the first-launch check; after a build for the Mac,
  ended or stopped, the build's record of the apps it registered is handed on to be taken out of the system's
  registry, and once more a moment later, at the latest when the coordinator is disposed, while for another
  destination nothing is; dispose stops the build and waits for its process.
  Then the runner (a stopped build is gone when it resolves, also one that ignores SIGTERM; it runs the build in
  the environment it is given), the object that counts what the user has under way (`src/utils/userActivity.ts`),
  the task terminal (with nothing listening it spawns in the step `open` is called in; closed while it waits for a
  build of the editor's to go, it never spawns; a process that can't be started ends its activity; what its process
  prints reaches the terminal with its line ends turned), and the
  editor's build command (`editorBuildCommandLine`: one shape for a simulator, a generic iOS device and the Mac,
  unsigned, into the workspace's own folder, with no provisioning flag, no SDK and no bundle id override, each
  argument reaching xcodebuild as it is whatever characters it holds; the stamp's and the record's paths). And where
  a build's output goes: the runner hands on what a build prints, as bytes and in order; a failed build's log line
  names its first error lines and a stopped one's the driver lines it had printed; the coordinator reads the output
  itself for whether a compiler ran and whether xcodebuild refused the scheme, also across the pieces the output
  arrives in; a reader that can't be made, or that fails when the build has ended, keeps no build from running or
  ending. Needs no Xcode.
- `npm run test:xcode-arguments` — Check that VSXcode reads the Swift driver's command lines out of a build's
  output, keeps them, and serves them in place of the arguments it translates (`src/buildServer/xcodeArguments.ts`).
  Without Xcode, over two excerpts recorded from real builds (`scripts/fixtures/xcode-arguments/`, the recording's
  temp folder replaced by a placeholder): the reader gives each block whole, cut in two at every position and
  between the bytes of a character, passes by the other tasks' headers and yields nothing for a block cut off; a
  command line and a file list are read as Xcode wrote a path with spaces, quotes and glob characters; the lean
  form drops each flag about the build's outputs and caches with its value and keeps what VSXcode doesn't know, a
  macro's plugin among them; the record is written and read back, a file of another version reads as empty, and
  lines that say what is kept are not written again; a target gets Xcode's arguments only under its own products
  folder and architecture and only while its fingerprint is that of the translation, and the lines of a build for a
  device are filed under the device's products folder and serve a target translated for it; a package target appears
  once, from the destination's folder or else the Mac's, for the Mac's own architecture of two, with its existing
  files spelled as the editor spells them, tagged when they lie outside the workspace and dropped when none
  exists; lines for a DerivedData that isn't VSXcode's are ignored and those of two are filed apart; a store
  stopped before its write began writes nothing, one stopped during the write resolves once the file is whole, and
  nothing is filed afterwards. With Xcode 27.2 or later and a simulator on iOS 27 or later (reported as skipped
  otherwise): the multi-target fixture is built for testing, its output read, the record applied to the build
  graph (computed as the language support computes it, with the Core Data classes of VSXcode's own momc run), and
  `swiftc -typecheck` must pass for every target, the package's included; a second build with nothing changed
  prints no line. With `VSXCODE_MACRO_CHECK=1` (needs the network: the fixture's package depends on swift-syntax) a
  project using a macro from a local package is built and the file using it served to the real SourceKit-LSP: no
  diagnostics with the applied arguments, the missing plugin with the translated ones. **Re-run after every Xcode
  upgrade**: the block's form and the flags are Xcode's.
- `npm run test:package` — Check that the `.vsix` carries the runtime dependencies and nothing else from
  `node_modules`: every production dependency folder npm reports (`npm ls --omit=dev --all --parseable`) must be
  under an entry of `files` in `package.json` and in the list `vsce ls` prints, every `node_modules` entry of
  `files` must be such a folder, nothing else under `node_modules` may be listed, and `vscode-jsonrpc/node` and
  `vscode-languageclient/node` must resolve from `out/` to listed files. Run it after adding, removing or updating
  a dependency: which folders nest inside another depends on what the dev tree hoists. Needs no Xcode.
- `npm run test:editor` — Check what the extension does in a real VS Code window. It drives an isolated VS Code (a
  profile and an extensions folder of its own under the system temp folder, the Swift extension and LLDB DAP copied
  from the user's extensions folder, VSXcode from this repository and the helper in `scripts/editor-check/helper`
  as development extensions) on a temp copy of the check's own project (`scripts/fixtures/background-build/`), in a
  folder whose name holds glob characters: a main target whose file imports a second target and a local
  package, unit tests with a module only they use, all of which build for iOS and the Mac, and a probe target for
  iOS alone with the one-target fixture's files, an Objective-C file and a file using a macro, whose deliberate
  errors no scheme the check builds compiles. The second target's build waits in a script phase
  while a marker file outside the workspace exists, so the check decides when a build ends (the main target has a
  script phase of the same kind at its end, for a second marker this check never makes). The helper runs the
  steps the script hands it and writes what it saw. A run launches VS Code once, which is the one time it takes the
  focus (measured: a new window comes to the front, and so does another folder opened in the same window, even
  when launched with `open -g`; a reload does not). So the run has one window and every scenario is a reload of it;
  below, "a window" is one such scenario. Between two scenarios the window is parked: an empty folder stands in the
  workspace's place and the window is loaded on that, with VSXcode not activated; VS Code is launched parked, too.
  A scenario begins with the window reloading onto the folder, whose contents are back, and ends as a closed window
  does: the helper closes the editors, puts the folder's contents aside, makes the empty folder in their place and
  reloads the window, so that VS Code deactivates VSXcode (a reload does run `deactivate`, once the extension's
  activation has ended) and nothing of it or of the Swift extension starts. The swap comes before the reload because
  VS Code starts the next extension host without waiting for the old one: 0.36 to 1.36 s after it tells the old one
  to end (40 reloads), where an old one whose deactivation took 1 to 1.5 s was still there.
  The runner waits for the old host's exit and for the end of the parked one's startup: VS Code's log of its
  extension hosts says "Eager extensions activated" once that host's `workspaceContains` searches are over (read in
  VS Code 1.145's extension-host code), after which what the folder comes to hold activates nothing. Over 21
  parked hosts of two runs the helper was activated 0.05 to 0.12 s after its host's start and the startup ended
  0.02 to 0.07 s after that, so contents put back on the helper's word alone could have started VSXcode in the
  parked window. It also waits for the scenario's language servers (the old host's `sourcekit-lsp` children,
  VSXcode's and the Swift extension's) to be gone. Then the contents go back, and only then does the runner look at
  the folder and prepare the next scenario; each reload and the quit report that VSXcode was not activated in the
  parked window. A server of the Swift extension goes on writing for a moment after the swap, so SwiftPM's build
  folder can come into the empty folder (`.build` at its root, or in the local package's folder, where that
  extension held either as a package): that is noted and goes
  with the folder, and anything else there fails the check. Runner and helper pass numbered orders and answers through a folder
  outside the workspace. VS Code keeps one log folder for the run: an output channel gets a new file with every
  extension host, while the client's message trace and the Swift extension's own log go on in one file each, so a
  scenario's logs are what the files gained. The stand-in for `xcrun` (`scripts/lib/xcrun-shim.js`) is first on the
  `PATH` for the whole run and takes what it does from a file beside it; the client's message trace is on for the
  whole run; and the Swift extension is uninstalled from the window (`workbench.extensions.uninstallExtension`)
  before the scenarios
  without it, which come last. With `npm run test:editor -- --package`, one window in a
  folder that holds an outdated `Package.swift` of VSXcode's, as an existing workspace does: VSXcode's log must name
  package mode by that manifest, the workspace must get the regenerated `Package.swift` and the
  `swift.buildArguments` block, no build server or index folder may appear,
  the extension host must have loaded none of the in-memory mode's modules, and a Build made to fail must leave the
  failing file's error in the Problems view, once and with the source `swiftc` the build tasks always gave, which
  the Build that succeeds takes away (the helper lists the view's entries by file name: in the temp folder a build
  names a file under `/var` and the editor under `/private/var`). By default, ten scenarios in the one window, in
  in-memory mode by the rule (the mode is read from VSXcode's log line). A first open
  with nothing built, with the client library's message trace on (the client's
  log level at trace through `--log`, plus `vsxcode.sourcekit-lsp.trace.server` in the profile, put every message
  into the file VS Code keeps for the client's output channel): the editor's first build starts and waits, and
  the importing file has no diagnostics meanwhile; VSXcode's Build command stops that build before its own starts,
  and while the user's Build runs, into its own folder, the file still shows nothing, since the request waits for a
  build of the editor's that runs to its end; the Build task ends with exit code 0, the editor's build starts again
  in the workspace's own folder, and after it the file is clean with no edit, a function of the second target is
  known in it, and no further build follows; the lines the editor's build printed give the four targets it compiled
  Xcode's own arguments and add the local package's target, and nothing is kept of what the user's Build printed; a
  test file's import of a module only the tests use resolves; the probe file's simulator-branch error and one hover
  result; a generated interface under `vsxcode-sourcekit-lsp`, which the server gets under its own scheme; hover in
  Objective-C; no hover for a Swift file outside the folder and nothing about it sent to the server; `initialize`
  naming the folder alone and declaring no formatting; the active document reported; Expand Macro making the
  server name its expansions, the first of which opens with its text; a file using a Core Data entity type-checked
  against the class momc generates; a compilation condition added in the project file moving an error to the other
  branch of an `#if` while the build that change brought is still held on the marker, and a file created in the
  synchronized folder getting hover, with the same server process; a killed server coming back and answering; a
  function added to the second target and used in the importing file resolving once a build of the editor's has ended;
  no `Package.swift`, `.build` or settings file in the folder; a file of the local package getting hover on a type
  from the package's other file from VSXcode's own server; no `xcodebuild` left when the window closes while a
  build of the editor's waits; SourceKit-LSP and the build server's folder gone after the window closes; the index
  and the editor's build folder under `~/Library/Developer/VSCode/Index`. A reopen, also with the message trace,
  where the stored selection lets the server start beside the workspace setup (the time to the first diagnostics is
  printed): with the stamp a build of the window before left, no request waits for a build, one build brings the
  output up to date, and open files are asked to look again after it; the arguments kept by the window before are
  served from the start; and of the files the check puts into the editor's build
  folder before this window (a package with its manifest under `SourcePackages/checkouts`, a target for its two
  files filed by the module's own writer, and one file elsewhere), the one elsewhere gets no hover and nothing
  about it is sent to the server, and the checkout's file and the local package's get hover on a type from their
  target's other file from VSXcode's own server. A package's file is opened last in its window, and what VSXcode's
  server answered is read from the message trace: with the Swift extension installed, opening such a file makes
  that extension take the package's folder for its own (a server of its own there, an index build in the folder's
  `.build`, answers for other Swift files too), which the check reports as a note and whose build folder it removes
  before the next window; no editor is carried over to the next window, since with a package's file restored in
  front the Swift extension would take the package before that window's first step. A window
  beside the Swift extension: it opens with no folder held by that extension and one hover result for a project
  file's own symbol; once a file of the local package is opened that extension takes the folder and the symbol has
  two; its `focus` event follows its `add` within 3 s while VSXcode's notice is still open; the helper presses the
  notice's first button, after which the workspace settings hold `swift.sourcekit-lsp.disable: true` and nothing
  else, VSXcode's log says it wrote it, and the symbol has one result again; the check then removes the settings
  file. A window in package mode with the Swift extension, for which the check puts an outdated manifest of
  VSXcode's in the folder and the entry back as the notice's choice left it (what says that VSXcode wrote it is in
  the profile since the window before): VSXcode removes the entry and restarts nothing, and the Swift extension's
  server runs with the workspace's `swift.buildArguments`, as they are then, on its command line. A window in which
  Generate Package.swift is run, on a folder with nothing generated in it (after the window before it, whose mark
  a settings pass with the Swift extension there would clear): no server of VSXcode's runs after the command and no
  entry of its client is left for the probe file, the manifest carries VSXcode's marker, the log holds no failed
  restart or write, and the Swift extension's server comes up with the workspace's `swift.buildArguments` on its
  command line. Two windows in which the stand-in for `xcrun` changes the lookup of `sourcekit-lsp`, each on a
  folder with nothing generated in it: with none to find the window is in package mode by its toolchain and
  generates the package; with one that exits at once VSXcode logs why its start failed, runs no server and writes
  nothing in the folder. Then three windows without the Swift extension. In in-memory mode a project file gets its
  diagnostics and one hover result, the local package's file exactly one hover result and its folder no `.build`, a
  generated interface is Swift, a Build made to fail leaves the failing file's error in the Problems view, the
  Restart Language Server command brings another server process that serves the probe file again with no edit, and
  nothing is generated. A project-file change and a device pick refresh the build graph and write nothing, and
  VSXcode's log holds no `[sourcekit-lsp]` line (without the Swift extension VS Code would refuse a settings write
  anyway, so that line, which VSXcode logs once it is past the point where the in-memory mode stops a pick, is what
  shows that it stopped there); it comes after the window before it so that a pick of another kind of destination
  can't change what that one builds. The pick is My Mac, the picker's first entry, for which nothing is built: the
  editor's build runs for the Mac, unsigned, into the same folder, and after it a file of the main target shows the
  warning of its `#if os(macOS)` branch in place of the other's, the importing file knows a function of the second
  target, and the probe file, whose target builds for iOS alone, shows the device branch's error. In
  package mode, by an outdated manifest of VSXcode's the check puts in the folder, with no settings,
  `Package.swift` is regenerated, no settings file appears, and VSXcode's log says that the Swift extension isn't
  there and holds no failed write. At the end VS Code quits and its window closes.
  Both runs press VSXcode's Build, which builds for real into
  `~/Library/Developer/VSCode/DerivedData/VSXcodeCheckMain`, the folder of the fixture's scheme: the check refuses
  to run when a folder named `VSXcodeCheck…` is there already, and removes the ones its run made. The editor's
  builds of the in-memory run go into the temp workspace's own folder under `~/Library/Developer/VSCode/Index`,
  which is removed at the end.
  Requires VS Code's `code` launcher, the Swift extension and LLDB DAP installed (the check copies both), and a
  full Xcode with Swift 6.4
  or later. One VS Code window opens for a run and takes the focus once, when it opens; leave it alone, and keep the
  Mac awake: a run that was suspended (the lid closed 30 s into one, and every wait after that ran out) says so at
  its end, and what failed in it may have failed because of that. VS Code
  draws no peek view in a window that isn't in front: the check then says that the view was not looked at. **Re-run after every
  Xcode or VS Code upgrade.**
- `npm run test:language-support` — Check that the in-memory mode keeps the build server current. It runs the
  compiled extension's `activate()` in plain Node (the harness of `test:swiftpm-project`), in in-memory mode by
  the rule (its fixtures hold no `Package.swift` of VSXcode's, and the toolchain is fit),
  with a stand-in for the client library (`scripts/lib/language-client-stand-in.js`) that finds VSXcode's build
  server through the connection file, as SourceKit-LSP does, and records the targets, their sources, tags,
  dependencies and arguments, and every change notice. On temp copies of the SyncApp fixture in the JSON format: activation gives the
  fixture's target for a simulator; a project-file event that arrives while the start is under way is served once
  the start resolves; picking My Mac brings one refresh, one notice and a macOS triple, and with no prepare request
  nothing is built; a Swift file created in a synchronized folder joins the target with one
  notice, also in a hidden folder and in `node_modules`, one created outside every synchronized folder starts no
  refresh, and neither does a Swift file changed in a synchronized folder; a Swift version change reaches the arguments; a
  project-file event with nothing changed refreshes and sends no notice; a model bundle with a class-codegen entity
  brings its generated files into the target, a later activation and a refresh for another reason run no momc, an
  edited model generates anew while three more events are folded into one more refresh, a model changed while the
  window was closed lets the start go ahead without its classes, and a removed bundle prunes its folder; Clean
  DerivedData removes only what its pick names: the selected scheme's pick takes the user's build folder, leaves the
  editor's build folder and index and neither stops nor starts the language support, while the editor's pick, listed
  behind it, or first where the scheme has no build folder of the user's, removes the editor's tree between one stop
  and one new start and leaves the user's folder; in package mode it is offered for a tree an in-memory window left;
  it kills a server that outlives its stop before deleting, and when the new start fails generates nothing: the log
  and one warning with **Try Again** and **Generate Package.swift** say why. Beside a Swift extension
  that has its public API (the harness's stand-in holds folders, replays them to a new listener and, when it takes
  another, awaits each listener in turn as the real one does): with no folder held nothing is shown; a folder it
  takes brings one notice with three choices, VSXcode's listener returning while that notice is open, and a second
  folder none; none with `swift.sourcekit-lsp.disable` on; a folder held at the start brings the notice at the
  start, with one more sentence when that folder is the workspace's root and none for a local package; the first
  choice writes the setting and then stores the mark, or warns with VS Code's reason when the write
  is refused; the second opens the extension's page; the third is stored, after which a later activation neither
  activates the Swift extension nor asks; a notice closed without a choice comes again in a later activation; an
  activation or a context that rejects, and an API without the folder event, show nothing and are logged once; ones
  that never settle leave the start complete, a project-file change served and `deactivate` returning; an extension
  that appears while the window is open is watched from then on; a second watch in a window that has spoken (the
  harness gets one by making the extension go and come back, which VS Code itself does not do to an activated one)
  asks no second time, and the first watch's notice, still open, is carried out when answered; once Clean
  DerivedData's new start has failed, no listener of VSXcode's is left and a notice still open,
  answered with its first choice, writes nothing, and the restart command (what Try Again runs) starts the client
  and the watch again; and where the first start fails the Swift extension is not asked for its folders at all, one
  it takes brings nothing, and after the restart command the folder it holds brings the window's one notice. Nothing is written in the
  workspace but the project file's own edits. One case in package mode, with VSXcode's manifest in the folder: the
  same model must reach `Package.swift` as before. Clean DerivedData offers what is under the real `~/Library/Developer/VSCode/DerivedData`,
  so the check makes an empty folder there for the fixture's scheme, picks that scheme, or the editor's own tree, by
  its label and confirms only the dialog that names it (any other is dismissed, so nothing else can be deleted); when such a
  folder already exists it leaves those cases out and says so. The editor's builds and Xcode's own arguments are
  checked on a temp copy of the check's own project (`scripts/fixtures/background-build/`), with real `xcodebuild`
  runs that wait in a script phase while a marker exists: at the start of the second target for one marker, before
  anything is compiled, and at the end of the main target for another, after every target has been compiled and
  its driver line printed (xcodebuild prints no other task's lines while a script phase runs). They go into the
  temp workspace's own folder beside its index. In a first activation, with a debug session active throughout: with
  nothing built a prepare request starts the editor's build, whose command line is the one for testing, unsigned,
  into that folder, under the window's Xcode (the harness records the `DEVELOPER_DIR` of the command's
  environment), and is answered when it ends; the change notice that follows carries Xcode's arguments for the four
  targets the build compiled, the tests and the module only they use among them, and the package's target, whose
  files are named as the workspace names them and which the target using the package depends on; the build has left
  its stamp, and the lines are kept in the editor's folder; with the stamp there a request after a saved file is
  answered at once and one build follows; a build whose lines say what is kept brings one notice and no refresh,
  and the active document is named three times (at once, 250 ms and 1 s later) while no prepare request follows; at
  the next, a name that reaches the stand-in before its notice prepares nothing, the next one brings the prepare
  request and there is no third; a project-file change that alters the main target's flags puts its translation
  back, and the build after it brings Xcode's arguments back with the change; with a function body in the second
  target that does not compile and a function added beside it, the one build that follows fails, the log names the
  error, and the main target's arguments, as the build server then answers them, type-check with a use of the new
  function (`swiftc -typecheck`): that is what holds the switch that lets a build go on past errors. A second
  activation serves the kept arguments from its first answer and, with the stamp, answers at once; Clean DerivedData
  stops a build that has printed driver lines (its log line counts them) before it deletes the editor's folder, no
  `xcodebuild` for that folder is left when the command returns, and neither the folder, the kept arguments nor the
  stamp are there; the extension's `deactivate` stops such a build too, and nothing it printed is kept, nor a stamp.
  None of it goes into the user's own build folders. A variant of the fixture's scheme whose entry is not built for
  testing and that names no tests, which xcodebuild refuses for that action, is built by the same command with
  `build`: the log says so, the targets it compiled get Xcode's arguments, and it leaves the stamp. And on a temp
  copy of the Xcode 27 app fixture, its placeholder team in place: My Mac picked with nothing built starts the same
  build for the Mac, unsigned, which ends with exit 0 and answers the request then; the app lies unsigned in the
  workspace's own folder, the build's record names it, and once the window has stayed open for the second look the
  system does not name that copy for the app's bundle id (asked of `NSWorkspace` through `osascript`, for the
  fixture's bundle id only); a stored device selection gets the same build for any iOS device, with no phone named,
  into the same folder, and the target is served for the device's triple; nothing goes into the scheme's folder
  among the user's own build folders. Requires a full Xcode with Swift 6.4 or later.

No test framework or linter is configured; the checks are plain Node scripts.

**Version bumps**: When bumping the version number, update it in **all** locations: `package.json`, `README.md`, and any other files that reference the version. Search the repo to ensure nothing is missed. The README's **What's new in x.y.z** section describes only the current release: rewrite its heading and bullets for what changed since the last version, in user-facing terms, on every bump.

**Releases**: Publish only with `npm run release`, never a bare `npx vsce publish`, so every published version is tagged `v<version>` on the commit it was built from.

**Important**: After every code change, always compile, package, and install the extension into VS Code:
```
find . -maxdepth 1 -name "*.vsix" -delete && npm run compile && npm run package && code --install-extension *.vsix --force
```

**Before committing**: Always launch an independent subagent to audit the staged diff before running `git commit`. The subagent should review the changes, read relevant surrounding files for full context, and check for bugs, logic gaps, unintended side effects, and issues beyond just the changed lines. The audit's final step is a PII sweep: this repository is public, so no real names, device names, other project names, private links, or email addresses may appear in code, comments, docs, examples, or commit messages — use generic placeholders (`MyApp`, `"My MacBook Pro"`). Only commit after the audit passes clean.

## Architecture

VS Code extension that parses Xcode `.xcodeproj` files and gives the editor Swift language support and build/debug task configurations for iOS simulator, device and Mac development. The language support comes in one of two modes per workspace (Language mode, below): from VSXcode's own SourceKit-LSP and build server, with nothing written in the folder, or from a generated `Package.swift` manifest. Requires macOS with Xcode installed. Beyond the VS Code API and Node.js built-ins it has two runtime dependencies, `vscode-jsonrpc` and `vscode-languageclient`, pinned to exact versions and shipped in the package as the folders listed in `files` (`npm run test:package`). It requires one other extension, LLDB DAP; the Swift extension is optional (Swift extension optional, below).

**Data flow**: Read `project.pbxproj` (ASCII plist), or Xcode 27.2's JSON `project.xcproj` lowered to the same objects, → structured data through a `plutil`-backed object index (targets, target dependencies, build phases, groups, version groups, build settings, packages, frameworks, resources, folder exceptions and the project-level fields; nothing is read from the file's comments) → formatted Swift/JSON output → diff view → user confirmation → write file. Bidirectional: `.swift` file additions/removals are synced back into the project file by editing entries located by id, with or without comments and section markers.

### Entry Point

`src/extension.ts` — Orchestrator (~1500 lines) that registers all commands, providers, and watchers. Contains two main workflows:

1. **generatePackageSwift** — Parses the project file, builds Package.swift, configures SourceKit-LSP for the selected destination's SDK (package mode, and the Generate commands)
2. **configureBuildTasks** — Interactive setup of project/target/scheme/simulator, stores `BuildTaskConfig` to workspace state

Also contains inline helpers: `generateCSettings`, `formatProductType`, `printToSharedPanel`, `cancelActiveRun`, `executeTaskAndWait`.

### Commands

| Command | Description |
|---------|-------------|
| `vsxcode.createFromXcodeproj` | Generate Package.swift (Debug config) |
| `vsxcode.createFromXcodeprojWithOptions` | Generate Package.swift (QuickPick config selection) |
| `vsxcode.generateBuildTasks` | Interactive build task configuration |
| `vsxcode.restartLanguageServer` | Restart the language server: VSXcode's own in in-memory mode, the Swift extension's in package mode |
| `vsxcode.sidebar.*` | 16 sidebar commands: changeProject, changeTarget, changeScheme, changeBundleId, toggleDevBundleId (+ enableDevBundleId/disableDevBundleId inline wrappers), uninstallStaleAppsOnSimulator, selectSimulator, changeSwiftVersion, changeStrictConcurrency, build, buildAndRun, refresh, cleanDerivedData, copyAgentPrompt |

### Module Map

```
src/
├── extension.ts                 — Main orchestrator, command registration, workflows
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
│   │                              unquotes them), configuration lists, project/target settings, mergeWithInherited;
│   │                              settingsFromRaw (the typed fields rebuilt from a `raw` whose values were evaluated)
│   ├── projectIndex.ts          — object index of a pbxproj read through plutil, or of a JSON project.xcproj lowered
│   │                              by xcprojIndex.ts (`format` says which; memoized per contents); definition
│   │                              order and text locators (locateObject, locateList, locateDictionary,
│   │                              locateKey) from a one-pass tokenizer over the text; displayName,
│   │                              buildFilesFor, phasesOf, targetOfPhase, phaseFileNames; element paths: parentOf, ownersOf,
│   │                              resolvedPath (Xcode's source trees), baseFolder, groupForFolder,
│   │                              folderSpellings (which path components name which folder); typed value helpers
│   ├── targets.ts               — targets, target dependencies and build phase IDs read from the project index;
│   │                              isTestTarget
│   ├── packages.ts              — XCRemote/XCLocalSwiftPackageReference and product dependencies from the project
│   │                              index; a package's name from its repository URL or relative path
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
│   │                              followed through the names Xcode sets itself, the target's settings, then the
│   │                              project's, with `c99extidentifier`; used by the build graph and the product
│   │                              name (no vscode import)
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
│   ├── packageSwift.ts          — Main Package.swift builder (platforms, products, deps, targets)
│   ├── swiftSettings.ts         — swiftSettings entries from build settings: language mode, .define(),
│   │                              .unsafeFlags(), and the flag-table translation; effectiveSwiftMajor;
│   │                              swiftFlagModel, the same flags as plain values (language version, conditions,
│   │                              other flags, table flag groups), which the manifest entries and the build
│   │                              graph's arguments are both rendered from
│   ├── linkerSettings.ts        — .linkedFramework() from linked frameworks
│   ├── resources.ts             — Resource entry formatting (.process/.copy)
│   └── buildTasks.ts            — xcodebuild shell commands (build, build-install, run-and-debug), and the
│                                  editor's build: one shape for a simulator, a generic iOS device and the Mac,
│                                  unsigned, into the workspace's own folder, each argument quoted for the shell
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
│                                  token; a session (beginProjectEdit) that batches addSwiftFile,
│                                  removeSwiftFile, renameSwiftFile and rehomeSwiftFile (path, name and the
│                                  comments that show it), setFileReferencePath, setElementPaths (many
│                                  elements' paths in one pass), moveElement and addGroupPath on one read;
│                                  ID generation
├── sync/
│   ├── pbxprojSync.ts           — Shared sync infrastructure: target-directory mapping,
│   │                              on-disk path form (canonicalPath), serialized write queue, Swift batch
│   │                              scheduler with its path and folder filters, per-path debouncer (Core Data),
│   │                              bundle-aware directory walker
│   ├── swiftFileSync.ts         — FileSystemWatchers for *.swift and for folders feeding batches decided by
│   │                              resolved path: folder renames and moves rewriting every path that spells the
│   │                              folder, file renames and moves paired by VS Code's rename event or identity
│   │                              (dev + ino), adds, same-name re-homes, removals, letter-case fixes, group
│   │                              creation; catch-up repair (re-point renamed folders, fix letter case, re-home
│   │                              by unique name, ask before removing gone entries, add by path); edits go
│   │                              through writers/projectEdit.ts, each logical change in inChange, whose
│   │                              bookkeeping, logs and counts follow only when it landed
│   └── dataModelSync.ts         — FileSystemWatcher for *.xcdatamodeld directory bundles,
│                                  reads .xccurrentversion, orchestrates the five project-file
│                                  structures; catch-up reconcile (add + refresh + remove); edits
│                                  go through writers/projectEdit.ts, a JSON decline logged and
│                                  never counted
├── buildServer/
│   ├── buildGraph.ts            — what a build server answers for the project, from the project file alone: each
│                                  native target's module name, Swift sources, dependencies and Swift compiler
│                                  arguments for a destination, by Xcode's own rules (platform per target,
│                                  synchronized folders and their exceptions, evaluated setting values, test
│                                  and header search paths), and per target the Core Data model bundles Xcode
│                                  compiles, what momc is told, and the synchronized folders its files come from;
│                                  OPAQUE_FOLDER_EXTENSIONS; used by languageClient.ts (no vscode import)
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
│   │                              refused for testing, once more without updating the packages), the stamp,
│   │                              and the bound for builds that change the workspace themselves;
│   │                              runBackgroundBuild, which stops a build as a task is stopped, hands on what
│   │                              it prints and resolves once its process is gone; a failed build's first error
│   │                              lines in the log; unregisterApps, which takes what a Mac build registered out
│   │                              of the system's registry (no vscode import)
│   └── xcodeArguments.ts        — Xcode's own compiler arguments, read from build output: the reader of the Swift
│                                  driver's blocks, the lean arguments kept of a line, the record per DerivedData
│                                  and workspace (read, written, stopped), the fingerprint of a translation,
│                                  applying a record to the build graph's targets, and the package targets a
│                                  record holds (no vscode import)
├── providers/
│   ├── taskProvider.ts          — vscode.TaskProvider for xcode-build task type (4 subtasks), which name
│   │                              VSXcode's own problem matcher (`$vsxcode-swiftc`, package.json); each build
│   │                              task's process is counted as the user's activity, and in in-memory mode
│   │                              starts once a build of the editor's is out of the way
│   ├── debugConfigProvider.ts   — vscode.DebugConfigurationProvider for lldb-dap attach configs
│   ├── languageClient.ts        — the in-memory language support: the build graph of the selection handed to
│   │                              the build server, and
│   │                              VSXcode's own SourceKit-LSP client (vscode-languageclient) started against it:
│   │                              files under the workspace folder only, generated interfaces and macro
│   │                              expansions as vsxcode-sourcekit-lsp documents, no formatter; the refresh (the
│   │                              graph computed again and handed over when it differs), the disk events that
│   │                              start one, the Core Data classes of the graph's targets, the editor's
│   │                              builds (the coordinator's owner: the command and stamp of the selection,
│   │                              what counts as a change, the user's activity it listens to, the window's
│   │                              Xcode it hands the build, making open files look again after a build),
│   │                              Xcode's own arguments (a reader per build, the record in the editor's build
│   │                              folder laid over the graph, package checkouts served too), and a stop that
│   │                              ends the build's and the server's processes for certain
│   ├── swiftExtensionWatch.ts   — beside the Swift extension: in in-memory mode the watch on the folders that
│   │                              extension holds (its public API), the notice once its own language server
│   │                              answers too, and the three choices; in package mode the removal of the
│   │                              `swift.sourcekit-lsp.disable` VSXcode wrote; the Swift extension's id
│   ├── sidebarProvider.ts       — vscode.TreeDataProvider for sidebar UI + autoConfigureBuildTasks
│   ├── swiftFormatProvider.ts   — DocumentFormattingEditProvider for swift-format (format-on-save,
│   │                              binary detection, config file management, lint mode)
│   ├── codeQualityWebviewProvider.ts — WebviewViewProvider for Code Format sidebar panel
│   │                              (swift-format config UI, rule toggles, Homebrew install)
│   └── testController.ts        — vscode.TestController for XCTest discovery, execution,
│                                  result parsing, and xccov code coverage integration; each run is counted
│                                  as the user's activity from its build to its end
└── utils/
    ├── version.ts               — Swift/macOS version detection via xcrun, version comparison, cleanup(); the
    │                              first-launch check, one passed answer shared for a minute per selected Xcode
    ├── coreDataCodegen.ts       — momc --action generate runner; DerivedSources tree
    │                              (~/Library/Developer/VSCode/DerivedSources/<key>/) with
    │                              workspace keying + marker file; staging-dir swap; generateCoreDataClasses, the
    │                              per-target loop both modes run; an output's inputs recorded in its manifest and
    │                              currentCoreDataSources, which tells whether an output still stands (no vscode
    │                              import)
    ├── languageMode.ts          — The mode a workspace's language support runs in, decided when its window
    │                              opens: package mode where the root holds a Package.swift with VSXcode's marker
    │                              line or the toolchain is unfit, else in-memory mode; rootManifest, the toolchain
    │                              probe (Swift 6.4 and a sourcekit-lsp to find), decideLanguageMode (no vscode
    │                              import)
    ├── path.ts                  — Target path resolution (Sources/, Tests/, shared conventions)
    ├── projectFile.ts           — Which definition file an .xcodeproj holds (project.pbxproj or project.xcproj, or
    │                              why there is none to use: neither, or both, which Xcode refuses), resolved when
    │                              each job runs; the first bundle in a folder; writeProjectFile, which writes only
    │                              into the file that was read and never creates one (no vscode import)
    ├── swiftPMProject.ts        — SwiftPM-generated project choice: the files VSXcode changes in each mode,
    │                              collision-safe backups, per-project decision; "fully" given for the in-memory
    │                              mode's files is kept apart from the released one (no vscode import)
    ├── xcodeToolchain.ts        — The selected Xcode (developer dir, version, simulator UI app) and the
    │                              simulator reveal: Device Hub's `devices://` URL handed to the selected
    │                              bundle on Xcode 27+, Simulator.app by path before; cached per developer
    │                              dir + version.plist mtime; whether xcodebuild has -prepareDeviceSupport,
    │                              probed lazily from `xcodebuild -help` (stderr) on the same key (no vscode import)
    ├── bundleId.ts              — Bundle id resolution (Info.plist, the project file), Dev Bundle ID suffix, installed
    │                              simulator apps via simctl; the ids builds produce for a PRODUCT_BUNDLE_IDENTIFIER
    │                              holding build-setting references, from xcodebuild -showBuildSettings -json
    ├── destination.ts           — Destination type, DerivedData paths, a workspace's index
    │                              folder (~/Library/Developer/VSCode/Index/<key>) and in it the editor's build
    │                              folder, its stamps and the record of what a Mac build registered; the
    │                              destination the editor's build names; xcodebuild destination flags (never -sdk)
    ├── debugStops.ts            — lldb-dap `stopped` classification for the attach tracker: launch artifacts
    │                              (SIGSTOP, negative-id breakpoints, no reason) are resumed; breakpoint, step,
    │                              pause (told apart from the launch SIGSTOP by the client's last request),
    │                              exception and unknown stops stay (no vscode import)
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
    │                              field, which is only the guess for a value that can't be evaluated (no vscode
    │                              import)
    ├── c99Identifier.ts         — Xcode's `c99extidentifier` operator, which makes a module name of a product
    │                              name: NFC, then `_` for every character outside ASCII letters, digits, `_` and
    │                              the C99 table extracted from Xcode, and for a digit in first place (no vscode
    │                              import)
    ├── userActivity.ts          — What the user has under way in a scheme's build folder: the build tasks and
    │                              the test runs bracket theirs; the in-memory language support listens, so a
    │                              build of the editor's is gone before a build or test run of the user's
    │                              starts (no vscode import)
    ├── sourceKitLSP.ts          — SourceKit-LSP arguments for an iOS destination: the iPhoneSimulator or iPhoneOS
    │                              SDK, triple and search paths; the workspace `swift.buildArguments` that carries
    │                              them ahead of the user's own; whether a stored value already matches (no vscode
    │                              import)
    └── simulator.ts             — Simulators via xcrun simctl; physical devices via devicectl, read from the
                                   JSON v5 `properties` dictionary (Xcode 27) or the older top-level keys,
                                   simulators excluded; simulator app process discovery
```

### Key Patterns

- **JSON project files (`project.xcproj`, Xcode 27.2+)**: `readProject` reads them too, so every parser handles either format unchanged. A text that parses as Xcode's JSON5 (`xcprojText.ts`) into an object with a `files` list is lowered by `xcprojIndex.ts`; anything else takes the plutil path as before (`isXcprojText` is the one test, and the pbxproj writers refuse JSON text: `beginProjectEdit` gives null, `updateBuildSetting` the text unchanged). The Swift sync edits either format through `writers/projectEdit.ts`: JSON edits are splices in Xcode's printer layout (`xcprojformatter` leaves them unchanged), references into the file tree are re-encoded when a path they walk changes, and an edit that can't be made safely (an object with a repeated key, a reference that would name nothing or two elements, no membership form Xcode reads) declines and undoes its whole logical change, which the sync wraps in `inChange` so its bookkeeping and counts follow only a landed change. The Core Data sync and the setting commands edit JSON too: a model's versions print across lines as Xcode writes them, a declined model edit returns `null` with its reason logged (a refresh that landed before a declined move is kept), and a setting is written as one plain key when every configuration agrees, else one `[config=…]` key per configuration, a declined one shown to the user as a warning. Discovery, activation and the watchers find either file through `utils/projectFile.ts`, which resolves a bundle's definition file when each job runs. A bundle holding both is refused, as Xcode refuses it, and reported once per bundle per session in Xcode's words, after a 1 s re-check, since Xcode's own format switch writes the new file before deleting the old. Every project-file write goes through `writeProjectFile`, which writes only into the file that was read and never creates one, so a job that read the old format just before a switch writes nothing, logs why and counts nothing done. Creating or deleting the workspace project's definition file refreshes only when the bundle's resolution changes (a switch, or a second file); an atomic save resolves as before and does no more than it did. A JSON project with a selected Xcode older than 27 gets one warning per session, at activation or on the switch. The setting commands run on the sync's write queue and write only a changed text. The lowering rebuilds the PBX objects Xcode's own `-convert-project pbxproj` gives, checked against it by `npm run test:xcproj`: a list setting joined with spaces as Xcode holds it, then split into words for the settings Xcode writes as lists (VSXcode reads `HEADER_SEARCH_PATHS` and `GCC_PREPROCESSOR_DEFINITIONS` only in list form); `[config=…]` keys lowered per configuration, a key without one winning (between two that meet, Xcode's pick varies from run to run, so the reader takes code-point order); folder exception sets merged per target or phase, emptied ones dropped, ordered by target; `..` in a reference climbing to the parent; target, phase and package names matched as canonically equivalent strings, element names exactly; build tool plugins as `plugin:<name>`; an empty `Products` group outside the tree for each project reference. Explicit ids are kept; every other object gets the first 24 hex digits of a SHA-1 of its place (kind, parent's key, lower-cased path or name, ordinal), so ids survive re-reads, edits elsewhere and letter-case fixes, while renaming or moving an element renews its subtree's ids. Objects are ordered by isa, then id, as Xcode writes a pbxproj, so Package.swift's package order follows the ids, not the `packages` array. A file Xcode would refuse (unknown capabilities, missing keys, wrong types, malformed paths, references naming nothing or more than one thing, a name twice where Xcode reads a set) reads as `'unparseable'`, and `describeXcprojProblem` says why; parts VSXcode doesn't read aren't checked, and duplicate explicit ids aren't refused. Known differences from Xcode: exception names are kept as the file lists them, where Xcode drops the ones it judges no phase of the target would take (by file type) and names not written decomposed, and sorts the rest in Finder order, so a dropped name still becomes a Package.swift `exclude`; and `lastKnownFileType`, which Xcode reads from the disk during the conversion, is never synthesized, so a folder reference without an explicit `folder` type isn't a folder to `folderSpellings`
- **Build settings inheritance**: Debug/Release configs merge with project-level defaults via `mergeWithInherited`, respecting `$(inherited)`. Settings are read from the project index, so a configuration's other keys (a `baseConfigurationReference` on an `.xcconfig`-backed one, say) don't matter, but the `.xcconfig` file's own contents are never read. `raw` holds plist lists as lists; the generator presents a list to a scalar row as `(a, b)`, which no row value matches
- **Swift settings translation**: the target's Swift build settings become `swiftSettings` so SourceKit-LSP typechecks under the same language semantics `xcodebuild` uses — before this, settings like `SWIFT_DEFAULT_ACTOR_ISOLATION` were dropped and the editor reported errors on code that built clean. The mapping in `types/swiftSettingFlags.ts` is transcribed from Xcode's own `Swift.xcspec` (the file the build system evaluates), not from documentation: it is the only source that gets the divergent feature spellings right (`SWIFT_UPCOMING_FEATURE_IMPORT_OBJC_FORWARD_DECLS` → `ImportObjcForwardDeclarations`) and that records which settings Xcode consults only below language mode 6. Defaults are transcribed **already resolved** — the spec writes them as `$(…)` expressions, and `SWIFT_STRICT_CONCURRENCY`'s would otherwise fall through its `<<otherwise>>` branch and hand every Swift 5 target a `StrictConcurrency` it never asked for. `SWIFT_APPROACHABLE_CONCURRENCY` has no flags of its own; it supplies the default for five upcoming features, three of which are suppressed at language mode 6. First-class `SwiftSetting` factories are used when the emitted `swift-tools-version` allows them (`.defaultIsolation` and `.strictMemorySafety` need 6.2), else the raw flag goes through `.unsafeFlags`. Scalar settings resolve target-then-project — including `SWIFT_VERSION`, so a project that hoists it to the project configuration still gets the right language mode and the right version gate; only the gate falls back to the toolchain version, never the language mode, which must not declare a version the project never named. Settings with no mapping are logged rather than silently dropped. After an Xcode upgrade, run `npm run test:flag-parity` and refresh the table by re-reading `Swift.xcspec` (`plutil -convert json`, `Options` of `com.apple.xcode.tools.swift.compiler`); the file header records the path
- **Resource classification**: Files classified as `.process` (compilable: xcassets, storyboard, xib, strings, xcdatamodeld) or `.copy` (everything else)
- **Filesystem scanning**: After project-file parsing, `scanForUnhandledFiles` walks target directories to auto-exclude Xcode-specific files (Info.plist, .entitlements, .pch) and auto-include bundle-like resource directories (.xcdatamodeld, .xcassets, .lproj, etc.) that SPM can't auto-categorize
- **Auto-sync (project file → Package.swift)**: FileSystemWatchers on `*.pbxproj` and `*.xcproj` trigger silent Package.swift regeneration in package mode (not over a kept manifest, below), and a refresh of the build graph in in-memory mode
- **Auto-sync (Swift files → project file)**: FileSystemWatcher on `*.swift` collects create/delete events into batches — 300 ms after the last event, at most 2 s after the first, with skip folders, dot-folders and `.xcodeproj` internals dropped before timing — and each batch reads the project file once and writes it once on the shared write queue, deciding each path from disk rather than the event kind. Files match project entries by resolved on-disk path (`resolvedPath`, compared through `realpathSync.native`), never by name. A renamed or moved file keeps its entry — ids, every build file, per-file settings — with its `path`, a `name` that repeated the old file name and the comments that show its name updated, and its group child moved when the folder changed. VS Code's `onDidRenameFiles` pairs in-editor renames exactly, at once. Other renames pair by file identity (`dev` + `ino`, which a rename keeps and a replace or a new file doesn't): the watcher records it for each registered file while the file exists — when it starts, after each batch that writes (parsing the written text once more for it), and 300 ms after the project file changes — and takes it again when a create or change reports a registered path, since an atomic save replaces the inode. A gone registered file pairs with a new path of the same identity in its batch, or with one found in a known place when the create comes a batch later. Pairs follow the file anywhere under the workspace except filtered folders and synchronized roots, never onto a registered path or across hard links. Folders too: a `**/*` watcher feeds folder-level events (a folder rename or move arrives as one delete and one create of the folder, with nothing for its contents) into the same batches, filtered before any `stat` and kept only for created folders and deleted folders the project spells. A folder pair — VS Code's rename event, or a created folder with a gone spelled folder's identity — rewrites every element whose own `path` spells the folder (`folderSpellings`): in place for a rename, by the component's position rather than its text; for a move, elements resolving to the folder move under the new parent's group (created if missing), paths passing through it are recomputed relative to their base folder, and descendants whose paths climb out of it with `..` are recomputed so they keep resolving where they did. Everything under the folder — files, subgroups, Core Data models — follows without edits. Folder pairs are decided and written first, then the batch's Swift paths run on a fresh pass over the written text, so a rename and a create inside the renamed folder in one batch land in the renamed group. A new file in a target folder gets its 4 entries (PBXBuildFile, PBXFileReference, PBXGroup child, PBXSourcesBuildPhase entry) in the group `groupForFolder` picks, with missing groups created under the deepest ancestor folder that has one. A deleted file's entries go with all its build files, unless an unregistered file with the same name sits in a known place (a mapped target folder, or a group's own folder); failing a pair, a created file whose name matches exactly one registered entry with a missing file re-homes that entry, keeping its ids, build files and settings. A letter-case rename within a reference's own `path` updates it. Which targets sync is unchanged: those whose folder `resolveGroupForPath` finds a group for.
- **Auto-sync (Core Data models → project file)**: FileSystemWatcher on `*.xcdatamodeld` treats the bundle as one unit (the directory, not the files inside) and updates 5 structures: PBXBuildFile, a `wrapper.xcdatamodel` PBXFileReference per version, PBXGroup child, PBXSourcesBuildPhase entry (momc compiles models — Sources, not Resources), and the XCVersionGroup, whose section markers, in files that use them, are created on the first model and dropped with the last. `children`/`currentVersion` come from the bundle's `.xccurrentversion`, falling back to the sole version; a bundle whose versions drift from what the project file records is re-registered, since a `currentVersion` pointing at a missing version is the same momc failure as no entry at all. Both events run the same routine and decide from disk rather than the event kind, so a rename or atomic replace settles correctly. Shares the swift sync's write queue, with its own per-path 300 ms debounce.
- **Core Data codegen (SourceKit-LSP)**: models with class/category codegen get their NSManagedObject subclasses generated only by Xcode's build, so the SwiftPM-based LSP build can't resolve them. `generatePackageSwift` runs momc per target with a data model into `~/Library/Developer/VSCode/DerivedSources/<workspaceKey>/<Target>/` and folds the files into the module via an `.unsafeFlags` entry interpolating a `coreDataGenerated` preamble variable (`Context.environment["HOME"]` — documented PackageDescription API). SwiftPM folding positional source paths from unsafeFlags is undocumented behavior, accepted deliberately: the repository, the model file, and the project file stay untouched, so the Xcode build/archive pipeline can never be affected — the failure mode is LSP squiggles, never builds. momc failure → manifest emitted without flags. Regen triggers: activation, project-file changes, bundle create/delete, model-contents edits (`**/*.xcdatamodeld/**` watcher — entity edits never touch the project file), the manual Sync Files command, and Clean DerivedData (wipe + immediate regen); in package mode over a kept manifest (below) none of them generates, since the generation returns before the classes. Manifest generation is serialized per workspace; codegen runs are serialized module-wide and land via staging-dir rename so the LSP never observes a half-populated directory. Each output dir carries a `manifest.json` recording what was emitted, and every generation pass garbage-collects stale outputs — a deleted/renamed input or disabled codegen removes its derived files (legacy all-`.swift` dirs included), an emptied tree is removed marker and all, and anything not recognizable as extension output is left in place and logged. The per-target momc loop is `generateCoreDataClasses` in `utils/coreDataCodegen.ts`, which the in-memory mode runs too, there with each output's inputs recorded in its manifest so that an unchanged model costs no momc run.
- **Reconcile**: `vsxcode.syncProjectFiles` (and activation) catches up on changes the watchers missed, in order, whether or not a target folder is mapped: a group whose folder is gone is re-pointed to the one sibling folder holding files with all its direct children's names (gone folders are taken in path order and a sibling is taken once per run, so a second gone folder it also satisfies has its files re-homed one by one instead); letter-case drift in file paths and group spellings is fixed; an entry whose file is gone is re-homed when exactly one unregistered Swift file anywhere in the workspace (outside skip folders and synchronized roots) has its name, and left when several files match or when several missing entries share the name; the entries still gone are put to the user in a non-modal notification with **Remove** (re-checked on the write queue, so a file restored meanwhile keeps its entry) and **Keep** (remembered per entry in workspace state, so activation doesn't ask again; Sync Files always asks; the memory drops entries that stop being gone); then each unregistered file in a target folder is added, creating missing groups, unless a still-missing same-target entry has its name. The sync module never shows UI: the prompt and the memory are injected from `extension.ts`. Core Data models are also removed when the bundle is gone from disk, since a stale XCVersionGroup fails the build with momc's "No current version for model". Removal requires the model to be absent both at its resolved path and by name, so an unresolvable group tree is never read as a deletion.
- **Auto-configure**: On activation, auto-detects first project/target/simulator and stores `BuildTaskConfig` to workspace state
- **SwiftPM-generated projects**: a project whose object ids use SwiftPM's `OBJ_n` form (`swift package generate-xcodeproj`) sits beside the package's own Package.swift, so VSXcode asks before managing it. Before anything that writes, a modal dialog lists each file VSXcode would change in the workspace's mode, with the backup each would get: in package mode Package.swift, the workspace settings file (`.vscode/settings.json` or the open `.code-workspace`), `.vscode/.swift-format` and the project's definition file (`project.pbxproj` or `project.xcproj`); in in-memory mode the last two alone, with a text that says VSXcode generates no Package.swift and writes no SourceKit-LSP settings there (the package's own manifest stays; beside the Swift extension the notice about doubled answers comes at once, whose first choice can write one entry to the settings file, on a click). **Use VSXcode fully** copies each existing file to `<file>_backup` (then `_backup-2` and so on; an existing backup is never overwritten) and turns everything on. "Fully" is remembered for the files it was given for: given with the in-memory list it is kept under a workspace-state key of its own (`swiftPMProjectsFromMemory`), not as the released `full`, which stands for the four files backed up and lets VSXcode manage in either mode. So a later window of that workspace in package mode (an older Xcode selected), and an earlier version, which reads only the released key, ask again with the four files before a generation replaces the package's own manifest. The mode is asked for lazily, so a workspace kept as a package runs no toolchain probe. **Keep it a SwiftPM package** changes nothing — no Package.swift, settings, file sync, build tasks, swift-format profile or terminal skip list — and is remembered per project file under the workspace-state key `swiftPMProjectChoices`. A destination chosen in such a workspace, through the device picker (a selection can be left there from a time it was used fully) or the build-task wizard, is stored and writes no settings. Dismissing does nothing and asks again on the next open. The Generate commands offer the choice again, after their project pick, with package mode's four files, since they lead into that mode; "Keep" chosen there in a window that is in in-memory mode also ends that mode (VSXcode's client, build server and background build stop). The decision logic is in `utils/swiftPMProject.ts`, which doesn't import `vscode`; `setupFullExtension` holds every automatic write until the workspace is managed. A silent regeneration checks that when its run starts, not when it is queued, and Keep from a Generate command applies inside the dialog callback, so a regeneration queued while the dialog was open never writes. Using VSXcode fully from a Generate command generates again once the workspace is managed, as activation does, so a project change saved while the dialog was open still reaches Package.swift
- **Task chaining**: build-install completion triggers run-and-debug; debug session end kills debugserver
- **Physical device support**: Build → device symbols → install via devicectl → poll device ready → launch console → attach lldb-dap. The attach hands lldb the Symbols folder Xcode extracts from the device's shared cache (`utils/deviceSupport.ts` finds it in both the flat layout of Xcode 26 and earlier and Xcode 27's per-architecture layout). When it is missing, the run refreshes the device record from devicectl (an iOS update spells a new folder) and, if the selected Xcode's xcodebuild has `-prepareDeviceSupport` (Xcode 26.6 and 27 do), runs it with `-destination platform=iOS,id=<CoreDevice id>` under a cancellable "Preparing debug symbols" notification before the install — always device mode, since the download mode answered "not available" for every build tried and then hung, and always with a destination, since without one xcodebuild takes the first device it finds. The preparation is one job per folder shared by every run that needs it: a run only waits on it, so a re-run after a build fix joins the copy instead of killing it; Cancel or a failure warns once and the run attaches without symbols. Xcodes without the flag keep the "Open Xcode" prompt. Device listing reads devicectl's JSON version 5 `properties` dictionary when `info.jsonVersion` is 5 or later (Xcode 27's CoreDevice, which every installed Xcode's devicectl uses and which also lists simulators with `reality: "simulated"`) and the deprecated top-level keys otherwise; both branches share one inclusion rule, and simulators stay sourced from simctl
- **Xcode version gating**: `utils/xcodeToolchain.ts` describes the selected Xcode once per developer directory (re-detected when `xcode-select -p` or the bundle's `version.plist` changes) and the simulator UI choice branches on its version; the other Xcode 27 differences key on their own signals (devicectl's `info.jsonVersion`, the compiler note's wording). Xcode 27 removed Simulator.app, so from major 27 the simulator is revealed by handing Device Hub's `devices://device/open?id=<udid>` URL to the selected bundle (`open -a <DeviceHub.app> <url>`, falling back to opening the bundle), and before that by opening `Simulator.app` under the developer directory — never `open -a Simulator`, which LaunchServices resolves to whichever Xcode registered last. The supported-language-mode probe accepts both compiler wordings (`-swift-version` up to Swift 6.3, `-language-mode` from 6.4). Older Xcodes keep their previous behaviour on every one of these paths
- **Product name**: Build & Run installs `<product name>.app` from the build's products folder and attaches to a process of that name, the stale-install check compares it with installed apps' names, and the selection stores it (`BuildTaskConfig.productName`). The name is the one Xcode builds by, the `PRODUCT_NAME` build setting as Xcode evaluates it for the target (`utils/productName.ts`, through `parsers/settingScope.ts`): the target's value before the project's, `$(TARGET_NAME)`, `$(PROJECT_NAME)` and the settings of both levels followed, `c99extidentifier` applied. The target's `productName` field is not that: Xcode writes it when the target is made and leaves it there, and Xcode 27's app template writes `MyApp` whatever the target is called, so a selection taken from the field made Build & Run look for `MyApp.app` beside the `<target>.app` Xcode had built. The field remains the guess for a value VSXcode can't evaluate from the project file: a name defined nowhere in it (an `.xcconfig` may define it), an operator other than `c99extidentifier`, or no value at all (for which Xcode itself builds `.app`). Auto-configure, the build-task wizard, the target pick and the sidebar's data all resolve it this way, and the stored name follows the project: it is resolved again when the workspace opens and on every project-file change, so a selection stored by an earlier version and an edited `PRODUCT_NAME` are picked up without a new pick. A renamed target is not followed: the selection names the target, and a name the project no longer has is left as it is until the user picks again. Measured on Xcode 27.2. Pinned by `npm run test:product-name` and `npm run test:swiftpm-project`
- **Build destination flags**: on every Xcode, a build, build-install, build-for-testing or test command names its destination and nothing else: `-destination "id=<udid>"` for a simulator or a device, `-destination 'platform=macOS'` for My Mac (`xcodebuildDestinationFlags`). It never passes `-sdk`. That flag becomes an `SDKROOT` override on every target of the build, package macros included, so on the simulator a macro is built for iOS, can't run on the Mac, and the target using it fails with "external macro implementation type … could not be found". `-sdk` dated from the first build command, which named no destination; with one, the SDK, triple and product folder are the same without it, and DerivedData built with it is not rebuilt. Measured on Xcode 27.2; older Xcodes get the same commands without having been measured. Pinned by `npm run test:build-commands`
- **SourceKit-LSP (package mode)**: the destination's SDK arguments reach SourceKit-LSP through the workspace's `swift.buildArguments`, whose `-Xswiftc` pairs the Swift extension passes to the server, so the editor type-checks the side of `#if targetEnvironment(simulator)` that the build compiles: a simulator gets a block with the iPhoneSimulator SDK and `arm64-apple-ios<deployment>-simulator`, a physical device the iPhoneOS SDK and `arm64-apple-ios<deployment>`, and My Mac (or a project with no iOS platform) none, so SwiftPM's host SDK applies (`utils/sourceKitLSP.ts`). No block is written while the root's `Package.swift` is a kept one (below). SwiftPM passes its host `-target` first and these after it; the later one wins. The block goes first and the user's own entries follow in their order. It is recognized by its shape (any destination, Xcode or deployment version), so only it is ever replaced, and while the workspace has no value the user setting is carried over, since a workspace value replaces it. Earlier versions used `swift.sourcekit-lsp.serverArguments` instead: every change to it raised the Swift extension's "requires the language server be restarted" prompt (2.16.7), and the extension's next release (vscode-swift `2b0ad5c`, #2369) makes it machine-scoped, so VS Code ignores workspace values and refuses to write them. The block is moved out of it while VS Code still shows the value; once that release hides it, the stale key stays, ignored. SourceKit-LSP reads its arguments only at launch, so a change is followed by `swift.restartLSPServer` (not awaited); an unchanged value (another simulator, another device) is neither rewritten nor restarted. The Swift extension also applies `swift.buildArguments` to its own `swift build`/`swift test`/debug builds, which reach only the generated package unless `swift.searchSubfoldersForPackages` is on. The generated test targets keep their simulator XCTest search paths whatever the destination: `import XCTest` resolves for the device triple with them first. Rejected, measured on Xcode 27.0 (Swift 6.4) with Swift extension 2.16.7 and its `main`: `swift.swiftSDK` with a Darwin triple (SwiftPM builds `arm64-apple-ios` for macOS under `swiftbuild` and against the macOS SDK under `native`), and `.sourcekit-lsp/config.json` (the Swift extension prompts on every change to it, and SourceKit-LSP asks the user to trust the workspace)
- **A kept manifest (package mode)**: a `Package.swift` in the workspace root without VSXcode's marker line (`rootManifest` gives `own`: a package of the user's own beside the project, or a manifest generated before 3.1.0, which carries none) is replaced only by a Generate command, which shows the difference and asks. Until then package mode does nothing for the language support there. A generation nobody asked for (`generatePackageSwift` with `silent`: activation, the project-file watcher, the reconcile, the Core Data watchers, the Swift extension appearing, Clean DerivedData's regeneration) returns before it generates anything, Core Data classes included, and the two other writers of the destination's `swift.buildArguments` block, the device pick and the build-task wizard, store the selection and write nothing (`keepsRootManifest` and `settingsWaitForManifest` in `extension.ts`). The block is made for the generated package: with it `swift build --build-tests` and `swift test` of a plain package fail (Foundation scanned against the iPhoneSimulator SDK for the host, measured with Swift 6.4.2), and the Swift extension hands that setting to its own builds and test runs of the package in the root. A SwiftPM-generated project is not kept: its own dialog names the manifest and backs it up, and a generation there replaces it as before; so the device pick reads the project also for the Mac when the root's manifest has no marker. Over a kept manifest a Generate command writes the block only once the overwrite is approved, directly before the manifest, which is the order every generation uses, so a command declined at the difference changes nothing; in an in-memory window it still leaves the mode at that moment, and the settings pass runs once. VSXcode's log says once per window that the manifest is kept, and a notice once per workspace (workspace state `keptManifestNoticeShown`), whose button runs `vsxcode.createFromXcodeproj`. Nothing awaits that notice: the command queues behind the generation that showed it, which would then wait for itself. 3.13.0 replaced such a manifest when the folder opened. Known limits: until the command is run, the Xcode project's files have no language support from VSXcode in such a window; a block already in the settings stays, on which the Swift extension's own builds and test runs of the user's package fail until it is removed by hand or a generation is asked for, and so does a `swift.sourcekit-lsp.disable` entry the in-memory notice wrote, which only a settings pass removes; with two projects in the root, of which one is SwiftPM-generated, the device pick (the selected project) and a generation (the first project) can disagree about whether the manifest is kept; the notice about a missing Swift extension is not shown there; a manifest VSXcode generated whose marker line was deleted by hand names, after a Clean DerivedData, generated classes that are gone; the back-to-back order of block, restart and manifest after an approved overwrite is measured in the harness, not in a window. Pinned by `npm run test:swiftpm-project`
- **Build graph**: `buildServer/buildGraph.ts` computes, from the project file alone, what a build server answers for each native target: module name, Swift sources, target and package dependencies, and Swift compiler arguments for a destination and a configuration. Only the in-memory language support calls it. It follows Xcode's own rules rather than SwiftPM's conventions, each measured on Xcode 27.2 and held to the selected Xcode by `npm run test:build-graph`. A target is computed for the destination's platform when it supports it (`platformsSupported`), else for its own: a Mac-only target for macOS under an iOS destination, an iOS-only one for an iOS device under My Mac, each with its platform's SDK, triple and products folder (`Debug`, `Debug-iphonesimulator`, `Debug-iphoneos` under the products root). Sources are the Swift files of the Sources phases (by the file type the project records, else the `.swift` name), every `.swift` file of the synchronized folders the target owns minus the file paths its exception set lists, and the files other targets' folders list for it (an exception set means exclusion or inclusion by whether the target owns the folder; a folder name in a set changes nothing). Inside a synchronized folder, hidden files and folders count; a folder that is one item to Xcode (the folder-like extensions of its file-type specs, `.xctest`, `.lproj`, `.swiftpm`, any letter case, and only with a stem), a folder named `.git`, `.svn`, `.hg` or `CVS`, and a linked folder are not entered. The list is sorted, so both project formats give the same one. Each target also carries the Core Data model bundles Xcode compiles for it (`dataModels`: the `.xcdatamodeld` version groups of its Sources phase, the bundles in the synchronized folders it owns minus the paths its exception set lists, and those other targets' folders list for it; a bundle is one item, so its path in a set counts where a plain folder's name does not), what momc is told about it (platform, deployment target, language version) and the synchronized folders its files come from (`synchronizedFolders`). Setting values are evaluated the way Xcode evaluates them for the target before anything uses them (`parsers/settingScope.ts`): `$(NAME)` and `${NAME}` go through the names Xcode sets itself (`TARGET_NAME`, `SRCROOT`, `PROJECT_DIR`, `SDKROOT`, `BUILT_PRODUCTS_DIR`), then the target's settings, then the project's; a name defined nowhere is empty; a list item that is exactly one reference becomes the words of its value. The flag computation is `swiftFlagModel`, shared with `generateSwiftSettings`: the graph hands it evaluated settings, the manifest path the raw ones, so Package.swift is unchanged (pinned by the recorded `swift-settings.json`). The module name is `PRODUCT_MODULE_NAME`, else the product name through `c99extidentifier`. `-enable-testing` follows `ENABLE_TESTABILITY` (which forces the Swift setting) or `SWIFT_ENABLE_TESTABILITY`; `-parse-as-library` follows `SWIFT_LIBRARIES_ONLY` or a lone source that isn't `main.swift`; the deployment version is the setting's when it evaluates to a plain version, else the `DefaultDeploymentTarget` of the SDK's `SDKSettings.json`, whose test search paths test targets also get; `-F <products>/PackageFrameworks` goes to a target with a package product in a build phase and to the test bundle it hosts; header search paths resolve from the project folder, `<dir>/**` expanding level by level without Xcode's default excluded subfolders and stopping at the 1,024 folders Xcode takes from one such path (walked once per graph, not once per target). Not translated: Objective-C and C arguments, bridging headers, `.xcconfig` contents and values only Xcode supplies (a deployment version set that way becomes the SDK's default: a valid triple that can hide an availability error), per-file platform filters, package targets, and targets for watchOS, tvOS or visionOS, which take the destination's platform. Once a build has compiled a target, Xcode's own arguments take the translation's place (Xcode's own arguments, below)
- **Build server**: `buildServer/server.ts` is the Build Server Protocol endpoint through which SourceKit-LSP will get each file's target and compiler arguments from VSXcode instead of from a generated package. Only the in-memory language support starts it. `startBuildServer(model, options)` makes a private folder under the system temp folder (`mkdtemp`, mode 700, named `vsxcode-bsp-<process id>-…`) holding a unix socket (mode 600) and `bsp/vsxcode.json`, whose `argv` is `/usr/bin/nc -U <socket>`; that folder is the `XDG_DATA_HOME` to start SourceKit-LSP with, the second place it looks for a connection file after the workspace's own `.bsp`. The temp folder is used because a socket path may have 104 characters and VS Code's storage paths are longer. A host that dies leaves its folder there, so a start first removes the folders whose name carries the id of a process that is gone; one carrying a live process's id, or none, is left alone, so two windows starting together can't remove each other's. The model is the project folder and the build graph's targets; the server never reads the project. It answers `build/initialize` (`dataKind: "sourceKit"`, with the index store and database paths, `sourceKitOptionsProvider` and `prepareProvider` inside `data`), `workspace/buildTargets` (ids `vsxcode://target/<name>`), `buildTarget/sources`, `textDocument/sourceKitOptions` (the target's arguments, the project folder as working directory), `workspace/waitForBuildSystemUpdates`, `buildTarget/prepare` (awaiting the owner's `prepare` callback; a rejection is logged and answered all the same) and `build/shutdown`, and ends the connection on `build/exit`. A void reply is `{}`, never `null`: with `null` SourceKit-LSP skips its refresh after preparing (`textDocument/sourceKitOptions` is not void, and answers `null` for a target the model doesn't have). `update(model)` sends `buildTarget/didChange` with `changes: null` when the model differs from the current one, which makes SourceKit-LSP ask again and request a diagnostics refresh from the editor about 0.6 s later; an equal model sends nothing. `changed()` sends the same notice with the model unchanged, after which SourceKit-LSP takes every target's preparation for out of date and a diagnostics request asks to prepare again. `dispose()` removes the folder, then ends the connections: a closing window gets little time, and an open connection outlives the socket's name. It is written with `vscode-jsonrpc/node`, loaded through the package's `exports` map. Pinned by `npm run test:build-server`
- **Swift extension optional**: VSXcode's manifest requires LLDB DAP alone (`extensionDependencies`), and brings itself what it took from the Swift extension. The build tasks name a problem matcher of VSXcode's own, `$vsxcode-swiftc` (package.json), whose definition is the Swift extension's `$swiftc` word for word, owner `swift` and source `swiftc` included, so a build's errors show in the Problems view as they always did. Measured in package mode beside the Swift extension: a build's entries and the editor's stand side by side (two entries for one error after a failed build, the build's staying until the next build), under the Swift extension's matcher, under one with an owner of its own, and under this one alike. The manifest registers `.swiftinterface` for the language `swift`, which VS Code knows only by `.swift`: without it a generated interface opens as plain text. Package mode's language server is the Swift extension's SourceKit-LSP, so while `vscode.extensions.getExtension('swiftlang.swift-vscode')` gives nothing (not installed, or disabled: VS Code gives the same for both) `configureSourceKitLSP` writes nothing, since VS Code refuses a write to a setting no extension registers, and restarts nothing; `Package.swift` is generated as before. The first such call in a window shows one notice, whatever the destination, with **Show Extension** (`extension.open`, the page that offers Install or Enable; VSXcode installs nothing itself, and VS Code's own install command did not return when run unattended) and **Don't Show Again** (global state). When VS Code reports the extension as newly there (`vscode.extensions.onDidChange`, measured to fire without a reload, with `swift.buildArguments` writable inside the event), package mode runs the silent regeneration that a project change runs, whose gate keeps it out of a workspace VSXcode doesn't manage, which holds back over a kept manifest, and which writes the settings behind the manifest. VS Code no longer activates the Swift extension before VSXcode; nothing needs that: `swift.buildArguments` is registered from its manifest and `swift.restartLSPServer` activates it when run. Debugging goes through LLDB DAP's own `lldb-dap` type. One thing the Swift extension does for every such session goes with it: at the first breakpoint stop it removes and adds again every source breakpoint the adapter has not marked verified, a workaround for older lldb-dap binaries. Under Xcode 27.2 it has nothing to do: on a simulator (attach) and on My Mac (launch) the adapter marked breakpoints set before the run verified by itself, with and without the Swift extension. VSXcode does not carry the workaround: older toolchains stay in package mode, where the Swift extension is what gives the editor its language support. Known limits: the Swift extension looks for a package when a file gains focus, so on the very first open of a project, when the file was focused before `Package.swift` existed, its server starts with the next focus change, as before this change; a debug run on a device without the Swift extension was not measured (no device could be reached). Measured with VS Code 1.145, Swift extension 2.18 and LLDB DAP 0.4.1. Pinned by `npm run test:swiftpm-project` and `npm run test:editor`
- **Language mode**: each workspace's language support runs in one of two modes, decided when its window opens (`utils/languageMode.ts`, `decideLanguageMode`). **Package mode** where the workspace root holds a `Package.swift` with VSXcode's marker line (`MANAGED_MANIFEST_MARKER`, the generated manifest's third line since 3.1.0): an existing workspace, or one where a Generate command was run. Else package mode where the selected toolchain is older than Swift 6.4 or has no `sourcekit-lsp` to find (the probe, 0.1 s of `xcrun`, asked only without VSXcode's manifest). Else **in-memory mode**. Nothing else is stored: the manifest in the folder is the workspace's memory of its mode, so a generated manifest deleted by hand is not brought back, and the mode is fixed until the window reloads, except through a Generate command. VSXcode's log names the mode and its reason once per managed window. Only a workspace VSXcode manages enters in-memory mode: activation asks the rule before the SwiftPM-project question (whose dialog lists the files of the mode), lazily, so a workspace kept as a SwiftPM package answers without a probe, and enters the mode (its state, the disk watcher, the start) only once that question is settled with "fully" or was not needed; a kept or dismissed workspace starts nothing, whatever stores a selection there. In in-memory mode VSXcode writes none of the package files by itself, and a start that fails does not generate them either: the Swift extension being optional, a generated package may have no language server behind it, and the folder would hold generated files for good. The states of the support there: *never begun* (activation found nothing selected: no project in the root, no target but test targets, a target that builds for no listed simulator nor the Mac, which is also an iOS-only project while Xcode's first launch is pending) logs once, and a refresh request begins the start once a selection is stored, which the wizard asks for right after it stores one (the request is a module-level function and reaches the start through a hook activation arms only when its own setup has ended with nothing selected, so a request that arrives between auto-configure's stored pick and activation's start never brings a second start); *starting or running* refreshes as before; *failed* (at activation, after Clean DerivedData, from the restart command) shows one warning per failed start with the reason and **Try Again** and **Generate Package.swift**, after which a refresh request does nothing and only the restart command or Clean DerivedData starts again; *ended* by a Generate command or by "Keep it a SwiftPM package". The Generate commands are the way into package mode: at the moment the manifest is about to be written, or is found up to date (`GenerationOptions.packageModeFrom`, so after a diff prompt or the SwiftPM dialog was answered; a declined one changes nothing), VSXcode stops its own support, the window is in package mode, the destination's settings are written, and then the manifest. The order is measured: the Swift extension starts its server as soon as the manifest's editor opens, and settings written after that restart a server that is still starting, which fails ("Client is not running and can't be stopped. It's current state is: starting") and left the probe file without answers; settings first, that server came up with them and gave the file's error 4.5 s after the command. Package mode keeps its own order, settings before it looks at the manifest. **VSXcode: Restart Language Server** (`vsxcode.restartLanguageServer`) stops and starts VSXcode's own support in in-memory mode (110 ms measured, another server process, the open file's diagnostics live again with no edit, one background build after it, as after a reopen), also after a failed start; in package mode it runs the Swift extension's restart, or says that there is no server of VSXcode's to restart. The toolchain is read when the window opens, so after `xcode-select -s` an in-memory window goes on with the Xcode it opened with until it reloads. Known limits: a manifest generated before 3.1.0 carries no marker and counts as the user's own; a workspace kept as a SwiftPM package gets VSXcode fully only through a Generate command, which is package mode; with nothing to select (an iOS-only project and no simulator at all) the editor has no language support from VSXcode, where package mode generates the package regardless; in package mode a manifest VSXcode did not write is kept, so the Xcode project has no language support there until a Generate command is run (A kept manifest, below); package mode is otherwise unchanged, including that the one-target fixture with an Objective-C file and a macro-using file in its target folder got neither diagnostics nor hover from the Swift extension's server within four minutes (not looked into). Measured with Xcode 27.2, VS Code 1.145 and the Swift extension 2.18. Pinned by `npm run test:swiftpm-project`, `npm run test:language-support` and `npm run test:editor`
- **In-memory language support**: `providers/languageClient.ts` gives the editor its Swift support without writing anything in the workspace: VSXcode starts the selected Xcode's `sourcekit-lsp` itself, with the build server's folder in `XDG_DATA_HOME`, and serves the workspace folder through a client of its own (`vscode-languageclient`). In package mode none of it runs or loads: `extension.ts` takes only types from the module and loads it with `require` when a start is begun, and the module loads the client library the same way, so a window in package mode loads neither the client, nor the build server and graph, nor the two libraries (the mode's rule and its toolchain probe live in `utils/languageMode.ts` for that reason). While the mode is in-memory the two automatic writes of package mode are off: `regeneratePackageSwift` (every watcher, sync and reconcile path) refreshes the build graph instead, and `configureSourceKitLSP` (the settings block) returns. The Generate commands still write when asked. With a selection stored from an earlier session the start runs beside the workspace setup, because auto-configure then only loads the sidebar's data: first diagnostics come 0.5 s after the window's extensions start instead of 1.4 s. Without one it waits for auto-configure's pick. The start computes the build graph for the stored destination and scheme (Debug), starts the build server, then the client. With no Xcode description, or a start that fails, it takes down what it started and the user is told (Language mode, above); with no selection no start is begun. The client serves Swift, Objective-C and Objective-C++ files under the folder (C and C++ unless Microsoft's C/C++ extension is active), Swift files of package checkouts in the editor's build folder, and its own reference documents. The folder limit is a relative pattern on the folder's URI, since a plain string pattern matches nothing when the folder's name holds glob characters. SourceKit-LSP registers completion, signature help, folding, semantic tokens, inlay hints and pulled diagnostics after the start for `[{ language: "swift" }]` alone, and the library prefers a registration's own selector, so the registration middleware replaces each with the client's entries for the languages named; without it those features follow every Swift file the window opens. The `workspaceFolder` option makes `initialize` name the folder alone. The server is launched through the command form of the library's server options, so the library owns the process: a launch that fails rejects the start, the exit is logged, and a server alive 2 s after its shutdown is terminated. The library's crash handling (a restart, four in three minutes at most) applies only from the first start that succeeded until the stop: otherwise a start that failed is followed by the library's own attempts, after the user was told that it failed. After a crash restart requests work again, and the open files' diagnostics came back by themselves 0.2 to 0.4 s later in ten restarts measured on 2026-11-16; the three restarts measured first that day, while index jobs of 6 to 15 s ran, left them empty until the next edit. That state could not be brought back (not with a fresh index folder, not with the build server answering 4 s late), so its cause is not known and nothing works around it. Generated interfaces and macro expansions open as read-only documents of the scheme `vsxcode-sourcekit-lsp` (the Swift extension registers a provider for the server's own `sourcekit-lsp`), their URIs converted through Node's `URL` because `vscode.Uri` does not round-trip a query that holds both `=` and `%3D`, their text asked with `workspace/getReferenceDocument`; `workspace/peekDocuments`, which the server sends for Expand Macro, opens the peek view after a placeholder peek beside the position, as the Swift extension does. The active document is reported when the server offers that at version 1 or later, a document the client doesn't serve as none. The client registers no formatter, so VSXcode's swift-format provider stays the only one VSXcode registers: the three formatting features are left out in `registerFeature`, which the library calls from the base constructor, so the override uses nothing of the subclass. SourceKit-LSP's index, index database and module cache live under `~/Library/Developer/VSCode/Index/<workspace key>/`, with the marker file the Core Data tree uses. A stop first stops a running build of the editor's, lets a refresh that is running finish, stops the client and disposes the build server together, and resolves only once the build's and the server's processes are gone: the client's stop can run into its 2 s limit while the server indexes, so the process's handle is taken before it (the library drops its own in the stop), its exit is waited for up to 1 s, and then it is killed. Deactivation does that within the 5 s VS Code gives a closing window, after waiting for a start still under way; a host that dies without it takes the server along, which exits when its input closes. The refresh keeps the server current: `LanguageSupport.refresh(reason)` reads the stored selection and the project file, computes the graph and hands it to the build server, which sends `buildTarget/didChange` only when the model differs; one runs at a time, and requests made meanwhile are folded into one more run. `extension.ts` chains every request onto the promise of the latest start, so one made while a start is under way (activation's, which reads the project file beside a reconcile that may write it, or Clean DerivedData's) runs as soon as that start resolves. What regenerates `Package.swift` in package mode refreshes here: the project-file watcher, the sync's and the reconcile's results, Core Data bundle and content changes. So does a stored selection (`updateConfig`, through which the project, target, scheme and device picks pass, and the build-task wizard). And files on disk: a synchronized folder gains and loses files without any project-file change, so a watcher on `**/*`, made only in this mode, hands every path to the support: a changed one only makes the build output older (the editor's builds, below), and of the created and deleted ones the support keeps a path under a synchronized folder of the current graph that is a Swift file, a folder, or gone (a deleted folder can't be told from a deleted file) and debounces the kept ones into one refresh, 300 ms after the last and 2 s after the first at most. The sync's path filters are not used there: inside a synchronized folder the graph reads hidden folders, `node_modules`, `Pods` and the like, as Xcode does. A destination switch flips an open file's diagnostics 0.7 to 2.5 s after the notice, with no restart; only a destination for which nothing is built yet shows them when its first build has ended. Core Data classes: `generateCoreDataClasses` runs momc for the model bundles the graph names for each target, with the graph's module name as Xcode passes it, and the graph is computed again with the generated files. A momc run costs 0.35 to 0.7 s and replaces the output folder, so what an output was generated from (module, platform, deployment target, language version, every model file's size and modification time) is recorded in its `manifest.json`, and an output that still stands is taken as it is. The start never runs momc: it serves what stands and asks for a refresh that generates the rest, so a window reopened on a project with models still shows its first diagnostics in 0.5 s. Clean DerivedData's pick for the editor's tree deletes the workspace's index folder, and the editor's build folder in it, between a stop and a new start; a new start that fails is told as at activation, and nothing is generated. Other targets' and packages' modules come from Xcode's build output, which VSXcode builds for the editor itself, in a folder of its own and in the same way for every destination (the editor's builds, below). Beside an enabled Swift extension, every Swift file gets its answers from both servers once that extension holds a folder, which VSXcode tells the user and offers to end (Beside the Swift extension, below): a workspace whose root holds a `Package.swift` of the user's own from the window's start (one VSXcode generated means package mode), and one with a local package from the moment a file of it gains focus, when that extension takes the package's folder for its own by a step VSXcode has no part in (its own SourceKit-LSP there, built for the Mac, with an index build in the folder's `.build`); a checkout in the editor's build folder was not taken (Swift extension 2.18). Not there yet: paths VS Code's own watcher leaves out (`files.watcherExclude`) bring no event, so a Swift file added there inside a synchronized folder reaches the graph with the next other refresh. Measured with Xcode 27.2 (Swift 6.4), VS Code 1.145 and the Swift extension 2.18. Pinned by `npm run test:editor` and `npm run test:language-support`
- **Beside the Swift extension (in-memory mode)**: the Swift extension starts its own SourceKit-LSP once it *holds a folder*: one with a `Package.swift`, a `compile_commands.json`, a `compile_flags.txt` or a build-server configuration, at the workspace root when the window opens or on the way up from a file that gains focus, which is how a local package's folder is taken (also at the window's start, when such a file is restored as the active editor). Its client selects documents by language for the whole window, so from then on every Swift file gets its answers twice (hover, outline, completion, syntax errors); narrowing VSXcode's client would change nothing. `providers/swiftExtensionWatch.ts` watches that extension through its public API once VSXcode's own client runs: `activate()`, `waitForWorkspaceContext()` (or the older `workspaceContext` property) and `onDidChangeFolders`, which replays `add` for the folders already held. The watch is no part of the start, on which refreshes and the stop chain: nothing awaits it, an activation or a context that never settles holds nothing up, and one that rejects, or an API without the event, is logged once. The Swift extension awaits each folder listener before its next folder event (`focus` came 0.98 s after `add` beside a listener that returned at once, 15.0 s after it behind one that took 15 s), so VSXcode's listener only decides and returns, and catches what it throws, since the replay calls it unguarded. At the first `add` in a window, unless that extension's own `swift.sourcekit-lsp.disable` is on, one notice offers three choices, and nothing is written unless the first is taken. When the folder that brought the notice is the workspace's root, a package of the user's own beside the project, the notice adds what turning that server off costs there: VSXcode then answers for the package's files, in full only once a build of the project has compiled the package (measured in such a workspace: the root `Package.swift` stays byte-identical, a file of the package has two hover results beside the Swift extension and one, from VSXcode's server, without it). It is one notice per window whichever watch shows it (a module-level flag). A second watch in a window follows only a first that found no extension: VS Code keeps an activated extension there until the window reloads (uninstalled through the launcher while the window was open, the Swift extension stayed there and active, and no change was reported). **Turn Its Server Off Here** writes `swift.sourcekit-lsp.disable: true` to the workspace settings (that server stops at once, with no reload; by the setting's own description that extension's swift-testing discovery then "will not work correctly" for a package it holds) and then stores a mark in workspace state (`swiftExtensionServerTurnedOff`); a write VS Code refuses (a settings file that doesn't parse) is logged and shown with VS Code's reason, and no mark is stored. **Show Extension** opens that extension's page, where it can be disabled for the workspace, for which VS Code has no command. **Keep Both** is stored (`swiftExtensionKeepBoth`): such a workspace gets no watch, so the Swift extension is not activated for it. A notice closed without a choice comes again in the next window. The watch follows VSXcode's client: it begins whenever a start succeeds and none is on (activation's, a first start begun later, one by the restart command, Clean DerivedData's new start after a failed one), begins again when the extension appears while the window is open, and ends when a start fails and when the in-memory mode ends (a Generate command, "Keep it a SwiftPM package"); a notice still open then, answered with its first choice, writes nothing, since the Swift extension's language server would then be the only one that answers (the choice asks whether VSXcode's own client runs when the answer comes, not for the watch that showed the notice). Package mode's language server is the one that entry turns off, so `configureSourceKitLSP` ends by undoing it (`restoreSwiftExtensionServer`): with the mark set and the workspace's value still `true` the entry is removed and the mark cleared; a value the user changed or removed only clears the mark; a removal VS Code refuses keeps it for the next pass. The order is fixed: the destination's arguments first, then the removal, on which the Swift extension starts its server with them, and no `swift.restartLSPServer` in that pass. Measured the other way round (removal, arguments, restart), the restart met the client while it was starting (`Client is not running and can't be stopped. It's current state is: starting`) and the server went on without the arguments, `No such module 'UIKit'` for good. An entry that is on without VSXcode's mark (the user's own, or one a committed settings file carried to another checkout) is left alone and logged once per window: the generated package then has no language server. Known limits: a second pass that changes the arguments in the moment after the removal (a device picked just then) may not reach the server the removal started, since both passes can skip the restart and a restart fails anyway while that client is starting, so the next change of destination brings them; the Swift extension also starts no server for a workspace folder whose own path matches `files.exclude` or `swift.excludePathsFromActivation`, which VSXcode doesn't evaluate, so the notice comes there too; a server turned on again by hand is noticed in the next window; the entry's write is a file change like any other, so one background build with nothing to do follows it; a SwiftPM-generated project switched to **Keep it a SwiftPM package** after the choice keeps the entry; the package folder that extension took keeps its `.build`. Measured with VS Code 1.145 and the Swift extension 2.18 (API 1.0.0). Pinned by `npm run test:language-support`, `npm run test:swiftpm-project` and `npm run test:editor`
- **The editor's builds (in-memory mode)**: other targets' and packages' modules come from Xcode's build output, so VSXcode builds the project for the editor itself, in the background, and in the same way for a simulator, a physical device and My Mac. The build goes into a folder of VSXcode's own per workspace, `~/Library/Developer/VSCode/Index/<workspace key>/DerivedData` (`editorDerivedDataPath`, `utils/destination.ts`), which the workspace's schemes and destinations share as Xcode shares its own: `Debug-iphonesimulator`, `Debug-iphoneos` and `Debug` lie side by side, and a second build for any of them compiles nothing. The command has one shape (`editorBuildCommandLine`, `generators/buildTasks.ts`): `xcodebuild -project … -scheme … -configuration Debug -destination … -derivedDataPath <folder> CODE_SIGNING_ALLOWED=NO VSXCODE_EDITOR_BUILD=YES -IDEBuildingContinueBuildingAfterErrors=YES build-for-testing`, each argument in single quotes, since the workspace key carries the folder's name, with `id=<udid>` for a simulator, `generic/platform=iOS` for a device, so that no phone has to be there, and `platform=macOS` for the Mac. `buildServer/prepare.ts` decides what a `buildTarget/prepare` request waits for and runs the command (`/bin/zsh -c`, a process group of its own) under the Xcode the window's language server came from (`DEVELOPER_DIR` in its environment), with its output shown nowhere (it is read for the compiler arguments Xcode passes, below); VSXcode logs its start with the reason and its end with the exit code, and for a build that failed the first error lines of its output. The build signs nothing, installs nothing, leaves out the Dev Bundle ID override the user's commands carry and asks nothing of a device or an account, so it needs no condition and is the same for every destination. The design before it ran the Build button's own command into the user's own build folder, and so had to wait on the Mac and on a device for a build of the user's to sign the app, ask the phone for its development services, and keep out of the way of a debug session. `build-for-testing` builds the test targets and the modules only they use; on a 36-target app it took 41.7 s the first time where `build` took 37.7 s. `VSXCODE_EDITOR_BUILD=YES` reaches the project's script phases, where a script can skip itself, and changes no compiler argument. `-IDEBuildingContinueBuildingAfterErrors=YES` is Xcode's "continue building after errors" as xcodebuild takes it (as two arguments it is refused): with a function body that does not compile in a target, a build without it leaves the copy of the module that importers read as it was and compiles no importing target, while with it that copy is written anew, holds a function added in the same edit, and the importers are compiled against it. An error in a declaration leaves the last good module either way. A failing build then also compiles what depends on the broken module (1.5 s against 1.0 s on a five-target project), never more than the same edit costs when it compiles. Two second tries are the coordinator's own; the command its owner hands over stays the one for testing, so a second try is no change of command and brings no build of its own. A scheme `xcodebuild` refuses for testing before anything is compiled is built by the same command with `build`, and keeps `build` while the window is open once that has compiled something or succeeded. The refusal is exit 70 with one of two lines: `xcodebuild: error: Failed to build project … with scheme …` for a scheme that names something to run but is not set up for testing (an app scheme whose entry is not built for testing and that has no tests, refused in a second; one whose tests need a configuration of their own, in 4 to 21 s), and `xcodebuild: error: Unable to find a destination matching the provided destination specifier` for a scheme that holds nothing at all for the action (a framework's scheme of that kind, in a second). Where `build` is refused as well, nothing is remembered. A simulator that is no longer there reads otherwise, `Unable to find a device matching …`, after a minute and for either action: that is no refusal, and nothing more is run. A build that ends with exit 74 before compiling, its packages unresolved, runs once more with `-skipPackageUpdates`, which takes them from the cache (with the network gone: 1 s to fail, 11 s from the cache). No editor build moved a project's pins (`Package.resolved`), into the same folder or a fresh one; where the project has none yet the first build writes them into the project's bundle, as any build of Xcode's does, and `-disableAutomaticPackageResolution` fails there (exit 74), so it is not used. What counts as built is a *stamp*: a file beside the build folder (`<index folder>/Built/<scheme>.<products folder>`, `editorBuildStampPath`) that a build leaves for its scheme and kind of destination once it has compiled something or succeeded. A build that ended without compiling anything leaves none (a destination that is not there, packages unresolved after the second try, a scheme refused for both actions), and neither does a stopped one. Being a file it holds for the next window, so a reopened folder answers at once. It is kept per scheme and kind of destination, not per Xcode: a window opened under another Xcode answers at once from modules another compiler wrote, until its owed build has ended. Files in a products folder do not count: the Mac's folder also receives what an iOS build makes for the host, and a stopped build leaves files too. The output is *current* while no change was counted since the last completed build started (a failed build completes, a stopped one doesn't). A change is a file created, changed or deleted under the workspace folder outside `.git`, `xcuserdata` and `.DS_Store`, a refresh whose translation differed (what VSXcode computes from the project file; a model that differs only through the arguments a build recorded is that build's own doing), or a command that differs from the last refresh's (another selection). A request is answered at once while the output is current, when there is no command, and while Xcode's first launch is pending. With a stamp it is answered at once too, and one *owed* build brings the output up to date beside the editor. Without a stamp it waits for a build that runs to its end, also across a build of the user's that comes in between, and is answered when that build has ended, whatever its outcome: SourceKit-LSP holds a file's diagnostics until its prepare request is answered and reports "Preparing current file" meanwhile, and an answer at once would have it index every file against modules that aren't there, with nothing to index them again until they change. A build that ended without a stamp is not started again for the next request while nothing has changed since it began. After a change it is tried again, but no request waits for it a second time in a window: the request is answered at once and the build runs beside the reply, since no file changes what a build that compiled nothing comes to, and waiting again would hold the editor after every edit, for xcodebuild's minute where a simulator is gone. A request waits again only for another selection, and in a later window. A build under way for another selection is stopped, not waited for. Nothing of the editor's is built while a build or a test run of the user's is under way: `utils/userActivity.ts` counts every build task's process and each test run as a whole (between its build and its test run no process of its own is alive). A build of the user's first stops a running editor build and starts once its process is gone (9 to 70 ms measured, `SIGKILL` after 0.5 s), which is why `TaskTerminal.open` waits for the bracket's `ready` in this mode and spawns in the same step otherwise; a process a script phase started can outlive the stop, as it can outlive a cancelled task, and a file it was writing can be left half written, which the user's build, running the script again, writes anew. Yielding is the cheaper order: with nothing built and Build pressed at once on that app, each build took 41 to 49 s alone and 65 to 66 s beside the other, and one after the other the editor's was done after 82 s, so waiting cost the editor 17 s and saved the user's build 25 s. The user's builds go into their own folder (`~/Library/Developer/VSCode/DerivedData/<scheme>`), so they make the editor's output neither older nor newer, what they print is not read, and a debug session or a running app holds nothing back: lldb reads the user's build folder, which no editor build touches. When a build or test run of the user's ends and nothing else of theirs is under way, an owed build follows if the output isn't current. In the usual round of edit and Cmd+R that build therefore runs beside the install, the launch and the app's first seconds, and during a debug session every save is built as it comes: on a 16-core Mac the install (0.22 s), the launch (0.13 s) and the app's first view (0.48 s after the launch began) took the same time beside an editor build of that app as alone, also in the middle of a 21 s rebuild. A Mac with few cores will feel it, by an amount that is not measured, and the debugger's attach was not measured either. The price of the separate folder is that the user's Build shares nothing with the editor's: the first Build in a folder compiles the whole project for itself (41 to 49 s on that app, where a Build after the editor's took 4.6 s while the two shared a folder), and every edit is compiled twice, once for the editor and once by the user's next Build (4.4 to 20.8 s each there). That is what 3.13.0 does too, where the user's Build gets nothing from SwiftPM's preparation; it buys builds that are alike for every destination, need no signing, and stay out of the user's build folder and debug session. Making open files look again after a build no request waited for takes two messages: a change notice with unchanged answers (`BuildServer.changed()`) marks every target's preparation out of date in SourceKit-LSP but reopens no document, and naming the active document again (`window/didChangeActiveDocument`) makes it prepare that document's target, after which it reopens the open files of that target; files of other targets follow at their next diagnostics request. The two messages travel on different connections, so the name is sent again 250 ms and 1 s later unless a prepare request has come (a name that arrives before its notice prepares nothing). A changed model needs none of that: SourceKit-LSP then asks to prepare by itself. A build follows a build only through such a request, and for a project whose own build changes the workspace there is a bound: file changes that arrive while a build runs get one more build, and when that one also sees file changes only while it runs they are taken for its own doing until something changes while no build runs. A file change reported within a second after a build's end counts as made while it ran: VS Code's watcher reports a write about 150 ms late (91 to 154 ms measured, alone, in a burst and under load), so a short build can end first. A changed translation or selection is never taken for a build's doing. Every Mac build registers its app with the system as its last step (`RegisterWithLaunchServices`, for any application target and with no setting to prevent it), after which the system may open the copy registered last; under `~/Library/Developer` it does take note of built apps. So after an editor build for the Mac, ended or stopped, VSXcode takes each app the build registered out of the registry again (`lsregister -u <app>`, 5 ms; `unregisterApps`), reading the paths from the build's own record, `Build/Intermediates.noindex/XCBuildData/registered-launchservices.txt`, one path a line. It does so twice, at the build's end and 3 s later (at the latest when the language support stops), because the system can finish registering after the build has exited, and what was taken out before that is named again: the first look alone did not hold in three of nine runs, where the system named the app again within a second, while a look 2 s or more after the exit held in every run. A later build of the same folder does not register the app again, with nothing changed or after a change of code; simulator and device builds register nothing, nor does a build of frameworks alone, and an app extension is registered by no build. A stop of the language support stops a running build first and resolves once its process is gone, so Clean DerivedData never deletes under one and a closing window leaves none; the activity listener stays until then, so a build of the user's that starts meanwhile still waits for that process. Clean DerivedData removes only what its pick names: a scheme's pick, or all schemes', takes the user's build folders and leaves the editor's tree, so cleaning one's own build costs the editor nothing, as `.build` stayed in 3.13.0. The editor's tree (build folder, stamps, index) is a pick of its own, offered in both modes whenever the workspace has one (a window in package mode can find a tree an earlier one left), second in the list and first where the selected scheme has no build folder of the user's, and removed between a stop and a new start; taken along with every scheme's pick, as the index was while the two shared a folder, it would cost the editor a full build (22 to 52 s on three projects) each time one's own build is cleaned. Every pick still wipes the Core Data codegen tree, which is regenerated at once, and only a pick that removes something the editor reads stops and starts the language support. Known limits: the user's Build shares nothing with the editor's (above), and the editor's folder holds a second set of build products (1.9 GB for that app); the build covers what the selected scheme builds for testing, so a target the scheme leaves out is served with the translated arguments, and its imports resolve only where the scheme's build happens to deliver the module; a module a failed build did not deliver (an error in a declaration, a target that cannot be built) stays the last good one or is missing, and a project `xcodebuild` cannot build for the destination at all gives answers within each target only; a project's script phases run in the editor's builds too, unless they look at `VSXCODE_EDITOR_BUILD`; for a simulator that is no longer there a request without a stamp waits `xcodebuild`'s minute, once per window; the first-launch check asks about the Xcode that is selected, so after `xcode-select -s` in an open window it can answer for another Xcode than the one the window builds with (not measured); a Mac app whose registration lands later than the second look stays registered until the next editor build for the Mac has ended, which takes it out again; the stamp lies beside the build folder, so a build folder deleted by hand with the stamp left gets requests answered at once with nothing built until the owed build has ended (Clean DerivedData's pick removes both); after a change in what a widely used module offers, its importers see it once the real build has delivered it (47 s in a window on that app, where the build after the edit took 44 s beside the language server's own work and 20.8 s alone); a file changed while the second of two builds in a row runs, or within a second after it, is built with the next change; a build that adds a new source path to a synchronized folder every time it runs changes the build graph every time, which is never taken for the build's own doing, so each such build is followed by another; a window that dies leaves its build running to its end; a change in a file of no target (a local package's sources before a build has compiled the package) marks nothing out of date in SourceKit-LSP; a path VS Code's watcher leaves out isn't counted. Measured with Xcode 27.2 (Swift 6.4) and VS Code 1.145. Pinned by `npm run test:prepare`, `npm run test:language-support` and `npm run test:editor`
- **Xcode's own arguments (in-memory mode)**: the build graph translates the project file; what only Xcode knows (header maps, `.xcconfig` values, a package macro's plugin) and the targets of Swift packages, which the project file doesn't describe, reach the editor from the builds themselves. Every build of the editor's prints, for each target it compiles, a block of three lines: `SwiftDriver <name> normal <arch> com.apple.xcode.tools.swift.compiler (in target '<target>' from project '<project>')`, a `cd` line and `builtin-SwiftDriver -- <swiftc> …`. `buildServer/xcodeArguments.ts` reads those blocks out of the output as it arrives (bytes cut anywhere; the `SwiftDriver\ Compilation…` headers are other tasks'), splits the command line at unescaped spaces (xcodebuild escapes spaces, quotes and glob characters with backslashes and uses no quotes) and keeps the *lean* arguments: everything but the compiler's path, the `@….SwiftFileList` (its files, one escaped path per line, are kept beside the arguments), what names or asks for build outputs, Xcode's index store, and the explicit-module build with its caches. An argument VSXcode doesn't know stays, which is the point. `runBackgroundBuild` hands a build's output to the coordinator, which asks its owner for a reader per build; what the user's own builds print is not read, since their folder is another and their arguments name it. A reader that fails never reaches the build. The lines are kept in the editor's build folder, in `<the editor's build folder>/VSXcode/arguments-<workspace key>.json` (the key the index folder is named by), per products folder (`Debug-iphonesimulator`, `Debug-iphoneos`, `Debug`), project, target and architecture: the lean arguments, the file list's files and, for a target of the workspace's project, a fingerprint, the hash of what VSXcode translated for the target (without its sources) when the build began. A line belongs to the build folder its `-I …/Build/Products/<folder>` names, compared by real path, and one that names another folder than the editor's is ignored. A build's lines are filed when it has ended, stopped or not, and the file is written (under another name, then renamed) only when an entry changed. When the model is computed, a target of the graph is looked up under the products folder and architecture of its own translation, so a target built for its own platform is found in its own folder; an entry whose fingerprint is that of the translation as it is now gives the target Xcode's arguments, then `-module-cache-path` with the workspace's own cache, then its current sources from the graph. Every other target keeps the translation: a project-file change that alters what VSXcode translates for a target puts the translation back until a build has compiled the target again. A recorded target of another project becomes a target of the model named `<project>/<target>`, once: from the destination's products folder, else from the Mac's (`Debug`, where Xcode builds what runs on the host: a macro's target and swift-syntax, the latter for both architectures, of which the Mac's own is taken), with those of its recorded files that exist. Their paths are respelled as the editor names them: xcodebuild prints `/var/…` for `/private/var/…`, and SourceKit-LSP matches a document to its target by path alone (with the printed spelling it served every file without arguments). One whose files lie outside the workspace folder carries the tag `dependency`, which keeps it out of SourceKit-LSP's test discovery and file lists, not out of its index; every graph target that names a package product depends on every package target, so a changed package file marks it out of date. A changed record brings one refresh (`[xcode-arguments]`) and with it a notice; the refresh's log line says how many targets have Xcode's arguments. That refresh is no change for the editor's builds, which hear of one only when the translation or the command differs: otherwise every build that compiled something would be followed by one with nothing to do. The client also serves Swift files under `<the editor's build folder>/SourcePackages/checkouts/`, where a remote package's sources lie. A stop of the language support stops the record first: nothing is filed or written from then on and a write under way is waited for, so Clean DerivedData, which deletes after the stop, takes the file along and it can't come back naming header maps that are gone. A build of the editor's that fails says why in VSXcode's log, with the first lines of its output that hold `error:` (three at most); one that is stopped says how many driver lines it had printed. Known limits: xcodebuild prints no other task's lines while a script build phase runs, so a build stopped during one (an editor's build stopped for a build of the user's) has not printed the blocks of the targets it compiled meanwhile, the next build finds them compiled and prints nothing, and they keep the translation until a build compiles them again; the arguments are as old as the last build that compiled the target, so a setting only Xcode knows reaches the editor with the next build; only the editor's own builds are read, not the user's, Xcode's or a terminal's, and a record an earlier version kept in a scheme's own build folder is no longer read and goes with Clean DerivedData; a package target's files are those of its last build, and a package removed from the project stays a target while its files exist (Clean DerivedData drops it); package targets recorded for a simulator are not served for a device; a target with one file that gains a second gets the translation back until the next build, since `-parse-as-library` follows the number of sources; on an Intel Mac nothing is used for a simulator, whose translated triple names `arm64`; a project-file change that lands in the moment before a build starts is fingerprinted as the old translation, so that build's lines go unused until the target is compiled again; a package named like the project is taken for the project and gets no targets; Objective-C command lines are not read; SourceKit-LSP indexes every package target's sources once; Measured with Xcode 27.2 (Swift 6.4). Pinned by `npm run test:xcode-arguments`, `npm run test:prepare`, `npm run test:language-support` and `npm run test:editor`
- **swift-format**: Auto-detects binary, discovers workspace/project config files, format-on-save via DocumentFormattingEditProvider, webview UI for rule configuration in sidebar
- **XCTest integration**: Discovers test targets from the project file, runs via xcodebuild, parses results (xcresulttool), xccov code coverage
- **Diff view**: Shows current vs generated Package.swift before overwriting
- **Agent guide link**: the Xcode Build view's **Copy Prompt for AI Agent** title button (✨) copies a one-line prompt any AI agent can act on. It links `docs/AGENT_README.md` as raw GitHub content at the tag `v<version>` of the installed extension, with the version and repository read from `context.extension.packageJSON` when clicked. It also names the selected project and scheme, which live in workspace state where an agent can't see them. It writes nothing to the workspace. The link works only for versions published with `npm run release`, which creates the tag
- **Activation**: `workspaceContains:**/*.pbxproj`, `workspaceContains:**/project.xcproj` and `onDebug`
- **Sidebar data**: `refresh()` drops the data and the tree's next `getChildren` loads it again, so a refresh during a
  load runs two loads at once. Every refresh, every load and every written setting bumps a generation, and a load
  publishes only while it is still the latest: one that read the project file before the last change, finishing last,
  would otherwise paint the older values over the newer ones. The tree and every command that acts on the data (the
  setting commands, Change Project, Target and Scheme, Select Device, Build and Build & Run) get it through
  `ensureProjectData`, which waits for the newest load (or starts one) instead of starting another or finding nothing,
  so a click during a reload, or with the view hidden, waits for it rather than doing nothing or acting on missing data
  (no My Mac, a test target built as an app). Every row shows a new value as soon as VSXcode knows it. Selections kept
  in workspace state (target, scheme, device, Dev Bundle ID) redraw at once from it (`updateConfig` →
  `notifyConfigChanged`); the data covers every target, so only a change of project drops it, and a target or device
  change reloads it in place for the leftover-install warning, which reads both; the leftover-app uninstall, which acts
  on that list, waits for the newest running reload, also one that overtakes the awaited one, and reads the selection
  again before acting (`settledProjectData`). A setting command that wrote the file shows the value at once
  (`applyWrittenSetting`, about 20 ms from the pick); the reload the file change starts then confirms it. One that wrote
  nothing (the file already holds the value) reloads the data itself, since no watcher event will, in place, so the
  current values stay until the new ones arrive. A load costs about 0.7 s, nearly all xcodebuild: `-list`, and
  `-showBuildSettings` alongside it when a bundle id is a formula; one first-launch check serves the whole load. Pinned
  by `npm run test:sidebar`

### Package.swift Features

Swift settings (.define, .unsafeFlags, .swiftLanguageMode), linked frameworks (.linkedFramework), resources (.process/.copy), header search paths (.headerSearchPath), target dependencies (.target(name:)), excluded files, Swift package dependencies (remote + local), deployment targets, default localization, multi-configuration support (Debug/Release).

### Build & Debug Features

Custom `xcode-build` task type with build/build-install/run-and-debug/test subtasks, lldb-dap debug attachment, simulator boot + app install via xcrun simctl with the simulator revealed in Device Hub (Xcode 27+) or Simulator.app (earlier), physical device support via devicectl, DerivedData isolation per scheme, Cmd+R and Cmd+Shift+B keybindings, sidebar UI for configuration management, XCTest controller with code coverage.
