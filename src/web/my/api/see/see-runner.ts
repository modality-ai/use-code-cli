import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { seeCommand, type SeeDeps } from "../../../../scripts/commands/see";
import { aiTool } from "../../../../scripts/index";
import { connectAuto } from "../../../../lib/cdp-cli";
import { listDisplays } from "../../../../lib/desktop-capture";
import { listDisplaySpaces } from "../../../../lib/desktop-spaces";
import { captureWindow, listWindows, spaceWindows, type SpaceWindowsResult } from "../../../../lib/desktop-windows";
import { defaultCdpRunner, type CdpRunner, type SeeRunner } from "../../../../lib/see-pick";
import { pageRouteTable, selfOriginsFor, sourceFolderFor } from "../../../../lib/web/route-source";

/** This app's web dir (src/web, or dist/web when built): where the server's page routes live. */
const WEB_DIR = fileURLToPath(new URL("../../../", import.meta.url)).replace(/\/$/, "");

/**
 * The source folder that renders a captured page, for the picker's
 * Source line. Only for this app's own pages (the request's origin, its
 * loopback port, or its tunnel) whose path matches a page route; else null.
 */
export function pageSource(request: Request, pageUrl: unknown): string | null {
  if (typeof pageUrl !== "string" || !pageUrl) return null;
  return sourceFolderFor(pageUrl, { self: selfOriginsFor(request), routes: pageRouteTable(WEB_DIR) });
}

/** What `see` returns in JSON mode: the [image: …] marker data, or an error message and code. */
type SeeJsonResult =
  | { success: true; message: string; data: { path: string; url: string; marker: string } & Record<string, unknown> }
  | { success: false; message: string; code: string };
type SeeRun = (args: Record<string, unknown>) => Promise<SeeJsonResult>;

/**
 * `see` in JSON mode through aiTool.execute: the same code path as
 * `use-code-cli see --json` (uploads copy, MAX_UPLOAD_BYTES, error codes)
 * without printing the prompt. Injected deps (tests only: fake screenshot,
 * uploads dir) cannot pass through aiTool, so they go through the command's
 * create seam instead.
 */
function seeRun(deps: SeeDeps): SeeRun {
  if (Object.keys(deps).length > 0) return seeCommand.create!({ ...deps, isJsonMode: () => true }) as SeeRun;
  return async (args) => (await aiTool.execute({ command: "see", ...args, json: true })) as SeeJsonResult;
}

export function seeAsJson(deps: SeeDeps = {}): SeeRunner {
  const run = seeRun(deps);
  return (args) => run(args) as ReturnType<SeeRunner>;
}

/** What the Desktop tab asks see to capture; `region` is relative to `display` when both are set. */
export interface DesktopTarget {
  region?: string;
  display?: number;
}

/**
 * `see --desktop [--region] [--display]` in-process in JSON mode: one desktop
 * capture into uploads, returning the [image: …] marker plus its data (see the CLI path).
 */
export function desktopSeeAsJson(deps: SeeDeps = {}) {
  const run = seeRun(deps);
  return ({ region, display }: DesktopTarget = {}) =>
    run({ desktop: true, ...(region ? { region } : {}), ...(display !== undefined ? { display: String(display) } : {}), quiet: true });
}

export type WindowDesktopResult =
  | { success: true; data: { path: string; url: string; marker: string } & Record<string, unknown> }
  | { success: false; message: string; code: string };

export interface WindowDesktopDeps {
  /** One window into `path` (the see-windows helper in production). */
  capture: (id: number, path: string) => Promise<{ success: true; path: string } | { success: false; error: string }>;
  tempPath: () => string;
}

/**
 * One window from any Space, captured WITHOUT switching the screen, attached
 * like `see --file` (uploads copy, marker, size checks are see's own).
 */
export function windowDesktopAsJson(
  deps: WindowDesktopDeps = { capture: (id, path) => captureWindow(id, path), tempPath: () => join(tmpdir(), `see-window-${process.pid}-${randomUUID()}.png`) },
  seeDeps: SeeDeps = {},
) {
  const attach = seeRun(seeDeps);
  return async (window: number): Promise<WindowDesktopResult> => {
    const path = deps.tempPath();
    try {
      const shot = await deps.capture(window, path);
      if (!shot.success) return { success: false, message: `Could not capture that window: ${shot.error}.`, code: "unreachable" };
      return (await attach({ file: shot.path, quiet: true })) as WindowDesktopResult;
    } finally {
      try { rmSync(path, { force: true }); } catch { /* temp already gone */ }
    }
  };
}

/** The real window list for one Space: fresh Spaces read + the see-windows helper. */
const realSpaceWindows = (target: { display: number; space: number }): Promise<SpaceWindowsResult> =>
  spaceWindows(target, { displays: async () => listDisplaySpaces(await listDisplays()), list: () => listWindows() });

/** The browser-facing pieces the see routes use; tests swap them so no test reaches a real browser. */
export const seeApi: {
  cdp: CdpRunner;
  connect: () => Promise<boolean>;
  see: () => SeeRunner;
  desktop: () => ReturnType<typeof desktopSeeAsJson>;
  spaceWindows: (target: { display: number; space: number }) => Promise<SpaceWindowsResult>;
  windowDesktop: () => ReturnType<typeof windowDesktopAsJson>;
} = {
  cdp: defaultCdpRunner,
  connect: () => connectAuto(),
  see: () => seeAsJson(),
  desktop: () => desktopSeeAsJson(),
  spaceWindows: realSpaceWindows,
  windowDesktop: () => windowDesktopAsJson(),
};

/** Request body as an object; anything unparsable becomes {} so validation reports it. */
export async function readBody(request: Request): Promise<Record<string, unknown>> {
  try {
    const body = await request.json();
    return body && typeof body === "object" && !Array.isArray(body) ? body : {};
  } catch {
    return {};
  }
}

export function badRequest(error: string): Response {
  return Response.json({ success: false, error, code: "invalid-args" }, { status: 400 });
}

/** One connect attempt at a time: the picker's capture and tab list fail together, and share it (one Allow dialog). */
let connecting: Promise<boolean> | null = null;
function connectOnce(): Promise<boolean> {
  connecting ??= seeApi
    .connect()
    .catch(() => false)
    .finally(() => {
      connecting = null;
    });
  return connecting;
}

/**
 * Whether this server has a confirmed browser connection. Until it does, every
 * browser operation waits for one shared connect first: the picker fires several
 * requests at once, and each unconnected `use-cdp-cli` command attaches to Chrome
 * on its own, so each one could show Chrome's "Allow" dialog again.
 */
let connected = false;

/** Forget the connection, so the next operation connects first (tests only). */
export function resetBrowserConnectionForTests(): void {
  connected = false;
}

/**
 * Run a browser operation once the browser is connected. The first operation
 * (and any that arrive with it) waits for one `use-cdp-cli connect`; a
 * failed connect is not repeated for that operation, so it never asks twice.
 * Once connected, an operation that fails as `unreachable` reconnects once and
 * retries. Only a failure that survives that reaches the caller (and the
 * picker's "Can't reach the browser.").
 */
export async function withReconnect<T extends { success: boolean; code?: string }>(op: () => Promise<T>): Promise<T> {
  if (!connected) {
    connected = await connectOnce();
    // Not connected: run it anyway so its own error reaches the picker.
    if (!connected) return op();
  }
  const first = await op();
  if (first.success || first.code !== "unreachable") return first;
  // The connection dropped: reconnect once (shared with any other failing request).
  connected = await connectOnce();
  return connected ? op() : first;
}
