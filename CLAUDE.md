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
  in-memory mode wrote: the `swift.excludePathsFromActivation` entries VSXcode remembers to have written go after the
  destination's arguments, beside an entry of the user's own, which stays, and the pass restarts the Swift
  extension's server because the arguments changed; entries VSXcode did not write are left, and the pass is as
  before; an entry the user set to false is left and forgotten; a removal VS Code refuses keeps the memory; over a
  `Package.swift` of the user's own, where no settings pass runs, the entries go at activation. The in-memory
  dialog for a SwiftPM-generated project lists the settings file too, the Swift extension being there. And a manifest VSXcode did not write, in package mode: on the
  ordinary project with a `Package.swift` of the user's own (given the Mac as a second platform, so that My Mac can
  be picked) and a block of VSXcode's already in the settings, the opening, a project-file change, a model-contents
  change, a simulator pick, a pick of My Mac and the wizard leave the manifest byte for byte, write no setting and
  restart nothing; the log says so once per window and a notice once per workspace, whose button runs the Generate
  command; declined at the difference that command writes nothing; accepted, it writes the block once, after the
  question and while the root's manifest is not yet VSXcode's, after which the same events regenerate, write the
  block and, for the Mac, remove it; the Swift extension appearing writes nothing there; and a SwiftPM-generated
  project used fully is not kept (the harness records with each setting whether the root's manifest carried
  VSXcode's marker). And the manifest's settings: for the ordinary project with a definition that has a value,
  references among its conditions and flags, and header search paths in quotes under `$(SRCROOT)`, under the SDK and
  under a setting defined nowhere, the generated manifest holds the definition among C settings written before the
  Swift ones, the evaluated conditions and flag, the path relative to the target's folder and no `$(`, the log names
  the two paths left out and the entry a nested reference left, and `swift package dump-package` accepts it. And local
  packages: for the ordinary project with folder references to packages (one a target links, one nothing links, two
  that offer the same product) and a product no folder offers, the manifest declares the linked folder and the first
  of the two by their paths, ties each product to its folder's name, leaves the unoffered product out with a log line,
  and `swift package describe` accepts it; a package both referenced and listed is declared once and named by its
  folder, not by the reference's path; and a product named like a declared package keeps its entry. And the mode
  itself (`src/utils/languageMode.ts`): the rule
  for every combination of manifest (none, the user's own, VSXcode's, by its marker line) and toolchain; a project
  with no `Package.swift` gets none, no settings and VSXcode's own language support; with VSXcode's manifest in the
  folder everything is as before and the client library is never asked; a manifest of the user's own stays byte for
  byte, also when the start fails, which brings one warning with **Try Again** and **Generate Package.swift** and
  generates nothing, after which a project-file change, a device pick and the wizard start nothing and the restart
  command starts; with nothing selected (a target that builds for no listed destination) nothing starts or warns,
  and the selection the wizard stores starts the support and with it the entries that keep the Swift extension off
  the workspace's packages, none of which was written before; a
  project-file change delivered at the moment auto-configure stores its pick is read by activation's own start, the
  only one; a Generate command in an in-memory window stops the support and writes the settings before the manifest
  (the harness records with each setting whether the root held a `Package.swift`), after which the window and the
  next one are in package mode, and declined at the diff prompt it changes nothing; a SwiftPM-generated project
  used fully from memory is asked with two files, backs up those, leaves `Package.swift` and the settings, and
  keeps the choice under a key of its own, so that a window in package mode asks again with the four files before
  it replaces the manifest; Generate there asks with the four files and ends the mode, with "fully" as with "keep",
  each taking out the entry the window wrote for a package folder;
  a workspace kept as a SwiftPM package, or dismissed, starts nothing, and kept it does not look `sourcekit-lsp` up
  (the shim writes the lookups down); and the restart command in each mode. And a stored simulator that is gone, in
  in-memory mode and in package mode: with the stored identifier replaced by one no simulator has, the next window
  stores an identifier `simctl` lists as available, of a simulator of the same name, keeps the project, target and
  scheme, writes no Swift setting and logs one line; a further window changes and logs nothing; with the name gone
  too an iPhone is stored; a stored My Mac and a stored physical device stay as they are. Requires a full Xcode,
  since activation runs `xcodebuild -list` and lists simulators (the last scenario needs one available iOS
  simulator), and Xcode 27.2 or later for the JSON cases. And each target's files in package mode
  (`src/generators/targetFiles.ts`): the keeper of a file several targets hold (the most files, then the project's
  order), the folder that holds a target's files, what SwiftPM takes from a folder (a bundle's Swift files included,
  a dot-folder's not), today's rule followed only where it gives exactly the target's files, a changed entry's sources
  (a synchronized folder it owns as a folder, not one inside it or one holding none of its files, its other files one
  by one) and exclusions (everything else, as high as it goes, inside the listed folder too), a hidden folder's file
  left out, the escaping; and on the build-graph fixture SwiftPM loads the generated package (`swift package
  describe`), every declared target holds exactly the build graph's files it keeps, less those in hidden folders, at
  a path that exists, and a Swift file created afterwards in a folder one target owns and another draws a file from is
  the owner's alone, the package still loading. And an existing workspace in package mode by VSXcode's manifest on a
  fit toolchain (`generatedPackageRemovalBlocked`, `src/utils/languageMode.ts`, with the harness's `notices`,
  `dirtyDocuments` and `userSettings`): the offer to remove the generated package; Remove and Reload deletes the
  manifest and VSXcode's settings block (an emptied settings file too) and reloads, the next window removes `.build`
  and `Package.resolved` at its start and is served from memory; Keep is remembered and the command still removes; a
  dismissed offer comes again; with two files unsaved nothing changes and one warning says so; the user-level arguments
  VSXcode carried into the workspace and a pre-3.12.1 block in `swift.sourcekit-lsp.serverArguments` go with the block;
  the command run while a project-file change's generation is under way leaves nothing written after the removal; on
  an unfit toolchain no offer comes and the command says why and removes nothing; after a Generate command the offer
  does not come; in a window served from memory the command removes a leftover block alone and reloads nothing; a
  SwiftPM-generated project managed fully gets no offer and the command removes nothing; and the rule itself for every
  manifest and choice.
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
  And, with no Xcode involved, which simulator takes the place of a stored one that the list of available
  simulators does not hold (`replacementSimulator`): none for an empty list or while the stored identifier is
  listed; else the first of the same name, else the first whose name begins with "iPhone", else the first; a
  selection stored with a name and no identifier gets the first simulator of its name.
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
  of the fixture to a pbxproj must give the same graph; a target's dependencies must hold the targets whose product
  it uses without naming them: on the converted fixture with no target naming three of its frameworks, built twice
  from nothing, Xcode must build all three before their users where the app links two of them and one of those
  copies the third, and the graph must give those edges after the named ones, while without the uses Xcode must
  fail to resolve the app's import and the graph give none; and without a build, a product linked and copied is
  one dependency, a target's own product and a reference no target makes give none, a target named and used is
  given once, a use that would close a circle is left out and logged (the first target by name keeps its edge), and
  a product's membership of a Frameworks phase in the JSON format gives the same edge; the module's list of
  folders that are one item to Xcode
  must be the folder-like types of the selected Xcode's file-type specs plus three measured ones, and with a probe
  folder of every type `xcodebuild -dumpPIF` must give the app target the graph's sources; Xcode's
  `c99extidentifier`, asked through `-showBuildSettings` for a list of product names and for the edges of every
  range of the character table (`src/utils/c99Identifier.ts`), must equal the module's; and
  `generateTargetSettings`' Swift and C entries and log lines for every fixture target, for Debug and Release at
  three tools versions, with a fixed project, target and SDK folder, must equal
  `scripts/fixtures/build-graph/swift-settings.json`; so must those of a derived project, the SwiftUI fixture's with
  definitions that have values (plain, with an equals sign, with a quote, with a backslash, with a nested reference),
  which no fixture holds. `npm run test:build-graph -- --update`
  rewrites that file and stops — review that diff. Setting `VSXCODE_BUILD_GRAPH_CORPUS=<file>`, whose lines each name
  a project bundle's absolute path, a tab and a scheme, also compares the graph with Xcode on those local projects:
  each is copied without `.git` into the temp folder and built there for testing (with `build` where xcodebuild
  refuses the scheme for testing), every project target Xcode compiled must be the graph's on module name, sources,
  semantic flags, SDK, triple and main file, and SwiftPM must load the package package mode generates for the copy;
  only counts and line numbers are printed, since such projects are private. Requires a full Xcode 27.2 or later and
  a simulator on iOS 27 or later; **re-run after every Xcode upgrade**. The checks share `scripts/lib/xcodebuild.js`: how a Swift driver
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
  device model bringing a refresh, then the device branch's error; a file outside the workspace that the target's
  sources and arguments name, as a source Xcode generates is, compiled with the target (the probe document, changed
  in the editor only, uses what it declares) and, replaced by another file under its name, read anew at the next
  diagnostics request with nothing sent and nothing asked; the index written where the server said
  and the workspace folder unchanged; a clean shutdown; socket and folder gone after dispose. The server's
  folder must carry its process id, and a start must remove a folder left by a process that is gone while leaving
  those of live processes (the check's own, another's) and one whose name carries no id. And a file two targets
  hold (the fixture's target served twice under two names, each with a condition of its own, the probe file warning
  by the condition it sees): while both list it among their sources SourceKit-LSP takes the target whose name sorts
  first, and passed through VSXcode's rule (`src/buildServer/sharedSources.ts`) it is taken as the one target that
  still lists it, the selected one or the one a build has compiled. And the manifests of a workspace's packages
  (`src/buildServer/packageManifests.ts`): the tools-version line read as SwiftPM reads it (ten forms it accepts and
  four it refuses, measured with `swift package tools-version`), the language mode by tools version, PackageDescription's
  minimum macOS version read from its interface as `vtool -show-build` gives the library's, 10.15 where the interface
  is missing, the package folders (relative, sorted, the root's left out) and the events that may change them, the
  arguments (SwiftPM's, then the module cache, then the manifest) and the target (not buildable); then manifests at
  tools 5.7, 6.0 and 6.2, a macro package's and one with an error, served to the real SourceKit-LSP: none is prepared or
  indexed before a file is opened, each then has a hover result on `Package(` and no diagnostics but the error,
  `swiftc -typecheck` agrees, and nothing comes into the package folders. Requires a full Xcode with Swift 6.4 or
  later; **re-run after every Xcode upgrade**.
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
  stopped, not waited for; no build starts before the owner's word that the stored selection has been checked,
  with and without a stamp, or before a limit the check sets short for a word that never comes (a word that fails
  or cannot be asked for counts as given, it is asked for once, and a request that waits for it is answered when
  the coordinator is disposed); a request, or an owed build, whose check
  before the build ends to find the selection changed goes on for the selection as it then is, with no build for
  the one before; the output is current for the command it was built by (another command makes it not current
  with no change counted, the first again finds it current, a build for the other that still runs when the
  selection comes back is stopped and leaves the output current for neither, and a build by another command is no
  follow-up of the last one's); a scheme xcodebuild refuses for testing before anything is compiled (exit 70 with its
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
  Then the runner (a stopped build is gone when it resolves, also one that ignores SIGTERM; a stop sends SIGTERM
  unless its caller names another signal; it runs the build in the environment it is given), the object that counts what the user has under way (`src/utils/userActivity.ts`),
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
  ending. And the modules VSXcode makes where Xcode's build delivered none: the coordinator tells a build's reader
  how the build ended (stopped, the exit code, whether a compiler ran) and says that the output is current with no
  build running only then; and `src/buildServer/standInModules.ts`, with an emit the check stands in for and
  folders in a temp folder: after a build that tried targets and left them without a module, a look makes the
  modules of the asked targets' dependencies, a dependency's dependency first and each once where two depend on
  each other, through a response file in a staging folder named with the process, which ends with the flag for one
  job over the whole module, and only the module's own files leave that folder; none for a target the products
  folder holds a module of (plain, in a framework named otherwise, behind the Mac's link), for one the build did
  not try, one without Swift sources, one whose arguments import its own Objective-C module, or the asked target
  itself; a module is made again after a saved source, also one saved while the module was being made, when it
  does not say what it was made from, when its arguments differ, when a dependency's module was made again or holds
  other bytes, and not when that module was only written anew; one a look finds beside a module Xcode has delivered
  since is removed, and what was made against it made again; an emit that gives none, or runs
  into its limit, is not run again while nothing changed; a later build removes the module of a target it
  delivered or did not try and keeps a still missing one's; after a build that failed before any compiler ran a
  target without a module gets one untried, and the first build that compiles, or that ends well with nothing to
  compile, removes it; after a build that left nothing missing, also one with nothing to compile, a look waits
  for nothing, although an earlier destination's build left a target missing in a folder of its own; with
  something missing it waits for the build's lines to be served; where nothing may
  be made it makes nothing and says so, a yield stops the emit under way without its module being put in place,
  and the next look makes it; one emit at a time; a stop ends it for good; at the start what an earlier window
  left for a delivered or unknown target goes, as do staging folders of processes that are gone. And a package's
  targets: one a failed build tried and left without a module is made before the project target whose sources
  import it; of two the one the other imports first, for fourteen forms of the import line and whichever way the
  names sort, while a line commented out names none; a request for a package target makes what it imports and not
  the target; a module made again makes its importers' be made again; a file's imports are read again once it is
  saved, and never behind a module Xcode delivered; a target a failed build was the first to compile, given as its
  block names it, is missing, and made once the targets hold it; a build that ended well leaves nothing missing
  whatever it tried; an import is followed only to a package target built to the importer's own folder; of a
  model's targets, modules are made for the project's and for the package targets taken from the destination's
  folder, which alone get the folder first in their arguments; and a build's end takes a block's module name and
  folder only for a target that is not held and is built to the destination's folder. And two commands, the
  selected scheme's and one for the file in front: each keeps how new its output is, so going from one to the other
  and back with nothing changed builds nothing and a change makes each be built when it is the command; a build that
  completes after the command changed is followed by the new command's owed build and a stopped one owes nothing; a
  change reported just after a follow-up moves that command's count alone; the coordinator says whether a build
  runs. The editor's command with coverage and the three sanitizers off (coverage for testing alone) and
  `-skipPackageUpdates` still the word before the action, and the listing's command line. The decision
  (`src/buildServer/frontScheme.ts`, with a listing the check stands in for): the selected scheme's targets and what
  they depend on; a target outside gets the scheme of its name, then those whose file names it in the order of
  their names, each only where its listing lists it or a target depending on it; a scheme that lists nothing for
  testing is asked for the Build action; a candidate that lists nothing is passed by, one whose build left no lines
  for the target is dropped; a target no scheme builds is named once per window; while a candidate's answer is to
  come the decision is pending; failures (exit 74, no exit code, an output that is no list) are asked once more and
  then passed by until a build ends well; the selected scheme's answer that lists nothing counts as not known;
  after a change everything is asked anew with the old answers deciding meanwhile, another selected scheme forgets
  them, and an answer from before either is not taken; no listing where none may start, one at a time, a yield and
  a stop that end one under way. The scheme files and test plans (`src/parsers/schemes.ts`), xcodebuild's listing
  read, the paths that make the schemes be asked anew, and the dwell. And the modules per scheme: one scheme's good
  build leaves what another's failed build left missing, and "builds compile nothing" holds while any scheme's last
  build ended so, which the modules' maker says once when it comes and once when it ends. And a local package's own
  schemes (`src/buildServer/packageSchemes.ts`): a package's scheme files (shared and the user's own, one of each
  name, the package's own targets, a test plan relative to the package's folder), the package a file lies in (the
  nearest; not its manifest, its `.build` or `.swiftpm`; not a sibling folder whose name begins alike; none outside
  the workspace folder), the candidates' order, what a build said (built; refused by each of three lines; failed for
  a compile error, at planning, for packages, for a signal), drops per file, the lines said once, forgetting; and the
  coordinator's `currentFor` (current for a command that need not be the one a build would run now). Needs no Xcode.
- `npm run test:xcode-arguments` — Check that VSXcode reads the Swift driver's command lines out of a build's
  output, keeps them, and serves them in place of the arguments it translates (`src/buildServer/xcodeArguments.ts`).
  Without Xcode, over two excerpts recorded from real builds (`scripts/fixtures/xcode-arguments/`, the recording's
  temp folder replaced by a placeholder): the reader gives each block whole, cut in two at every position and
  between the bytes of a character, passes by the other tasks' headers and yields nothing for a block cut off; a
  block gives its target's name as the model names it, its module name and its products folder, for a package's
  target and the project's own, which is what a build's end knows of a target before its lines are filed; a
  command line and a file list are read as Xcode wrote a path with spaces, quotes and glob characters; the lean
  form drops each flag about the build's outputs and caches with its value and keeps what VSXcode doesn't know, a
  macro's plugin among them; the record is written and read back, a file of another version reads as empty, and
  lines that say what is kept are not written again; a target gets Xcode's arguments only under its own products
  folder and architecture and only while its fingerprint is that of the translation, and the lines of a build for a
  device are filed under the device's products folder and serve a target translated for it; a package target appears
  once, from the destination's folder or else the Mac's, and says which of the two, for the Mac's own architecture
  of two, with its existing files spelled as the editor spells them, tagged when they lie outside the workspace
  and dropped when none exists; a target with Xcode's arguments also gets, after its own sources, the recorded files that exist in the
  intermediates of its build folder (the sources Xcode generates), by their real path though the list spells them
  as xcodebuild does, but no Core Data class, no file that is gone, none of another build folder's intermediates
  and none it holds already, and a target whose translation changed gets none; lines for a DerivedData that isn't
  VSXcode's are ignored and those of two are filed apart; a store
  stopped before its write began writes nothing, one stopped during the write resolves once the file is whole, and
  nothing is filed afterwards; a target the record holds lines for counts as compiled also where they no longer fit
  its translation, and not one translated for another products folder or one the record holds none for; and the
  rule for a file several targets hold (`src/buildServer/sharedSources.ts`): a list without such a file comes back
  as it is, the file stays with a holder a build has compiled, among those with the selected target, else with the
  first by name (compared by code units), with three holders each file is decided by its own, a target left without
  sources stays in the list, and nothing is changed in place; a holder the selected scheme builds keeps the file
  before every other where those targets are known, and where the scheme builds no holder the rule is as before. With Xcode 27.2 or later and a simulator on iOS 27 or later (reported as skipped
  otherwise): the multi-target fixture is built for testing, its output read, the record applied to the build
  graph (computed as the language support computes it, with the Core Data classes of VSXcode's own momc run), and
  `swiftc -typecheck` must pass for every target, the package's included; the Core Data classes Xcode generated,
  which its file lists name in the intermediates, must not be served beside VSXcode's own; a second build with
  nothing changed prints no line. With `VSXCODE_MACRO_CHECK=1` (needs the network: the fixture's package depends on swift-syntax) a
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
  errors no scheme the check builds compiles (the workspace's shared settings turn xcodebuild's made-up schemes off,
  so that no scheme builds the probe target, and the first in-memory window requires VSXcode's log to say so once and
  every build of the editor's to be the selected scheme's). The second target's build waits in a script phase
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
  the extension host must have loaded none of the in-memory mode's modules but the build graph (`out/buildServer/buildGraph.js`,
  from which the generation reads each target's files), and a Build made to fail must leave the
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
  from the package's other file from VSXcode's own server, and its manifest one hover result on `Package(` from it;
  no `xcodebuild` left when the window closes while a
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
  front the Swift extension would take the package before that window's first step. In the windows beside the
  Swift extension the workspace's settings file holds the entry that keeps that extension off the local package
  (`swift.excludePathsFromActivation`, `**/VSXcodeCheckPackage/**`) and nothing else, written in the first window
  once VSXcode's client runs, as its log says. Two windows beside the Swift extension, with its subfolder search
  off and on (set in the check's profile), and that entry there from their start: each opens with no folder held by
  that extension and one hover result for a project file's own symbol; once a file of the local package is opened that extension takes no folder and fires no folder event,
  one language server runs, both files have one hover result, and no notice is shown. A window in package mode with the Swift extension, for which the check puts an outdated
  manifest of VSXcode's in the folder, the entry the windows before left in the settings (what says that VSXcode
  wrote it is in the profile): VSXcode removes it with no failed write or restart, the Swift extension's server
  runs with the workspace's `swift.buildArguments`, as they are then, on its command line, and the local package's
  file has a hover result from it. A window on the folder as 3.13.0 left it (VSXcode's outdated manifest, a
  `Package.resolved`, a `.build` and the settings block): VSXcode offers to remove the generated package, the helper
  presses Remove and Reload and answers before the reload VSXcode makes, and in the window that reload brings (the next
  order, another extension host) the four are gone, also after the window's builds, the probe file's error comes from
  VSXcode's server, and one editor build runs, none for what the removal took away nor for the Core Data classes the
  window generates anew. A window in which Generate Package.swift is run, on a folder with nothing
  generated in it: no server of VSXcode's runs after the command and no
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
  and one warning with **Try Again** and **Generate Package.swift** say why, and the entry that kept the Swift
  extension off a package of the workspace is taken out then and comes back with the restart command (what Try
  Again runs). Beside the Swift extension, the entries in the workspace's settings
  (`src/utils/swiftExtensionExclusions.ts`, with the harness keeping what is written to the workspace's settings for
  these cases): the entry's form, the folder that would match the workspace's own path and the glob character left
  out, the user's own entries and one set to false left and not remembered, VSXcode's own following them sorted
  (also one added beside entries written before), an entry no longer wanted removed; once
  VSXcode's client runs, one write of the entries, relative and sorted, for every package folder the walk finds and
  none under `.build` or `node_modules`, remembered in workspace state, nothing else in the workspace and nothing at
  user level but the terminal's skip list; a `Package.swift` that appears, a package folder renamed as a whole (one
  delete and one create of the folder) and one whose `Package.swift` goes, one write each; none without the Swift
  extension, and its appearing while the window is open brings them; a refused write logged and shown once with
  nothing remembered; a Generate command takes them out, and a walk that comes due after that writes none; a window
  in package mode takes out what an in-memory window wrote. The manifests of the workspace's packages: one target
  each in the model, tagged `not-buildable`, holding the manifest, with SwiftPM's language and package-description
  versions and the workspace's module cache, none under `.build` or `node_modules`, none for a first line SwiftPM
  refuses, which the log names once, and none for a manifest the app's synchronized folder gives the app's target, which
  keeps it and which the log names once; the log names the manifests served, and its count of the targets leaves them out
  as before; a `Package.swift` that appears brings its target with one notice, one that goes takes it out, a changed
  tools-version line changes its arguments, a save that keeps the line brings no refresh; with nothing built a request
  naming only a manifest is answered at once and starts no build. Nothing else is written in the workspace but the
  project file's own edits. One case in package mode, with VSXcode's manifest in the folder: the
  same model must reach `Package.swift` as before. And the editor's folders of workspaces no longer opened, under a temp home so that none of the user's is touched: of trees planted under `Index` and `DerivedSources`, those whose marker is 31 days old with no process recorded or one that has ended are removed and the log names them, while one whose writer still runs, one 29 days old, one without a marker, one whose marker does not parse, one named otherwise than its marker's workspace, a link and the window's own stay; a folder a pass left behind goes; a second start in the window makes no second pass; a window in package mode removes nothing; and a window writes its Core Data tree's marker anew when it starts although its classes still stand. The other cases run under the real home, where the same pass runs: the check says at its end how many folders it removed there. Clean DerivedData offers what is under the real `~/Library/Developer/VSCode/DerivedData`,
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
  function (`swiftc -typecheck`): that is what holds the switch that lets a build go on past errors; after it a
  `.vscode/settings.json` reported as created brings no build, and a request is answered at once. A second
  activation serves the kept arguments from its first answer and, with the stamp, answers at once; Clean DerivedData
  stops a build that has printed driver lines (its log line counts them) before it deletes the editor's folder, no
  `xcodebuild` for that folder is left when the command returns, and neither the folder, the kept arguments nor the
  stamp are there; the extension's `deactivate` stops such a build too, and nothing it printed is kept, nor a stamp.
  None of it goes into the user's own build folders. A variant of the fixture's scheme whose entry is not built for
  testing and that names no tests, which xcodebuild refuses for that action, is built by the same command with
  `build`: the log says so, the targets it compiled get Xcode's arguments, and it leaves the stamp. And the sources
  Xcode generates, on the same project with a color in the main target's asset catalog and a file that names it by
  its generated symbol (both added by the check): once a build has compiled the target, its sources and arguments
  end with the symbols file in the editor's build folder, and its files type-check with the arguments the build
  server answers; a color added to the catalog and reported by the watcher, with nothing saved and nothing asked,
  makes VSXcode ask SourceKit-LSP to prepare again, whose request brings one build, after which open files are
  asked to look again and the same arguments type-check a use of the new color. And a module Xcode's build did not
  deliver, on the same project: with nothing built and a declaration that does not compile in the second target,
  beside a function the main target uses, the modules of the second target and of the main target are made after
  the build has ended and its lines are served, with Xcode's arguments, and the main target's and the tests'
  arguments, which begin with the folder of VSXcode's modules, type-check; one more build leaves both in place and
  makes neither again; a function then added beside the error is known once the build after it has ended, the
  second target's module made again for its saved source and the main target's for the other module it reads; in
  a second window, with the error put right, the build that succeeds removes both; in a
  third, broken again, none is made, the products folder's module stays what is read, and a function added beside
  the error is not known; with the local package's manifest missing and nothing built, the build that compiles
  nothing (exit 74) is followed by the modules of the three targets others depend on, each once, from the
  translated arguments, after which the tests, the second target and the test support type-check and the main
  target fails on the package's import alone; and with a file in the second target whose module takes seconds, a
  build of the editor's that starts while it is being made stops the emit, no module is put in place, and the look
  after that build makes it, once; the stop ends the compiler itself, so no staging folder is there afterwards,
  which a compiler that ran on makes anew for its module; and with the local package given a second target that
  its first imports, which holds a declaration that does not compile, nothing built: the modules of that target,
  of the package's first and of the main target are made in that order from Xcode's arguments once the build's
  lines are served, the package targets' arguments begin with the folder of VSXcode's modules, the main target's
  type-check, and in a second window the build that succeeds removes the three. And on a temp
  copy of the Xcode 27 app fixture, its placeholder team in place: My Mac picked with nothing built starts the same
  build for the Mac, unsigned, which ends with exit 0 and answers the request then; the app lies unsigned in the
  workspace's own folder, the build's record names it, and once the window has stayed open for the second look the
  system does not name that copy for the app's bundle id (asked of `NSWorkspace` through `osascript`, for the
  fixture's bundle id only); a stored device selection gets the same build for any iOS device, with no phone named,
  into the same folder, and the target is served for the device's triple; nothing goes into the scheme's folder
  among the user's own build folders. And on another temp copy of that fixture, a stored simulator that is gone (the
  stored identifier replaced by one no simulator has, the stand-in asking to prepare at its start and at every
  notice): with nothing built the window selects an available simulator of the same name, its one build names that
  one and never the one that is gone, ends with exit 0, leaves its stamp and answers the request then; with that
  stamp the request is answered at once, one build follows for the simulator selected in its place, open files are
  asked to look again once, and the request that brings finds the output current, so no second build follows.
  And a file several targets hold, on the check's project with a second target, named to sort before the main one,
  that holds the main target's folder and a file of its own (the check stores the selection each window opens
  with): with nothing built the shared files are listed under the selected target, and the other lists its own file
  alone and keeps them among its arguments; the other target picked in that window takes them, with one notice and
  no build; after the editor's build, which compiles the main target alone of the two, they are under the main
  target, also with the other selected, and still when a project-file change puts the main target's translation
  back until the next build. And the scheme that builds the file in front, on another copy of the check's project
  with a framework (also holding the second target's folder), a framework only it uses, a test bundle for it and an
  app for the Mac alone, none named by a scheme file: after the selected scheme's build its targets are listed once;
  a file of the framework passed by (back within 2 s) asks and builds nothing; left in front, the scheme of its
  target's name is listed and built once by the editor's command, while that build runs a request for the main
  target is answered at once and one for the framework at the build's end, its file then type-checks with Xcode's
  arguments where before it failed on the framework only it uses, and open files look again once; back and forth
  with nothing changed builds nothing, and after a save each scheme is built once when its file is in front; the
  shared file stays with the second target in every model served, through a project-file change and the build it
  brings; the Mac app's file in front gets its scheme built for the Mac, whose app the system's registry no longer
  names. In a second window with xcodebuild's made-up schemes turned off: the framework's file is named once as
  built by no scheme; a scheme file of the user's own that names it, reported as the watcher does, is found and
  built; the test bundle's file is named once, also beside a scheme file whose test plan is not there yet, and once
  the plan is written that scheme is found through it and built; a project-file change that adds nothing asks the
  listings anew and builds nothing; at its end, with the Mac app's scheme the front and a file of no target in front,
  My Mac picked: the front is let go and the selected scheme is built for the Mac first. The editor-builds scenario
  also gets its two listings (once its stamp is there, again after its project-file change), with no build's process
  beside either. And a local package's tests, on another copy of the check's project with its package listed as a
  folder (Xcode's own JSON form), a test target at a path of its own and three scheme files in the package (one that
  builds the library for testing after a pre-action that waits while a marker exists, a user's own whose testable the
  package lacks, one that tests the test target), and two Swift files of the package no target holds: with nothing
  built and an error in the library, the test file in front from the start, the selected scheme is built first, then
  the first candidate, which fails, and nothing more while nothing changes; the error put right, the candidates are
  built in turn, the first dropped, the second refused and dropped, the third serves the file, whose arguments then
  type-check, with no line that a scheme's builds compile nothing; a save of the library with its file in front and a
  request about its target brings that scheme's build; a file no target holds passed by builds nothing, left in front
  brings the out-of-date candidates' builds, judges the current one at once and says once that no scheme of the
  package builds it, a second such file is judged with no build at all, and neither is said twice; after a change of
  the user's own scheme file, a save of the file while the first candidate's build waits in its pre-action brings
  that candidate once more after it. In a second window, with a new test file and a second test target whose scheme
  names its folder: the new file is served by the test scheme; My Mac picked lets the front go, the selected scheme is
  built for the Mac first and a request about its target waits for it, after which the test scheme is built for the
  Mac; the second test target's file takes its scheme first; the simulator picked again lets the front go and a save
  of the library is built by the selected scheme for the simulator; and the second test target's file, served from
  the Mac's build until then, gets its scheme built for the simulator and the simulator's arguments. Requires a full
  Xcode with Swift 6.4 or later.

No test framework or linter is configured; the checks are plain Node scripts.

**Version bumps**: When bumping the version number, update it in **all** locations: `package.json`, `README.md`, and any other files that reference the version. Search the repo to ensure nothing is missed. The README's **What's new in x.y.z** section describes only the current release: rewrite its heading and bullets for what changed since the last version, in user-facing terms, on every bump.

**Where VSXcode writes settings**: a setting that applies to VSXcode as a whole may be written at user level; anything specific to a project goes into the workspace's settings, relative and the same on every machine. The check harness holds it: a scenario fails when the extension writes a user-level setting not on its list of VSXcode-wide ones (`USER_LEVEL_SETTINGS` in `scripts/lib/extension-harness.js`, today the terminal's skip list).

**Releases**: Publish only with `npm run release`, never a bare `npx vsce publish`, so every published version is tagged `v<version>` on the commit it was built from.

**Important**: After every code change, always compile, package, and install the extension into VS Code:
```
find . -maxdepth 1 -name "*.vsix" -delete && npm run compile && npm run package && code --install-extension *.vsix --force
```

**Before committing**: Always launch an independent subagent to audit the staged diff before running `git commit`. The subagent should review the changes, read relevant surrounding files for full context, and check for bugs, logic gaps, unintended side effects, and issues beyond just the changed lines. The audit's final step is a PII sweep: this repository is public, so no real names, device names, other project names, private links, or email addresses may appear in code, comments, docs, examples, or commit messages — use generic placeholders (`MyApp`, `"My MacBook Pro"`). Only commit after the audit passes clean.

## Architecture

VS Code extension that parses Xcode `.xcodeproj` files and gives the editor Swift language support and build/debug task configurations for iOS simulator, device and Mac development. The language support comes in one of two modes per workspace (Language mode, below): from VSXcode's own SourceKit-LSP and build server, with nothing generated in the folder (beside the Swift extension, the workspace's settings get one entry per package folder that keeps that extension off it), or from a generated `Package.swift` manifest. Requires macOS with Xcode installed. Beyond the VS Code API and Node.js built-ins it has two runtime dependencies, `vscode-jsonrpc` and `vscode-languageclient`, pinned to exact versions and shipped in the package as the folders listed in `files` (`npm run test:package`). It requires one other extension, LLDB DAP; the Swift extension is optional (Swift extension optional, below).

**Data flow**: Read `project.pbxproj` (ASCII plist), or Xcode 27.2's JSON `project.xcproj` lowered to the same objects, → structured data through a `plutil`-backed object index (targets, target dependencies, build phases, groups, version groups, build settings, packages, frameworks, resources, folder exceptions and the project-level fields; nothing is read from the file's comments) → formatted Swift/JSON output → diff view → user confirmation → write file. Bidirectional: `.swift` file additions/removals are synced back into the project file by editing entries located by id, with or without comments and section markers.

