import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Region } from "../../../../../lib/desktop-capture";
import type { ScreenshotResult } from "../../../../../scripts/commands/see";
import { POST } from "../desktop/capture/route";
import { seeApi, type DesktopTarget } from "../see-runner";
import { ensureUploadsDir } from "../../../../../lib/uploads";
import { named } from "../../../../../lib/__tests__/named-cases";

const original = { ...seeApi };
let regions: Array<string | undefined>;
let targets: DesktopTarget[];
const reset = () => {
  regions = [];
  targets = [];
  // Never reach a real screen: the route only forwards the region/display to see --desktop.
  seeApi.desktop = () => async (target: DesktopTarget = {}) => {
    regions.push(target.region);
    targets.push(target);
    return { success: true, message: `[image: /u/desk.png]`, data: { path: "/u/desk.png", url: "/my/api/upload-list/desk.png", marker: "[image: /u/desk.png]", mode: "desktop", bytes: 10 } };
  };
};
beforeEach(reset);
afterEach(() => Object.assign(seeApi, original));

const post = (body: unknown) =>
  POST(new Request("http://localhost/my/api/see/desktop/capture", { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) }));

describe("POST /my/api/see/desktop/capture", () => {
  it("captures the whole screen, a region or a display, passed on as asked", async () => {
    await named("returns the marker and uploads url for the whole screen", async () => {
      const json = await (await post({})).json();
      expect(json).toMatchObject({ success: true, data: { marker: "[image: /u/desk.png]", mode: "desktop" } });
      expect(regions).toEqual([undefined]);
    });
    reset();
    await named("passes a valid region through verbatim", async () => {
      const json = await (await post({ region: "0,0,800,600" })).json();
      expect(json.success).toBe(true);
      expect(regions).toEqual(["0,0,800,600"]);
    });
    reset();
    await named("passes a display, alone or with a (display-relative) region", async () => {
      expect((await (await post({ display: 2 })).json()).success).toBe(true);
      expect((await (await post({ display: "3", region: "0,0,800,600" })).json()).success).toBe(true);
      expect(targets).toEqual([{ display: 2 }, { display: 3, region: "0,0,800,600" }]);
    });
  });

  it("rejects a malformed region or display with 400 before any capture", async () => {
    await named("rejects a malformed region before any capture", async () => {
      for (const region of ["0,0,0,10", "a,b,c,d", "1,2,3", 5]) {
        const res = await post({ region });
        expect([JSON.stringify(region), res.status]).toEqual([JSON.stringify(region), 400]);
      }
      expect(regions).toEqual([]);
    });
    reset();
    await named("rejects a bad display with 400 before any capture", async () => {
      for (const display of [0, -1, 1.5, "x", null, true]) {
        const res = await post({ display });
        expect([JSON.stringify(display), res.status]).toEqual([JSON.stringify(display), 400]);
      }
      expect(targets).toEqual([]);
    });
  });

  // The editor reads original.pixels for its natural size and editLimit, so the
  // route reports it - from the IHDR, without decoding the image.
  it("adds the PNG's pixels, and leaves them out when the file is not an image", async () => {
    await named("adds pixels (width/height) read from the captured PNG", async () => {
      const dir = mkdtempSync(join(tmpdir(), "desk-px-"));
      try {
        const png = join(dir, "desk.png");
        const b = Buffer.alloc(33);
        Buffer.from("89504e470d0a1a0a", "hex").copy(b, 0);
        b.writeUInt32BE(13, 8);
        b.write("IHDR", 12, "ascii");
        b.writeUInt32BE(2880, 16);
        b.writeUInt32BE(1800, 20);
        writeFileSync(png, b);
        seeApi.desktop = () => async () => ({ success: true, message: `[image: ${png}]`, data: { path: png, url: "/my/api/upload-list/desk.png", marker: `[image: ${png}]`, mode: "desktop", bytes: 33 } });
        const json = await (await post({})).json();
        expect(json.data.pixels).toEqual({ width: 2880, height: 1800 });
        // The rest of see's data is untouched.
        expect(json.data.marker).toBe(`[image: ${png}]`);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
    await named("omits pixels when the captured file cannot be read as an image", async () => {
      seeApi.desktop = () => async () => ({ success: true, message: "[image: /nope.png]", data: { path: "/nope.png", url: "/u", marker: "[image: /nope.png]", mode: "desktop", bytes: 1 } });
      const json = await (await post({})).json();
      expect(json.success).toBe(true);
      expect("pixels" in json.data).toBe(false);
    });
  });

  it("passes see's verbatim failure and code through", async () => {
    seeApi.desktop = () => async () => ({ success: false, message: "--desktop needs macOS screencapture; it is not available on linux.", code: "unsupported" });
    const json = await (await post({})).json();
    expect(json).toEqual({ success: false, error: "--desktop needs macOS screencapture; it is not available on linux.", code: "unsupported" });
  });
});

// The region type is the route's contract with see; keep it referenced so a rename breaks here.
const _region: Region = { x: 0, y: 0, width: 1, height: 1 };
const _shot: ScreenshotResult = { success: true, path: "/x.png" };
void _region;
void _shot;

describe("S3d: desktop capture and an aborted request", () => {
  /** A real file inside the (temp) uploads dir, like see's copy. */
  const uploadsFile = () => {
    const dir = ensureUploadsDir();
    const path = join(dir, `see-s3d-${Date.now()}-${Math.random().toString(16).slice(2)}.png`);
    writeFileSync(path, "png");
    return path;
  };
  const postWith = (body: unknown, signal: AbortSignal) =>
    POST(new Request("http://localhost/my/api/see/desktop/capture", { method: "POST", body: JSON.stringify(body), signal }));

  it("an already-aborted request never starts the screencapture", async () => {
    const ac = new AbortController();
    ac.abort();
    const res = await postWith({}, ac.signal);
    expect([res.status, (await res.json()).code]).toEqual([499, "aborted"]);
    expect(targets).toEqual([]);
  });

  it("aborted while it captured: the uploads copy is deleted, a file outside the uploads dir never is", async () => {
    await named("aborted while it captured: the uploads copy is deleted", async () => {
      const ac = new AbortController();
      const path = uploadsFile();
      seeApi.desktop = () => async () => {
        ac.abort();
        return { success: true, message: "", data: { path, url: "/u", marker: `[image: ${path}]` } };
      };
      expect((await (await postWith({}, ac.signal)).json()).code).toBe("aborted");
      expect(existsSync(path)).toBe(false);
    });
    await named("a path outside the uploads dir is never deleted, aborted or not", async () => {
      const ac = new AbortController();
      const outside = join(mkdtempSync(join(tmpdir(), "s3d-outside-")), "keep.png");
      writeFileSync(outside, "png");
      seeApi.desktop = () => async () => {
        ac.abort();
        return { success: true, message: "", data: { path: outside, url: "/u", marker: `[image: ${outside}]` } };
      };
      await postWith({}, ac.signal);
      expect(existsSync(outside)).toBe(true);
    });
  });
});
