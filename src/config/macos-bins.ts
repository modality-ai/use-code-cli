/**
 * The macOS system binaries this repo spawns, one constant each and nowhere
 * else: call sites import these instead of repeating a path.
 */

/** Declares user activity (wakes the display). */
export const CAFFEINATE_BIN = "/usr/bin/caffeinate";

/** Re-encodes images (gate BMPs, JPEG frames, pixel reads). */
export const SIPS_BIN = "/usr/bin/sips";

/** Desktop and window capture. */
export const SCREENCAPTURE_BIN = "/usr/sbin/screencapture";

/** JXA for display bounds and the Spaces permission query. */
export const OSASCRIPT_BIN = "/usr/bin/osascript";

/** Display data (SPDisplaysDataType -json). */
export const SYSTEM_PROFILER_BIN = "/usr/sbin/system_profiler";

/** Compiles the Swift helpers. */
export const SWIFTC_BIN = "/usr/bin/swiftc";

/** Runs the one shell pipeline (defaults | plutil). */
export const SH_BIN = "/bin/sh";

/** Exports a preferences domain (com.apple.spaces). */
export const DEFAULTS_BIN = "/usr/bin/defaults";

/** Converts the exported plist to JSON. */
export const PLUTIL_BIN = "/usr/bin/plutil";

/** INFO: Lists listening ports, to find a running server. */
export const LSOF_BIN = "/usr/sbin/lsof";

/** INFO: Reads the command lines of processes. */
export const PS_BIN = "/bin/ps";

/** INFO: Registers and removes the Mac app's background server. */
export const LAUNCHCTL_BIN = "/bin/launchctl";

/** INFO: Signs the Mac app and its programs. */
export const CODESIGN_BIN = "/usr/bin/codesign";

/** INFO: Turns a folder of PNG files into an .icns icon. */
export const ICONUTIL_BIN = "/usr/bin/iconutil";

/** INFO: Makes the disk image (.dmg) of the Mac app. */
export const HDIUTIL_BIN = "/usr/bin/hdiutil";

/** INFO: Copies an app with its signature and file attributes. */
export const DITTO_BIN = "/usr/bin/ditto";

/** INFO: Marks the disk image's volume as one with its own icon. */
export const XATTR_BIN = "/usr/bin/xattr";

/** INFO: Measures the size of the built Mac app. */
export const DU_BIN = "/usr/bin/du";

/** INFO: The bash that looks up the agent when PATH has none. */
export const BASH_BIN = "/bin/bash";

/** INFO: The login shell of a user without a SHELL variable. */
export const ZSH_BIN = "/bin/zsh";
