/**
 * macOS Spaces for the desktop capture menu: which Spaces each display has,
 * and whether this process may capture the screen. Everything here is
 * read-only (defaults export, an osascript query that never prompts); nothing
 * switches the screen. Another Space is captured window by window, without
 * switching (lib/desktop-windows.ts).
 */
import { readStdout, type DisplayInfo } from "./desktop-capture";
import { DEFAULTS_BIN, OSASCRIPT_BIN, PLUTIL_BIN, SH_BIN } from "../config/macos-bins";

/** One Space on a display; `index` is its 1-based position in com.apple.spaces. */
export interface SpaceInfo {
  index: number;
  uuid: string;
  current: boolean;
  /** ManagedSpaceID, when known: how SkyLight names this Space (window -> Space mapping). */
  managedId?: number;
}

/** A display with its Spaces ([] when they could not be read: whole-screen capture only). */
export interface DisplaySpaces extends DisplayInfo {
  spaces: SpaceInfo[];
}

/** What com.apple.spaces says about one monitor: "Main" or the display UUID, and its Spaces. */
export interface MonitorSpaces {
  display: string;
  spaces: SpaceInfo[];
}

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);

/**
 * `defaults export com.apple.spaces -` as JSON (plutil) -> per-monitor Spaces.
 *
 * The per-display lists and the current Space live in
 * SpacesDisplayConfiguration > Management Data > Monitors (the flat
 * "Space Properties" list has neither). A monitor without "Spaces" is a
 * collapsed (disconnected) one and is skipped. Never throws: anything
 * unreadable is [].
 */
export function parseSpacesPrefs(json: string): MonitorSpaces[] {
  try {
    const root: unknown = JSON.parse(json);
    const config = isObj(root) ? root.SpacesDisplayConfiguration : null;
    const management = isObj(config) ? config["Management Data"] : null;
    const monitors = isObj(management) ? management.Monitors : null;
    if (!Array.isArray(monitors)) return [];
    return monitors.flatMap((m: unknown) => {
      if (!isObj(m) || typeof m["Display Identifier"] !== "string" || !Array.isArray(m.Spaces)) return [];
      const current = isObj(m["Current Space"]) ? m["Current Space"] : null;
      const spaces = (m.Spaces as unknown[]).filter(isObj).map((sp, i) => ({
        index: i + 1,
        // The Space's stable identity; a Space stored without a
        // uuid (older macOS, the first desktop) falls back to its ManagedSpaceID.
        uuid: typeof sp.uuid === "string" && sp.uuid ? sp.uuid : sp.ManagedSpaceID !== undefined ? `managed-${String(sp.ManagedSpaceID)}` : "",
        current: !!current && sp.ManagedSpaceID !== undefined && sp.ManagedSpaceID === current.ManagedSpaceID,
        ...(typeof sp.ManagedSpaceID === "number" ? { managedId: sp.ManagedSpaceID } : {}),
      }));
      return spaces.length ? [{ display: m["Display Identifier"] as string, spaces }] : [];
    });
  } catch {
    return [];
  }
}

/**
 * Attach Spaces to displays: "Main" is display 1 (screencapture's main), any
 * other monitor matches by display UUID. A display whose UUID is unknown gets
 * [] rather than another display's Spaces.
 */
export function mergeDisplaySpaces(displays: DisplayInfo[], monitors: MonitorSpaces[]): DisplaySpaces[] {
  return displays.map((d) => {
    const monitor = monitors.find((m) => (m.display === "Main" ? d.index === 1 : !!d.uuid && m.display.toUpperCase() === d.uuid.toUpperCase()));
    return { ...d, spaces: monitor?.spaces ?? [] };
  });
}

export interface SpacesReadDeps {
  /** com.apple.spaces as JSON, or null. */
  prefs: () => Promise<string | null>;
}

/** Read-only: `defaults export` piped through plutil, so the JSON is what cfprefsd holds now. */
export const readSpacesPrefs = () =>
  readStdout([SH_BIN, "-c", `${DEFAULTS_BIN} export com.apple.spaces - | ${PLUTIL_BIN} -convert json -o - -`]);

export const defaultSpacesReadDeps: SpacesReadDeps = { prefs: readSpacesPrefs };

/** Displays with their Spaces from com.apple.spaces. Never throws: unreadable Spaces leave `spaces: []`. */
export async function listDisplaySpaces(displays: DisplayInfo[], deps: SpacesReadDeps = defaultSpacesReadDeps): Promise<DisplaySpaces[]> {
  try {
    const prefs = await deps.prefs().catch(() => null);
    return mergeDisplaySpaces(displays, prefs ? parseSpacesPrefs(prefs) : []);
  } catch {
    return displays.map((d) => ({ ...d, spaces: [] }));
  }
}

/** What capturing another Space's windows needs; null is "could not tell" (treated as missing). */
export interface SpacePermissions {
  screenRecording: boolean | null;
}

/**
 * JXA, read-only and never prompting: CGPreflightScreenCaptureAccess (not
 * CGRequest...). It answers for the process tree osascript runs in.
 */
const PERMISSIONS_JXA = [
  'ObjC.import("CoreGraphics");',
  "var sr = null;",
  // Not bridged by default in JXA: bind it (bool, no arguments) first.
  'try { ObjC.bindFunction("CGPreflightScreenCaptureAccess", ["bool", []]); sr = !!$.CGPreflightScreenCaptureAccess(); } catch (e) {}',
  "JSON.stringify({ screenRecording: sr });",
].join("\n");

export function parsePermissions(stdout: string | null): SpacePermissions {
  const unknown = { screenRecording: null };
  if (!stdout) return unknown;
  try {
    const p: unknown = JSON.parse(stdout);
    if (!isObj(p)) return unknown;
    return { screenRecording: typeof p.screenRecording === "boolean" ? p.screenRecording : null };
  } catch {
    return unknown;
  }
}

export const readPermissions = async (): Promise<SpacePermissions> =>
  parsePermissions(await readStdout([OSASCRIPT_BIN, "-l", "JavaScript", "-e", PERMISSIONS_JXA]));

