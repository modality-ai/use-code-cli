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
