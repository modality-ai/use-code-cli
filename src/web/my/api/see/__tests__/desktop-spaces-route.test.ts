import { afterEach, describe, expect, it } from "bun:test";
import type { DisplaySpaces } from "../../../../../lib/desktop-spaces";
import { POST as capturePost } from "../desktop/capture/route";
import { listSpacesResponse } from "../desktop/spaces/route";
import { seeApi, type DesktopTarget } from "../see-runner";
import { named } from "../../../../../lib/__tests__/named-cases";

const d1 = { index: 1, name: "Color LCD", width: 1512, height: 982, origin: { x: 0, y: 0 } };
const spaces: DisplaySpaces[] = [{ ...d1, spaces: [{ index: 1, uuid: "a", current: true }, { index: 2, uuid: "b", current: false }] }];

describe("GET /my/api/see/desktop/spaces", () => {
  it("lists displays with their Spaces and the permission; a failed read is [] or null, never an error", async () => {
    await named("lists displays with their Spaces and the Screen Recording permission", async () => {
      const res = await listSpacesResponse({
        platform: () => "darwin",
        displays: async () => [d1],
        spaces: async () => spaces,
        permissions: async () => ({ screenRecording: true }),
      });
      expect(await res.json()).toEqual({ success: true, displays: spaces, permissions: { screenRecording: true } });
    });
    await named("failed reads degrade to [] Spaces and null permissions, never an error", async () => {
      const res = await listSpacesResponse({
        platform: () => "darwin",
        displays: async () => [d1],
        spaces: async () => { throw new Error("defaults"); },
        permissions: async () => { throw new Error("osascript"); },
      });
      expect(await res.json()).toEqual({ success: true, displays: [{ ...d1, spaces: [] }], permissions: { screenRecording: null } });
    });
  });

  it("other platforms are 501 and read nothing", async () => {
    let read = false;
    const touch = async () => { read = true; return [] as never; };
    const res = await listSpacesResponse({ platform: () => "linux", displays: touch, spaces: touch, permissions: touch });
    expect(res.status).toBe(501);
    expect(read).toBe(false);
  });
});

describe("POST /my/api/see/desktop/capture never switches Spaces", () => {
  const original = { ...seeApi };
  afterEach(() => Object.assign(seeApi, original));

  it("a `space` field is ignored: it is a plain desktop capture of that display", async () => {
    const asked: DesktopTarget[] = [];
    seeApi.desktop = () => async (t: DesktopTarget = {}) => {
      asked.push(t);
      return { success: true, message: "", data: { path: "/u/d.png", url: "/u", marker: "[image: /u/d.png]", mode: "desktop", bytes: 1 } };
    };
    const res = await capturePost(new Request("http://localhost/my/api/see/desktop/capture", { method: "POST", body: JSON.stringify({ display: 1, space: 2 }) }));
    expect((await res.json()).success).toBe(true);
    expect(asked).toEqual([{ display: 1 }]);
  });
});
