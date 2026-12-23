import { describe, expect, it } from "bun:test";
import type { ProcessRunner } from "../../../../../../../lib/desktop-capture";
import { streamDesktop, type DesktopStreamDeps } from "../route";

/** A solid 24-bit BMP (BI_RGB); the gate only needs its luma. */
function solidBmp(value: number, width = 32, height = 20): Uint8Array {
  const stride = Math.ceil((width * 3) / 4) * 4;
  const b = Buffer.alloc(54 + stride * height, value);
  b.fill(0, 0, 54);
  b.write("BM", 0, "ascii");
  b.writeUInt32LE(54, 10);
  b.writeUInt32LE(40, 14);
  b.writeInt32LE(width, 18);
  b.writeInt32LE(height, 22);
  b.writeUInt16LE(24, 28);
  return b;
}

const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xd9]);

/**
 * Fake screen: each sample reads the next gate BMP from `screens` (the last one
 * repeats), the clock advances `stepMs` per sample, and no process is spawned.
 */
function fakeDeps(screens: number[], opts: { stepMs?: number; run?: ProcessRunner; platform?: string } = {}) {
  const commands: string[][] = [];
  const removed: string[] = [];
  let samples = 0;
  let clock = 0;
  const deps: DesktopStreamDeps = {
    platform: () => opts.platform ?? "darwin",
    makeTempDir: () => "/fake/see-desktop-1",
    removeDir: (dir) => { removed.push(dir); },
    run: opts.run ?? (async (cmd) => {
      commands.push(cmd);
      return { exitCode: 0, stderr: "" };
    }),
    readFile: async (path) => {
      if (path.endsWith(".jpeg")) return JPEG;
      const value = screens[Math.min(samples, screens.length - 1)]!;
      samples++;
      return solidBmp(value);
    },
    // The captured PNG is 200x200 px for a 100-point probe: scale 2 (Retina).
    readSize: (path) => (path.endsWith("probe.png") ? { width: 200, height: 200 } : path.endsWith(".jpeg") ? { width: 1280, height: 800 } : { width: 3024, height: 1964 }),
    now: () => (clock += opts.stepMs ?? 400),
    intervalMs: 1,
  };
  return { deps, commands, removed, get samples() { return samples; } };
}

const request = (query = "", signal?: AbortSignal) => new Request(`http://localhost/my/api/see/desktop/stream${query}`, { signal });

type Event = { event: string; data: any };

/** Read SSE events until `wanted` arrive or the stream ends. */
async function readEvents(res: Response, wanted: number): Promise<{ events: Event[]; ended: boolean }> {
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  const events: Event[] = [];
  let buffer = "";
  let ended = false;
  while (events.length < wanted) {
    const { value, done } = await reader.read();
    if (done) {
      ended = true;
      break;
    }
    buffer += dec.decode(value, { stream: true });
    let end = buffer.indexOf("\n\n");
    while (end >= 0 && events.length < wanted) {
      const block = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      const event = /^event: (.*)$/m.exec(block)?.[1];
      const data = /^data: (.*)$/m.exec(block)?.[1];
      if (event && data) events.push({ event, data: JSON.parse(data) });
      end = buffer.indexOf("\n\n");
    }
  }
  if (!ended) await reader.cancel().catch(() => {});
  return { events, ended };
}

