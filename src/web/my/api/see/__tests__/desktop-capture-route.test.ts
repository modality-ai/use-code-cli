import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Region } from "../../../../../lib/desktop-capture";
import type { ScreenshotResult } from "../../../../../scripts/commands/see";
import { POST } from "../desktop/capture/route";
import { seeApi } from "../see-runner";

const original = { ...seeApi };
let regions: Array<string | undefined>;
beforeEach(() => {
  regions = [];
  // Never reach a real screen: the route only forwards the region to see --desktop.
  seeApi.desktop = () => async (region?: string) => {
    regions.push(region);
    return { success: true, message: `[image: /u/desk.png]`, data: { path: "/u/desk.png", url: "/my/api/upload-list/desk.png", marker: "[image: /u/desk.png]", mode: "desktop", bytes: 10 } };
  };
});
afterEach(() => Object.assign(seeApi, original));

const post = (body: unknown) =>
  POST(new Request("http://localhost/my/api/see/desktop/capture", { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) }));

describe("POST /my/api/see/desktop/capture", () => {
  it("returns the marker and uploads url for the whole screen", async () => {
    const json = await (await post({})).json();
    expect(json).toMatchObject({ success: true, data: { marker: "[image: /u/desk.png]", mode: "desktop" } });
    expect(regions).toEqual([undefined]);
  });

  it("passes a valid region through verbatim", async () => {
    const json = await (await post({ region: "0,0,800,600" })).json();
    expect(json.success).toBe(true);
    expect(regions).toEqual(["0,0,800,600"]);
  });

  it("rejects a malformed region before any capture", async () => {
    for (const region of ["0,0,0,10", "a,b,c,d", "1,2,3", 5]) {
      const res = await post({ region });
      expect([JSON.stringify(region), res.status]).toEqual([JSON.stringify(region), 400]);
    }
    expect(regions).toEqual([]);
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
