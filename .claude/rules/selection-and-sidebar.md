---
paths:
  - "src/providers/sidebarProvider.ts"
  - "src/utils/simulator.ts"
  - "scripts/sidebar-check.js"
---

- **Auto-configure**: On activation, auto-detects first project/target/simulator and stores `BuildTaskConfig` to workspace state. A stored selection is taken as it is, with three corrections when the workspace opens: the build configuration (one the project defines, Build configuration in `product-and-destination.md`), the product name (Product name, below) and the simulator. A stored simulator that the selected Xcode does not list as available is replaced (`reconcileDestination` in `extension.ts`, `replacementSimulator` in `utils/simulator.ts`): an Xcode upgrade takes old systems' simulators along, and a build that names one of them fails only after xcodebuild has looked for it for a minute (exit 70 after 61 s, the Build button's action and the editor's alike). It is replaced by the first available simulator of the same name (the list has the booted ones first, then the newest system first, so that is the same model on the new system), else by the first whose name begins with "iPhone", else by the first, which is the order a workspace without a selection gets its simulator by. The project, target and scheme stay, VSXcode's log says which simulator took whose place, and nobody is asked: the one that was chosen cannot be built for. Nothing is replaced while the list is empty (the simulators could not be listed, Xcode's first launch is pending, or there is none), and a stored My Mac or physical device is left alone. The check runs once per window, in both modes, where the window opens with a selection stored: it lists the simulators itself (0.1 to 0.3 s), reads the selection again before it stores, so that a device picked meanwhile stays, and stores through `updateConfig`, as a pick does. Nothing of the activation waits for it; in in-memory mode the editor's first build does (The editor's builds, below). "Not listed as available" is wider than "deleted": a simulator whose runtime is missing still exists, no build can use it, and it is replaced, and stays replaced if the runtime comes back, until the user picks again. Known limits: a simulator that goes while the window is open is replaced in the next window (the device picker lists what exists); the replacement, like auto-configure's own pick, does not look at the target's deployment version, and what xcodebuild does with a simulator on an older system than the target's minimum is not measured; whether an older Xcode lists the simulators of a newer one's runtimes is not measured (one Xcode was installed), and if it does not, a window opened under the older Xcode replaces a selection of such a simulator, by one of the same model where the older Xcode has one, which is then what a later window under the newer Xcode finds. Measured on Xcode 27.2. Pinned by `npm run test:toolchain`, `npm run test:swiftpm-project` and `npm run test:language-support`
- **Sidebar data**: `refresh()` drops the data and the tree's next `getChildren` loads it again, so a refresh during a
  load runs two loads at once. Every refresh, every load and every written setting bumps a generation, and a load
  publishes only while it is still the latest: one that read the project file before the last change, finishing last,
  would otherwise paint the older values over the newer ones. The tree and every command that acts on the data (the
  setting commands, Change Project, Target and Scheme, Select Device, Build and Build & Run) get it through
  `ensureProjectData`, which waits for the newest load (or starts one) instead of starting another or finding nothing,
  so a click during a reload, or with the view hidden, waits for it rather than doing nothing or acting on missing data
  (no My Mac, a test target built as an app). Every row shows a new value as soon as VSXcode knows it. Selections kept
  in workspace state (target, scheme, build configuration, device, Dev Bundle ID) redraw at once from it (`updateConfig`
  → `notifyConfigChanged`); the data covers every target, so only a change of project drops it, and a target, build
  configuration or device change reloads it in place for the leftover-install warning, which reads them, and the Bundle
  ID row, which shows the selected configuration's id; the leftover-app uninstall, which acts
  on that list, waits for the newest running reload, also one that overtakes the awaited one, and reads the selection
  again before acting (`settledProjectData`). A setting command that wrote the file shows the value at once
  (`applyWrittenSetting`, about 20 ms from the pick); the reload the file change starts then confirms it. One that wrote
  nothing (the file already holds the value) reloads the data itself, since no watcher event will, in place, so the
  current values stay until the new ones arrive. A load costs about 0.7 s, nearly all xcodebuild: `-list`, and
  `-showBuildSettings` alongside it when a bundle id is a formula; one first-launch check serves the whole load. Pinned
  by `npm run test:sidebar`
