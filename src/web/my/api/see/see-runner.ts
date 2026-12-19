import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { seeCommand, type SeeDeps } from "../../../../scripts/commands/see";
import { connectAuto } from "../../../../lib/cdp-cli";
import { listDisplays } from "../../../../lib/desktop-capture";
import { listDisplaySpaces } from "../../../../lib/desktop-spaces";
import { captureWindow, listWindows, spaceWindows, type SpaceWindowsResult } from "../../../../lib/desktop-windows";
import { defaultCdpRunner, type CdpRunner, type SeeRunner } from "../../../../lib/see-pick";

/**
 * `see` in-process in JSON mode: the same code path as `use-code-cli see --json`
 * (uploads copy, MAX_UPLOAD_BYTES, error codes) without printing the prompt.
 */
export function seeAsJson(deps: SeeDeps = {}): SeeRunner {
  const run = seeCommand.create!({ ...deps, isJsonMode: () => true });
  return (args) => run(args);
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
  const run = seeCommand.create!({ ...deps, isJsonMode: () => true });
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
  const attach = seeCommand.create!({ ...seeDeps, isJsonMode: () => true });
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
 * Run a browser operation; when it fails as `unreachable`, try
 * `use-cdp-cli connect --auto` once and retry. Only a failure that survives the
 * reconnect reaches the caller (and the picker's "Can't reach the browser.").
 */
export async function withReconnect<T extends { success: boolean; code?: string }>(op: () => Promise<T>): Promise<T> {
  const first = await op();
  if (first.success || first.code !== "unreachable") return first;
  if (!(await connectOnce())) return first;
  return op();
}
