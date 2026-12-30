import { afterAll, afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scopedEnv } from "../../../../../lib/testing/scoped-env";

const testEnv = scopedEnv();

const testHome = mkdtempSync(join(tmpdir(), "see-window-route-"));
beforeEach(() => {
  testEnv.set("HOME", testHome);
  testEnv.set("USE_CODE_CLI_UPLOADS_DIR", join(testHome, ".use-code-cli", "uploads"));
});
testEnv.set("HOME", testHome);
testEnv.set("USE_CODE_CLI_UPLOADS_DIR", join(testHome, ".use-code-cli", "uploads"));
mkdirSync(join(testHome, ".use-code-cli"), { recursive: true });
mkdirSync(join(testHome, ".claude"), { recursive: true });
mkdirSync(join(testHome, ".use-code-cli", "uploads"), { recursive: true });
import { captureWindowResponse } from "../desktop/window-capture/route";
import { listSpaceWindowsResponse } from "../desktop/windows/route";
import { seeApi, windowDesktopAsJson } from "../see-runner";
import { ensureUploadsDir } from "../../../../../lib/uploads";
import { named } from "../../../../../lib/__tests__/named-cases";

// No helper is built or run: the routes' runners are swapped for fakes, and
// uploads go to a temp dir, never ~/.use-code-cli.
const uploads = join(testHome, "uploads");
afterAll(() => rmSync(testHome, { recursive: true, force: true }));

const original = { ...seeApi };
let asked: unknown[];
beforeEach(() => {
  asked = [];
  // A window capture is never a desktop capture.
  seeApi.desktop = () => async () => { throw new Error("a window capture is not a desktop capture"); };
});
afterEach(() => Object.assign(seeApi, original));

describe("POST /my/api/see/desktop/windows", () => {
  it("lists the chosen Space's windows, or says in plain English why it cannot", async () => {
    await named("lists the chosen Space's windows", async () => {
      seeApi.spaceWindows = async (t) => { asked.push(t); return { success: true, windows: [{ id: 5, app: "Safari", title: "Docs", width: 10, height: 10 }] }; };
      const res = await listSpaceWindowsResponse({ display: 1, space: 2 }, "darwin");
      expect(await res.json()).toEqual({ success: true, windows: [{ id: 5, app: "Safari", title: "Docs", width: 10, height: 10 }] });
      expect(asked).toEqual([{ display: 1, space: 2 }]);
    });
    await named("an unavailable mapping or helper comes back as its plain-English reason", async () => {
      seeApi.spaceWindows = async () => ({ success: false, error: "Can't tell which windows are on space 2: SkyLight could not be loaded on this macOS.", code: "unavailable" });
      expect(await (await listSpaceWindowsResponse({ display: 1, space: 2 }, "darwin")).json()).toEqual({ success: false, error: "Can't tell which windows are on space 2: SkyLight could not be loaded on this macOS.", code: "unavailable" });
    });
  });
});

describe("POST /my/api/see/desktop/window-capture", () => {
  it("captures the window by id", async () => {
    seeApi.windowDesktop = () => async (id) => { asked.push(id); return { success: true, data: { path: "/u/w.png", url: "/u", marker: "[image: /u/w.png]" } }; };
    expect(await (await captureWindowResponse({ window: 501 }, "darwin")).json()).toEqual({ success: true, data: { path: "/u/w.png", url: "/u", marker: "[image: /u/w.png]" } });
    expect(asked).toEqual([501]);
  });

  it("windows and window-capture: bad input is 400 and other platforms 501, before anything runs", async () => {
    seeApi.spaceWindows = async (t) => { asked.push(t); return { success: true, windows: [] }; };
    seeApi.windowDesktop = () => async (id) => { asked.push(id); return { success: false, message: "x", code: "x" }; };
    for (const body of [{ display: 0, space: 1 }, { display: 1 }, { display: "x", space: 2 }]) {
      await named(`windows ${JSON.stringify(body)}`, async () => expect((await listSpaceWindowsResponse(body, "darwin")).status).toBe(400));
    }
    for (const body of [{}, { window: 0 }, { window: "abc" }, { window: -3 }]) {
      await named(`window-capture ${JSON.stringify(body)}`, async () => expect((await captureWindowResponse(body, "darwin")).status).toBe(400));
    }
    expect((await listSpaceWindowsResponse({ display: 1, space: 2 }, "linux")).status).toBe(501);
    expect((await captureWindowResponse({ window: 1 }, "linux")).status).toBe(501);
    expect(asked).toEqual([]);
  });

  it("S3d: an aborted request never captures; one aborted meanwhile deletes its uploads copy", async () => {
    let asked = 0;
    seeApi.windowDesktop = () => async () => {
      asked++;
      return { success: true, data: { path: "/u/w.png", url: "/u", marker: "[image: /u/w.png]" } };
    };
    const gone = new AbortController();
    gone.abort();
    const res = await captureWindowResponse({ window: 5 }, "darwin", gone.signal);
    expect([res.status, (await res.json()).code, asked]).toEqual([499, "aborted", 0]);
    const ac = new AbortController();
    const path = join(ensureUploadsDir(), `see-s3d-window-${Date.now()}.png`);
    writeFileSync(path, "png");
    seeApi.windowDesktop = () => async () => {
      ac.abort();
      return { success: true, data: { path, url: "/u", marker: `[image: ${path}]` } };
    };
    expect((await (await captureWindowResponse({ window: 5 }, "darwin", ac.signal)).json()).code).toBe("aborted");
    expect(existsSync(path)).toBe(false);
  });
});

describe("windowDesktopAsJson (fake helper, real see --file into a temp uploads dir)", () => {
  const png = Buffer.from("89504e470d0a1a0a0000000d4948445200000002000000020806000000", "hex");

  it("attaches the capture like see --file, prints nothing and removes the temp file", async () => {
    await named("attaches the window capture like see --file and removes the temp file", async () => {
      const temp = join(testHome, "w.png");
      const run = windowDesktopAsJson({ capture: async (_id, path) => { writeFileSync(path, png); return { success: true, path }; }, tempPath: () => temp }, { uploadsDir: () => uploads });
      const r = await run(501);
      expect(r.success).toBe(true);
      if (r.success) expect(r.data.path.startsWith(uploads + "/")).toBe(true);
      expect(existsSync(temp)).toBe(false);
    });
    await named("with no injected see deps, attaches through aiTool.execute in JSON mode (nothing printed)", async () => {
      const temp = join(testHome, "w-aitool.png");
      const run = windowDesktopAsJson({ capture: async (_id, path) => { writeFileSync(path, png); return { success: true, path }; }, tempPath: () => temp });
      const logSpy = spyOn(console, "log").mockImplementation(() => {});
      try {
        const r = await run(502);
        expect(r.success).toBe(true);
        // The preload routes uploads into its temp HOME, never the real one.
        if (r.success) expect([r.data.path.startsWith(process.env.USE_CODE_CLI_UPLOADS_DIR + "/"), r.data.marker]).toEqual([true, `[image: ${r.data.path}]`]);
        expect(logSpy).not.toHaveBeenCalled();
      } finally {
        logSpy.mockRestore();
      }
      expect(existsSync(temp)).toBe(false);
    });
  });

  it("a failed capture says so in plain English and attaches nothing", async () => {
    const run = windowDesktopAsJson({ capture: async () => ({ success: false, error: "that window is gone or cannot be captured" }), tempPath: () => join(testHome, "gone.png") }, { uploadsDir: () => uploads });
    expect(await run(9)).toEqual({ success: false, message: "Could not capture that window: that window is gone or cannot be captured.", code: "unreachable" });
  });
});