### Entry Point

`src/extension.ts` — Orchestrator that registers all commands, providers, and watchers. Contains two main workflows:

1. **generatePackageSwift** — Parses the project file, builds Package.swift, configures SourceKit-LSP for the selected destination's SDK (package mode, and the Generate commands)
2. **configureBuildTasks** — Interactive setup of project/target/scheme/simulator, stores `BuildTaskConfig` to workspace state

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

- **Build settings inheritance**: Debug/Release configs merge with project-level defaults via `mergeWithInherited`, respecting `$(inherited)`. Settings are read from the project index, so a configuration's other keys (a `baseConfigurationReference` on an `.xcconfig`-backed one, say) don't matter, but the `.xcconfig` file's own contents are never read. `raw` holds plist lists as lists; the generator presents a list to a scalar row as `(a, b)`, which no row value matches
- **Resource classification**: Files classified as `.process` (compilable: xcassets, storyboard, xib, strings, xcdatamodeld) or `.copy` (everything else)
- **Filesystem scanning**: After project-file parsing, `scanForUnhandledFiles` walks target directories to auto-exclude Xcode-specific files (Info.plist, .entitlements, .pch) and auto-include bundle-like resource directories (.xcdatamodeld, .xcassets, .lproj, etc.) that SPM can't auto-categorize
- **Auto-sync (project file → Package.swift)**: FileSystemWatchers on `*.pbxproj` and `*.xcproj` trigger silent Package.swift regeneration in package mode (not over a kept manifest, below), and a refresh of the build graph in in-memory mode
- **Task chaining**: build-install completion triggers run-and-debug; debug session end kills debugserver
- **swift-format**: Auto-detects binary, discovers workspace/project config files, format-on-save via DocumentFormattingEditProvider, webview UI for rule configuration in sidebar
- **XCTest integration**: Discovers test targets from the project file, runs via xcodebuild, parses results (xcresulttool), xccov code coverage
- **Diff view**: Shows current vs generated Package.swift before overwriting
- **Agent guide link**: the Xcode Build view's **Copy Prompt for AI Agent** title button (✨) copies a one-line prompt any AI agent can act on. It links `docs/AGENT_README.md` as raw GitHub content at the tag `v<version>` of the installed extension, with the version and repository read from `context.extension.packageJSON` when clicked. It also names the selected project and scheme, which live in workspace state where an agent can't see them. It writes nothing to the workspace. The link works only for versions published with `npm run release`, which creates the tag

### Package.swift Features

Swift settings (.define, .unsafeFlags, .swiftLanguageMode), C settings (.define with a value, .headerSearchPath), linked frameworks (.linkedFramework), resources (.process/.copy), target dependencies (.target(name:)), excluded files, Swift package dependencies (remote, local, and local packages listed as folders), deployment targets, default localization, multi-configuration support (Debug/Release).

### Build & Debug Features

Custom `xcode-build` task type with build/build-install/run-and-debug/test subtasks, lldb-dap debug attachment, simulator boot + app install via xcrun simctl with the simulator revealed in Device Hub (Xcode 27+) or Simulator.app (earlier), physical device support via devicectl, DerivedData isolation per scheme, Cmd+R and Cmd+Shift+B keybindings, sidebar UI for configuration management, XCTest controller with code coverage.
