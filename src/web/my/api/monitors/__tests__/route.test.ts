import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { aiTool } from "../../../../../scripts/index";
import { GET } from "../route";

let executeSpy: ReturnType<typeof spyOn>;

beforeEach(() => {
  executeSpy = spyOn(aiTool, "execute").mockImplementation(async (props: any) => {
    if (props?.command === "sessions") {
      return { success: true, data: [{ sessionId: "s1", name: "alpha" }] };
    }
    return {
      success: true,
      data: {
        crons: [{ id: "j1", cron: "0 8 * * *", recurring: true, prompt: "Morning stretch" }],
        monitors: [{ id: "m1", description: "Watch build" }],
      },
    };
  });
});

afterEach(() => {
  executeSpy.mockRestore();
});

describe("GET /my/api/monitors", () => {
  it("returns a read-only monitor projection and no schedule items", async () => {
    const response = await GET(new Request("http://localhost/my/api/monitors"));
    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload.success).toBe(true);
    expect(payload.data.monitors).toHaveLength(1);
    expect(payload.data.monitors[0]).toMatchObject({
      id: "claude:monitor:alpha:m1",
      source: "monitor",
      readOnly: true,
      sessionIdOrName: "alpha",
      title: "Watch build",
    });
    expect(payload.data).not.toHaveProperty("items");
    expect(payload.data).not.toHaveProperty("loops");
  });
});
