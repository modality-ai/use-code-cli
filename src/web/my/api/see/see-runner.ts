import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { seeCommand, type SeeDeps } from "../../../../scripts/commands/see";
import { aiTool } from "../../../../scripts/index";
import { CDP_ABORTED_STDERR, connectAuto, type CdpCliOutput } from "../../../../lib/cdp-cli";
import { createCdpGate } from "../../../../lib/cdp-gate";
import { listDisplays } from "../../../../lib/desktop-capture";
import { listDisplaySpaces } from "../../../../lib/desktop-spaces";
import { captureWindow, listWindows, spaceWindows, type SpaceWindowsResult } from "../../../../lib/desktop-windows";
import { abortableRunner, CDP_ABORTED, defaultCdpRunner, SEE_FLIGHT_HEADER, type CdpRunner, type SeeRunner, type TabPin } from "../../../../lib/see-pick";
import { isUploaded } from "../../../../lib/uploads";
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

/**
 * seeApi.cdp bound to the request's seeSignal (read at call time, so tests can
 * swap seeApi.cdp): once it aborts, no further CDP step starts, a running
 * use-cdp-cli is killed, and the step reports code "aborted".
 */
export function requestCdp(request: Request): CdpRunner {
  const signal = seeSignal(request);
  return abortableRunner((args, step) => cdpGate.run(step, () => seeApi.cdp(args, step), abortedOutput), signal);
}

/** S7: the picker's CDP calls share three slots (see lib/cdp-gate.ts); waiting calls that abort never start. */
export const cdpGate = createCdpGate(3);
const abortedOutput = (): CdpCliOutput => ({ stdout: "", stderr: CDP_ABORTED_STDERR, exitCode: null });

/**
 * S7: the picker names each request `<pickerId>:<kind>:<number>` in this header. A
 * newer request with the same name supersedes the older one ON THE SERVER: its
 * signal aborts, so it stops at its next CDP step (S3d) or never leaves the
 * gate. The client already aborts the older request itself, but over the quick
 * tunnel that abort never reaches the server (request.signal stays live), so
 * without this every stale rect probe and capture still ran in the browser.
 * The number grows with every request: one that arrives after a newer request
 * is itself the stale one, and must not cancel the one the user waits for.
 */
const FLIGHT_NAME = /^([A-Za-z0-9_-]{1,64}:[a-z-]{1,32})(?::(\d{1,9}))?$/;
const FLIGHTS_MAX = 256;
const flights = new Map<string, { controller: AbortController; number: number }>();
const signals = new WeakMap<Request, AbortSignal>();

/** `base`, plus an abort by the next request named `name`; already aborted when a newer one came first. */
function flightSignal(base: AbortSignal, name: string, number: number): AbortSignal {
  const latest = flights.get(name);
  if (latest && latest.number > number) return AbortSignal.abort();
  latest?.controller.abort();
  const controller = new AbortController();
  flights.delete(name);
  flights.set(name, { controller, number });
  // Picker ids are per mount: keep only the most recent flights.
  if (flights.size > FLIGHTS_MAX) flights.delete(flights.keys().next().value!);
  return AbortSignal.any([base, controller.signal]);
}

/**
 * The request's signal for the see routes: request.signal, plus a supersede
 * by a newer request of the same flight. The same signal for every call with
 * the same request (the supersede happens once, on the first call).
 */
export function seeSignal(request: Request): AbortSignal {
  const known = signals.get(request);
  if (known) return known;
  const flight = FLIGHT_NAME.exec(request.headers.get(SEE_FLIGHT_HEADER) ?? "");
  const signal = flight ? flightSignal(request.signal, flight[1]!, Number(flight[2] ?? 0)) : request.signal;
  signals.set(request, signal);
  return signal;
}

/** The reply to an aborted request (nobody reads it; the status says what happened). */
export function abortedResponse(): Response {
  return Response.json({ success: false, error: "The request was cancelled.", code: CDP_ABORTED }, { status: 499 });
}

/**
 * Delete a capture the aborted client will never see. Only a file inside the
 * uploads dir is removed (see's own copy); anything else is left alone.
 * `remove` is for tests.
 */
export function discardCapture(path: string, remove: (path: string) => void = (p) => rmSync(p, { force: true })): void {
  if (!isUploaded(path)) return;
  try {
    remove(path);
  } catch {
    /* already gone */
  }
}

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

/**
 * A selector that cannot be looked up: same code as a browser SyntaxError. An
 * answer, not a failed request (200); a body without a selector is a 400.
 */
export function invalidSelector(error: string, status = 200): Response {
  return Response.json({ success: false, error, code: "invalid-selector" }, { status });
}

/**
 * The body's `tab: {index, titleFragment}`: the tab the shown capture came from
 * (or, for a scan, the chosen one). Null when absent; a Response (400) when malformed.
 */
export function readTab(body: Record<string, unknown>): TabPin | null | Response {
  if (body.tab === undefined || body.tab === null) return null;
  const tab = body.tab as { index?: unknown; titleFragment?: unknown };
  if (typeof tab !== "object" || Array.isArray(tab)) return badRequest("tab must be {index, titleFragment} or null");
  if (typeof tab.index !== "number" || !Number.isInteger(tab.index) || tab.index < 0) return badRequest("tab.index must be a non-negative integer");
  if (typeof tab.titleFragment !== "string") return badRequest("tab.titleFragment must be a string");
  return { index: tab.index, titleFragment: tab.titleFragment };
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
  // An aborted op is never retried ("aborted" is not "unreachable"), and
  // neither is a "timeout" (S10): the browser is connected but did not answer
  // in time, so a reconnect cannot help and a retry would double the wait.
  const first = await op();
  if (first.success || first.code !== "unreachable") return first;
  // The connection dropped: reconnect once (shared with any other failing request).
  connected = await connectOnce();
  return connected ? op() : first;
}
