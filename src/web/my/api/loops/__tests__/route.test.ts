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

describe("GET /my/api/loops", () => {
  it("returns a read-only loop projection and no schedule items", async () => {
    const response = await GET(new Request("http://localhost/my/api/loops"));
    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload.success).toBe(true);
    expect(payload.data.loops).toHaveLength(1);
    expect(payload.data.loops[0]).toMatchObject({
      id: "claude:cron:alpha:j1",
      source: "loop",
      readOnly: true,
      sessionIdOrName: "alpha",
      title: "Morning stretch",
    });
    expect(payload.data).not.toHaveProperty("items");
    expect(payload.data).not.toHaveProperty("monitors");
  });

  it("filters by sessionId", async () => {
    const response = await GET(new Request("http://localhost/my/api/loops?sessionId=other"));
    expect((await response.json()).data.loops).toEqual([]);
  });
});
