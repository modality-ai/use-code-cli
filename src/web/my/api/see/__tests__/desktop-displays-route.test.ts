import { describe, expect, it } from "bun:test";
import { listDisplaysResponse } from "../desktop/displays/route";
import { named } from "../../../../../lib/__tests__/named-cases";

const dell = { index: 2, name: "DELL", width: 2560, height: 1440, origin: null };
const builtIn = { index: 1, name: "Color LCD", width: 1512, height: 982, origin: { x: 0, y: 0 } };

describe("GET /my/api/see/desktop/displays", () => {
  it("lists the displays; an unreadable list is empty, not an error", async () => {
    await named("lists the displays (index = screencapture -D number, origin null when unknown)", async () => {
      const res = await listDisplaysResponse({ platform: () => "darwin", list: async () => [builtIn, dell] });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ success: true, displays: [builtIn, dell] });
    });
    await named("an unreadable display list is an empty list, not an error", async () => {
      const res = await listDisplaysResponse({ platform: () => "darwin", list: async () => { throw new Error("system_profiler"); } });
      expect(await res.json()).toEqual({ success: true, displays: [] });
    });
  });

  it("other platforms are 501 and never list", async () => {
    let listed = false;
    const res = await listDisplaysResponse({ platform: () => "linux", list: async () => { listed = true; return []; } });
    expect(res.status).toBe(501);
    expect(listed).toBe(false);
  });
});
