import { describe, expect, it } from "bun:test";
import { fetchLoopProjections, fetchMonitorProjections } from "../schedule-projections";

const now = new Date("2026-11-22T12:00:00");

const execute = async (props: Record<string, unknown>) => {
  if (props.command === "sessions") {
    return { success: true, data: [{ sessionId: "s1", name: "alpha" }, { sessionId: "s2", name: "beta" }] };
  }
  return {
    success: true,
    data: {
      crons: [
        { id: "j1", cron: "0 8 * * *", recurring: true, prompt: "Morning stretch" },
        { id: "j2", cron: "0 17 * * 5", recurring: true, prompt: "Weekly review" },
      ],
      monitors: [
        { id: "m1", description: "Watch build", createdAt: "2026-11-22T09:30:00.000Z" },
      ],
    },
  };
};

describe("loop projections (domain 2)", () => {
  it("returns namespaced, read-only rows and never schedule shapes", async () => {
    const result = await fetchLoopProjections({ execute, now });
    expect(result.date).toBe("2026-11-22");
    expect(result.loops.map((loop) => loop.id)).toEqual([
      "claude:cron:alpha:j1",
      "claude:cron:beta:j1",
    ]);
    for (const loop of result.loops) {
      expect(loop.source).toBe("loop");
      expect(loop.readOnly).toBe(true);
      expect((loop as any).completed).toBeUndefined();
    }
  });

  it("filters to one session when asked", async () => {
    const result = await fetchLoopProjections({ execute, now, sessionId: "s2" });
    expect(result.loops.every((loop) => loop.sessionIdOrName === "beta")).toBe(true);
    expect(result.loops[0]).not.toHaveProperty("sessionId");
    expect(result.loops[0]).not.toHaveProperty("sessionName");
  });
});

describe("monitor projections (domain 3)", () => {
  it("returns namespaced, read-only monitor rows", async () => {
    const result = await fetchMonitorProjections({ execute, now });
    expect(result.monitors.map((monitor) => monitor.id)).toEqual([
      "claude:monitor:alpha:m1",
      "claude:monitor:beta:m1",
    ]);
    for (const monitor of result.monitors) {
      expect(monitor.source).toBe("monitor");
      expect(monitor.readOnly).toBe(true);
    }
  });

  it("keeps other sessions when one detail lookup fails", async () => {
    const flaky = async (props: Record<string, unknown>) => {
      if (props.command === "sessions") {
        return { success: true, data: [{ sessionId: "bad" }, { sessionId: "good", name: "beta" }] };
      }
      if (props.target === "bad") throw new Error("offline");
      return { success: true, data: { crons: [], monitors: [{ id: "m9", description: "Watch" }] } };
    };
    const result = await fetchMonitorProjections({ execute: flaky, now });
    expect(result.monitors.map((monitor) => monitor.id)).toEqual(["claude:monitor:beta:m9"]);
    expect(result.monitors[0]?.sessionIdOrName).toBe("beta");
  });
});
