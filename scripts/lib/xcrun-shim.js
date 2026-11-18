'use strict';
/**
 * A stand-in for `xcrun`, put first on the PATH of what a check runs. It changes only the lookup of sourcekit-lsp and
 * hands every other call to /usr/bin/xcrun. What the lookup does is said by the variable VSXCODE_CHECK_SOURCEKIT_LSP
 * or, without it, by the file `lookup` beside the stand-in, which a check can write and remove while the process it
 * started goes on (one VS Code, reloaded between two scenarios); with neither the lookup is /usr/bin/xcrun's too:
 *   missing   the lookup fails, as on a toolchain without one: VSXcode's rule then gives package mode
 *   broken    the lookup names a sourcekit-lsp that exits at once: a start of VSXcode's own language support fails
 * With VSXCODE_CHECK_XCRUN_LOG naming a file, each lookup of sourcekit-lsp is written to it, one line each, so a
 * check can tell whether VSXcode asked the toolchain at all.
 */
const fs = require('fs');
const path = require('path');

const LOOKUP = 'VSXCODE_CHECK_SOURCEKIT_LSP';
const LOG = 'VSXCODE_CHECK_XCRUN_LOG';
// The sourcekit-lsp that exits at once lies in a folder of its own: beside the stand-in it would be on the PATH itself.
const SCRIPT = `#!/bin/sh
here="$(dirname "$0")"
if [ "$1" = "--find" ] && [ "$2" = "sourcekit-lsp" ]; then
    if [ -n "$${LOG}" ]; then echo "$*" >> "$${LOG}"; fi
    lookup="$${LOOKUP}"
    if [ -z "$lookup" ] && [ -f "$here/lookup" ]; then lookup="$(cat "$here/lookup")"; fi
    case "$lookup" in
        missing) echo 'xcrun: error: unable to find utility "sourcekit-lsp", not a developer tool or in PATH' >&2; exit 72 ;;
        broken) echo "$here/broken/sourcekit-lsp"; exit 0 ;;
    esac
fi
exec /usr/bin/xcrun "$@"
`;

/** Writes the stand-in and its sourcekit-lsp that exits at once into `folder`, which it makes; returns the folder. */
function writeXcrunShim(folder) {
    fs.mkdirSync(path.join(folder, 'broken'), { recursive: true });
    fs.writeFileSync(path.join(folder, 'xcrun'), SCRIPT, { mode: 0o755 });
    fs.writeFileSync(path.join(folder, 'broken', 'sourcekit-lsp'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    return folder;
}

/**
 * The variables that put the stand-in in `folder` first on the PATH. `lookup` is 'missing', 'broken' or nothing (the
 * real lookup, unless the file says otherwise); `logFile` names the file the lookups are written to.
 */
function shimEnvironment(folder, lookup, logFile) {
    return {
        PATH: `${folder}:${process.env.PATH}`,
        ...(lookup ? { [LOOKUP]: lookup } : {}),
        ...(logFile ? { [LOG]: logFile } : {})
    };
}

/** What the lookup does from now on for a process started without the variable: 'missing', 'broken', or nothing for the real one. */
function setShimLookup(folder, lookup) {
    const file = path.join(folder, 'lookup');
    if (lookup) { fs.writeFileSync(file, lookup); } else { fs.rmSync(file, { force: true }); }
}

module.exports = { writeXcrunShim, shimEnvironment, setShimLookup };
