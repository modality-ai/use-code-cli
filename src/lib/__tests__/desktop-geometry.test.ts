import { describe, expect, it } from "bun:test";
import { measureScale, PROBE_REGION, scaleFromProbe, screenRegion, type ProbeDeps } from "../desktop-geometry";

const probeDeps = (size: { width: number; height: number } | undefined): ProbeDeps => ({
  capture: async () => ({ success: true, path: "/fake/probe.png" }),
  readSize: () => size,
});

describe("desktop-geometry", () => {
  it("scale=1 (non-Retina): the probe is 100x100 px and the screen maps 1:1", async () => {
    const scale = await measureScale(probeDeps({ width: 100, height: 100 }), "/fake/probe.png");
    expect(scale).toBe(1);
    expect(screenRegion({ width: 1512, height: 982 }, scale!)).toEqual({ x: 0, y: 0, width: 1512, height: 982 });
  });

  it("scale=2 (Retina): the probe is 200x200 px and the screen halves", async () => {
    const scale = await measureScale(probeDeps({ width: 200, height: 200 }), "/fake/probe.png");
    expect(scale).toBe(2);
    expect(screenRegion({ width: 3024, height: 1964 }, scale!)).toEqual({ x: 0, y: 0, width: 1512, height: 982 });
  });

  it("a failed probe is null, never a guessed scale", async () => {
    const failed: ProbeDeps = { capture: async () => ({ success: false, error: "denied" }), readSize: () => ({ width: 200, height: 200 }) };
    expect(await measureScale(failed, "/fake/probe.png")).toBeNull();
    expect(await measureScale(probeDeps(undefined), "/fake/probe.png")).toBeNull();
    expect(screenRegion({ width: 3024, height: 1964 }, 0)).toBeNull();
  });

  it("rejects a zero or negative probe instead of dividing by it", () => {
    expect(scaleFromProbe({ width: 0, height: 0 })).toBeNull();
    expect(PROBE_REGION).toEqual({ x: 0, y: 0, width: 100, height: 100 });
  });
});
