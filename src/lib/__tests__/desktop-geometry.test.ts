import { describe, expect, it } from "bun:test";
import {
  measureScale,
  PROBE_REGION,
  profilerScale,
  reconcileScale,
  scaleFromProbe,
  screenRegion,
  type ProbeDeps,
} from "../desktop-geometry";
import { named } from "./named-cases";

/** `system_profiler SPDisplaysDataType -json` with one external (1x) and one main (2x) display. */
const PROFILE = JSON.stringify({
  SPDisplaysDataType: [
    {
      _name: "Apple M4 Pro",
      spdisplays_ndrvs: [
        { _name: "External", _spdisplays_pixels: "1920 x 1080", _spdisplays_resolution: "1920 x 1080 @ 60.00Hz" },
        { _name: "Color LCD", _spdisplays_pixels: "3024 x 1964", _spdisplays_resolution: "1512 x 982 @ 120.00Hz", spdisplays_main: "spdisplays_yes" },
      ],
    },
  ],
});

const probeDeps = (size: { width: number; height: number } | undefined): ProbeDeps => ({
  capture: async () => ({ success: true, path: "/fake/probe.png" }),
  readSize: () => size,
});

describe("desktop-geometry", () => {
  it("the scale is the probe's pixels per point, and the screen divides by it", async () => {
    await named("scale=1 (non-Retina): the probe is 100x100 px and the screen maps 1:1", async () => {
      const scale = await measureScale(probeDeps({ width: 100, height: 100 }), "/fake/probe.png");
      expect(scale).toBe(1);
      expect(screenRegion({ width: 1512, height: 982 }, scale!)).toEqual({ x: 0, y: 0, width: 1512, height: 982 });
    });
    await named("scale=2 (Retina): the probe is 200x200 px and the screen halves", async () => {
      const scale = await measureScale(probeDeps({ width: 200, height: 200 }), "/fake/probe.png");
      expect(scale).toBe(2);
      expect(screenRegion({ width: 3024, height: 1964 }, scale!)).toEqual({ x: 0, y: 0, width: 1512, height: 982 });
    });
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

  it("reads the main display's scale from system_profiler, null when unreadable", () => {
    expect(profilerScale(PROFILE)).toBe(2);
    expect(profilerScale("not json")).toBeNull();
    expect(profilerScale(JSON.stringify({ SPDisplaysDataType: [{ spdisplays_ndrvs: [{ _spdisplays_pixels: "100 x 100" }] }] }))).toBeNull();
  });

  it("the probe wins over system_profiler, and both readings are recorded", () => {
    expect(reconcileScale(2, 1)).toEqual({ scale: 2, probe: 2, profiler: 1, agree: false });
    expect(reconcileScale(2, 2)).toEqual({ scale: 2, probe: 2, profiler: 2, agree: true });
    // A failed probe stays null: the profiler is a cross-check, never a fallback.
    expect(reconcileScale(null, 2)).toEqual({ scale: null, probe: null, profiler: 2, agree: true });
    expect(reconcileScale(1, null).scale).toBe(1);
  });
});