describe("GET /my/api/see/desktop/stream", () => {
  it("sends the first sample as a frame, a heartbeat after ~1 s unchanged, then the next change", async () => {
    // 400 ms per sample: t=400 frame, 800 skip, 1200 skip, 1600 heartbeat (1200 ms quiet), 2000 changed.
    const fake = fakeDeps([0, 0, 0, 0, 200]);
    const res = await streamDesktop(request(), fake.deps);
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    const { events } = await readEvents(res, 3);
    expect(events.map((e) => e.event)).toEqual(["frame", "heartbeat", "frame"]);
    // The probe is 100 points wide and 200 px: scale 2, so the 3024x1964 screen is 1512x982 points.
    expect(events[0]!.data).toEqual({
      seq: 1, ts: 400, mime: "image/jpeg", data: Buffer.from(JPEG).toString("base64"),
      region: { x: 0, y: 0, width: 1512, height: 982 }, pixels: { w: 1280, h: 800 },
    });
    // A heartbeat repeats the last frame's geometry, so the mapping survives it.
    expect(events[1]!.data).toEqual({ seq: 1, ts: 1600, region: { x: 0, y: 0, width: 1512, height: 982 }, pixels: { w: 1280, h: 800 } });
    expect(events[2]!.data).toMatchObject({ seq: 2, ts: 2000 });
    // JPEG is encoded only for frames: 1 probe + 5 captures, 5 gate BMPs, 2 JPEGs.
    // caffeinate is the pre-capture wake, not a capture itself.
    const tools = fake.commands.filter((c) => c[0] !== "/usr/bin/caffeinate").map((c) => (c[0] === "/usr/bin/sips" ? (c.includes("bmp") ? "bmp" : "jpeg") : "capture"));
    expect(tools.filter((t) => t === "capture")).toHaveLength(6);
    expect(tools.filter((t) => t === "jpeg")).toHaveLength(2);
  });

  it("passes ?region to screencapture -R and echoes it as the frame's region", async () => {
    const fake = fakeDeps([0]);
    const { events } = await readEvents(await streamDesktop(request("?region=10,20,300,200"), fake.deps), 1);
    // The probe comes first (0,0,100,100), then the requested region.
    const shots = fake.commands.filter((c) => c[0]!.endsWith("screencapture"));
    expect(shots[0]).toContain("-R");
    expect(shots[0]).toContain("0,0,100,100");
    expect(shots[1]).toContain("-R");
    expect(shots[1]).toContain("10,20,300,200");
    expect(events[0]!.data.region).toEqual({ x: 10, y: 20, width: 300, height: 200 });
    expect(events[0]!.data.pixels).toEqual({ w: 1280, h: 800 });
  });

  it("a failed probe leaves region null but keeps pixels, so no client can guess a scale", async () => {
    const fake = fakeDeps([0]);
    fake.deps.readSize = (path) => (path.endsWith("probe.png") ? undefined : { width: 1280, height: 800 });
    const { events } = await readEvents(await streamDesktop(request(), fake.deps), 1);
    expect(events[0]!.data.region).toBeNull();
    expect(events[0]!.data.pixels).toEqual({ w: 1280, h: 800 });
  });

  it("a failed capture is one error event, the end of the stream, and the temp dir is removed", async () => {
    const fake = fakeDeps([0], { run: async () => ({ exitCode: 1, stderr: "could not create image from display" }) });
    const { events, ended } = await readEvents(await streamDesktop(request(), fake.deps), 5);
    expect(events).toHaveLength(1);
    expect(events[0]!.event).toBe("error");
    expect(events[0]!.data.error).toContain("Screen Recording");
    expect(ended).toBe(true);
    expect(fake.removed).toEqual(["/fake/see-desktop-1"]);
  });

  it("an abort stops sampling and removes the temp dir", async () => {
    const fake = fakeDeps([0]);
    const abort = new AbortController();
    const res = await streamDesktop(request("", abort.signal), fake.deps);
    // Read the first chunk without cancelling, so only the abort can stop the stream.
    await res.body!.getReader().read();
    expect(fake.removed).toEqual([]);
    abort.abort();
    const after = fake.samples;
    await Bun.sleep(20);
    expect(fake.samples - after).toBeLessThanOrEqual(1); // at most the one already in flight
    expect(fake.removed).toEqual(["/fake/see-desktop-1"]);
  });

  it("trusts the probe when system_profiler disagrees, and records both", async () => {
    const fake = fakeDeps([0]);
    const warnings: string[] = [];
    // system_profiler claims 1x; the probe measured 2x (200 px for 100 points).
    fake.deps.displayProfile = async () =>
      JSON.stringify({ SPDisplaysDataType: [{ spdisplays_ndrvs: [{ spdisplays_main: "spdisplays_yes", _spdisplays_pixels: "1512 x 982", _spdisplays_resolution: "1512 x 982 @ 60.00Hz" }] }] });
    fake.deps.warn = (message) => warnings.push(message);
    const { events } = await readEvents(await streamDesktop(request(), fake.deps), 1);
    expect(events[0]!.data.region).toEqual({ x: 0, y: 0, width: 1512, height: 982 });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("probe scale 2");
    expect(warnings[0]).toContain("system_profiler 1");
  });

  it("a probe that throws still starts sampling instead of hanging the stream", async () => {
    const fake = fakeDeps([0]);
    const readSize = fake.deps.readSize;
    fake.deps.readSize = (path) => {
      if (path.endsWith("probe.png")) throw new Error("unreadable probe");
      return readSize(path);
    };
    const { events } = await readEvents(await streamDesktop(request(), fake.deps), 1);
    expect(events[0]!.event).toBe("frame");
    expect(events[0]!.data.region).toBeNull();
  });

  describe("?display=N", () => {
    const flag = (cmd: string[], name: string) => (cmd.includes(name) ? cmd[cmd.indexOf(name) + 1] : undefined);
    const shots = (commands: string[][]) => commands.filter((c) => c[0]!.endsWith("screencapture"));

    it("captures one display with -D N; the probe sits at that display's origin", async () => {
      const fake = fakeDeps([0]);
      fake.deps.displayOrigin = async (n) => (n === 2 ? { x: 1512, y: -200 } : null);
      const { events } = await readEvents(await streamDesktop(request("?display=2"), fake.deps), 1);
      const [probe, frame] = shots(fake.commands);
      expect(flag(probe!, "-R")).toBe("1512,-200,100,100");
      expect(flag(probe!, "-D")).toBeUndefined();
      expect(flag(frame!, "-D")).toBe("2");
      expect(flag(frame!, "-R")).toBeUndefined();
      // Display-relative geometry: the client's drag maps onto this display alone.
      expect(events[0]!.data.region).toEqual({ x: 0, y: 0, width: 1512, height: 982 });
    });

    it("display + region: -R is the region offset by the display's global origin", async () => {
      const fake = fakeDeps([0]);
      fake.deps.displayOrigin = async () => ({ x: 1512, y: 40 });
      const { events } = await readEvents(await streamDesktop(request("?display=2&region=10,20,300,200"), fake.deps), 1);
      const frame = shots(fake.commands)[1]!;
      expect(flag(frame, "-R")).toBe("1522,60,300,200");
      expect(flag(frame, "-D")).toBeUndefined();
      // The frame echoes the region the client sent (display-relative).
      expect(events[0]!.data.region).toEqual({ x: 10, y: 20, width: 300, height: 200 });
    });

    it("display 1 at origin (0,0): -R is the region unchanged (no double offset), no -D", async () => {
      const fake = fakeDeps([0]);
      fake.deps.displayOrigin = async () => ({ x: 0, y: 0 });
      const { events } = await readEvents(await streamDesktop(request("?display=1&region=10,20,300,200"), fake.deps), 1);
      const [probe, frame] = shots(fake.commands);
      expect(flag(probe!, "-R")).toBe("0,0,100,100");
      expect(flag(frame!, "-R")).toBe("10,20,300,200");
      expect(frame).not.toContain("-D");
      expect(events[0]!.data.region).toEqual({ x: 10, y: 20, width: 300, height: 200 });
    });

    it("unknown origin: a region is a 400 (never a silent 0,0); the whole display still streams without a region", async () => {
      const fake = fakeDeps([0]);
      fake.deps.displayOrigin = async () => null;
      const res = await streamDesktop(request("?display=2&region=10,20,300,200"), fake.deps);
      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe("Region selection is unavailable on screen 2: its position on the desktop could not be read.");
      expect(fake.commands).toEqual([]);
      const ok = fakeDeps([0]);
      ok.deps.displayOrigin = async () => { throw new Error("osascript gone"); };
      const { events } = await readEvents(await streamDesktop(request("?display=2"), ok.deps), 1);
      expect(events[0]!.event).toBe("frame");
      expect(events[0]!.data.region).toBeNull();
      // No probe at a guessed origin: the only capture is the -D frame.
      expect(shots(ok.commands).map((c) => flag(c, "-D"))).toEqual(["2"]);
    });

    it("no ?display= is the main display (-D 1), never every display merged", async () => {
      const fake = fakeDeps([0]);
      await readEvents(await streamDesktop(request(), fake.deps), 1);
      const frames = shots(fake.commands).filter((c) => !c.includes("-R"));
      expect(frames.length).toBeGreaterThan(0);
      for (const c of frames) expect(c.slice(c.indexOf("-D"), c.indexOf("-D") + 2)).toEqual(["-D", "1"]);
    });

    it("rejects a bad display with 400 before any capture", async () => {
      for (const bad of ["0", "-1", "1.5", "abc", "", "2x", "99999999999999999999"]) {
        const fake = fakeDeps([0]);
        const res = await streamDesktop(request(`?display=${encodeURIComponent(bad)}`), fake.deps);
        expect([bad, res.status]).toEqual([bad, 400]);
        expect(fake.commands).toEqual([]);
      }
    });
  });

  it("rejects a bad region with 400 and other platforms with 501", async () => {
    const bad = await streamDesktop(request("?region=0,0,0,10"), fakeDeps([0]).deps);
    expect(bad.status).toBe(400);
    const linux = await streamDesktop(request(), fakeDeps([0], { platform: "linux" }).deps);
    expect(linux.status).toBe(501);
  });
});
