'use strict';
/**
 * A stand-in for `xcrun`, put first on the PATH of what a check runs. It changes only the lookup of sourcekit-lsp,
 * as the variable VSXCODE_CHECK_SOURCEKIT_LSP says, and hands every other call, and the lookup when the variable is
 * not set, to /usr/bin/xcrun:
 *   missing   the lookup fails, as on a toolchain without one: VSXcode's rule then gives package mode
 *   broken    the lookup names a sourcekit-lsp that exits at once: a start of VSXcode's own language support fails
 * With VSXCODE_CHECK_XCRUN_LOG naming a file, each lookup of sourcekit-lsp is written to it, one line each, so a
 * check can tell whether VSXcode asked the toolchain at all.
 */
const fs = require('fs');
const path = require('path');

const LOOKUP = 'VSXCODE_CHECK_SOURCEKIT_LSP';
const LOG = 'VSXCODE_CHECK_XCRUN_LOG';
const SCRIPT = `#!/bin/sh
if [ "$1" = "--find" ] && [ "$2" = "sourcekit-lsp" ]; then
    if [ -n "$${LOG}" ]; then echo "$*" >> "$${LOG}"; fi
    case "$${LOOKUP}" in
        missing) echo 'xcrun: error: unable to find utility "sourcekit-lsp", not a developer tool or in PATH' >&2; exit 72 ;;
        broken) echo "$(dirname "$0")/sourcekit-lsp"; exit 0 ;;
    esac
fi
exec /usr/bin/xcrun "$@"
`;

/** Writes the stand-in and its sourcekit-lsp that exits at once into `folder`, which it makes; returns the folder. */
function writeXcrunShim(folder) {
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'xcrun'), SCRIPT, { mode: 0o755 });
    fs.writeFileSync(path.join(folder, 'sourcekit-lsp'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    return folder;
}

/**
 * The variables that put the stand-in in `folder` first on the PATH. `lookup` is 'missing', 'broken' or nothing (the
 * real lookup); `logFile` names the file the lookups are written to.
 */
function shimEnvironment(folder, lookup, logFile) {
    return {
        PATH: `${folder}:${process.env.PATH}`,
        ...(lookup ? { [LOOKUP]: lookup } : {}),
        ...(logFile ? { [LOG]: logFile } : {})
    };
}

module.exports = { writeXcrunShim, shimEnvironment };
