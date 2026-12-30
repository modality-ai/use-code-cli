import { describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import {
  createCursorTracker,
  createInputCoalescer,
  createResizeReporter,
  streamError,
  TERMINAL_PATHS,
  terminalStreamUrl,
} from "../terminal-transport";
import { named } from "../../../../lib/__tests__/named-cases";

const b64 = (text: string) => Buffer.from(text, "utf-8").toString("base64");

describe("terminal cursor tracking", () => {
  it("the cursor follows valid frames, resumes from a given one and passes a reset through", async () => {
    await named("decodes a frame and advances the cursor", async () => {
      const tracker = createCursorTracker(0);
      const frame = tracker.apply({ cursor: 7, data: b64("hello\r\n") });
      expect(frame.data).toBe("hello\r\n");
      expect(frame.reset).toBe(false);
      expect(frame.cursor).toBe(7);
      expect(tracker.value).toBe(7);
    });
    await named("keeps the last cursor when a frame has none or is malformed", async () => {
      const tracker = createCursorTracker(0);
      tracker.apply({ cursor: 5, data: b64("a") });
      tracker.apply({ data: b64("b") });
      tracker.apply({ cursor: -1, data: b64("c") });
      tracker.apply({ cursor: Number.NaN, data: b64("d") });
      expect(tracker.value).toBe(5);
    });
    await named("passes reset frames through as a full redraw", async () => {
      const tracker = createCursorTracker(9);
      const frame = tracker.apply({ cursor: 2, data: b64("redraw"), reset: true });
      expect(frame).toEqual({ cursor: 2, data: "redraw", reset: true });
      expect(tracker.value).toBe(2);
    });
    await named("starts from a given cursor so a page reload can resume", async () => {
      expect(createCursorTracker(42).value).toBe(42);
    });
  });

  it("decodes UTF-8, also split over two frames, and tolerates bad base64", async () => {
    await named("joins a UTF-8 character split across two frames", async () => {
      const tracker = createCursorTracker(0);
      const bytes = Buffer.from("✓", "utf-8");
      const first = tracker.apply({ cursor: 1, data: bytes.subarray(0, 1).toString("base64") });
      const second = tracker.apply({ cursor: 3, data: bytes.subarray(1).toString("base64") });
      expect(first.data + second.data).toBe("✓");
    });
    await named("drops a partial character pending before a reset frame", async () => {
      const tracker = createCursorTracker(0);
      tracker.apply({ cursor: 1, data: Buffer.from("✓", "utf-8").subarray(0, 1).toString("base64") });
      expect(tracker.apply({ cursor: 5, data: b64("ok"), reset: true }).data).toBe("ok");
    });
    await named("decodes UTF-8 bytes and tolerates empty or invalid base64", async () => {
      const decode = (data: string | undefined) => createCursorTracker(0).apply({ data }).data;
      expect(decode(b64("é ✓"))).toBe("é ✓");
      expect(decode(undefined)).toBe("");
      expect(decode("")).toBe("");
      expect(decode("!!!")).toBe("");
    });
  });

  it("recognizes a stream error payload and ignores frames", () => {
    expect(streamError({ error: "PTY stream unsupported", statusCode: 501 })).toBe(
      "PTY stream unsupported",
    );
    expect(streamError({ cursor: 1, data: b64("x") })).toBeNull();
    expect(streamError(null)).toBeNull();
  });
});

describe("terminal input coalescing", () => {
  it("sends one chunk per frame; flushNow sends at once, dispose drops", async () => {
    await named("sends one chunk per animation frame, not one per keystroke", async () => {
      const sent: string[] = [];
      const frameQueue: Array<() => void> = [];
      const c = createInputCoalescer(
        (data) => sent.push(data),
        (cb) => frameQueue.push(cb),
        () => {},
      );
      c.push("a");
      c.push("b");
      c.push("c");
      expect(sent).toEqual([]);
      expect(frameQueue).toHaveLength(1);
      frameQueue[0]!();
      expect(sent).toEqual(["abc"]);
      // The next keystroke schedules a new frame.
      c.push("d");
      expect(frameQueue).toHaveLength(2);
    });
    await named("flushNow sends the buffer immediately and cancels the frame", async () => {
      const sent: string[] = [];
      const cancelled: number[] = [];
      let id = 0;
      const c = createInputCoalescer(
        (data) => sent.push(data),
        () => ++id,
        (i) => cancelled.push(i),
      );
      c.push("paste");
      c.flushNow();
      expect(sent).toEqual(["paste"]);
      expect(cancelled).toEqual([1]);
      // Nothing left to drain.
      c.flushNow();
      expect(sent).toEqual(["paste"]);
    });
    await named("dispose drops the buffer", async () => {
      const sent: string[] = [];
      const c = createInputCoalescer(
        (data) => sent.push(data),
        () => 1,
        () => {},
      );
      c.push("x");
      c.dispose();
      expect(sent).toEqual([]);
    });
  });
});

describe("terminal resize reporting", () => {
  it("posts only real geometry changes, floored, never empty", async () => {
    await named("posts only real geometry changes", async () => {
      const sent: Array<[number, number]> = [];
      const report = createResizeReporter((cols, rows) => sent.push([cols, rows]));
      expect(report(80, 24)).toBe(true);
      expect(report(80, 24)).toBe(false);
      expect(report(81, 24)).toBe(true);
      expect(sent).toEqual([
        [80, 24],
        [81, 24],
      ]);
    });
    await named("ignores empty geometry", async () => {
      const sent: Array<[number, number]> = [];
      const report = createResizeReporter((cols, rows) => sent.push([cols, rows]));
      expect(report(0, 24)).toBe(false);
      expect(report(80, 0)).toBe(false);
      expect(sent).toEqual([]);
    });
    await named("floors fractional geometry", async () => {
      const sent: Array<[number, number]> = [];
      createResizeReporter((cols, rows) => sent.push([cols, rows]))(80.7, 24.2);
      expect(sent).toEqual([[80, 24]]);
    });
  });
});

/**
 * The terminal shipped calling /api/pty/* while the routes mount under
 * /my/api/pty/*, so every request 404'd and the page looked silently dead.
 * Tie each path to the route file that actually serves it.
 */
describe("terminal API paths", () => {
  it("points every endpoint at a route that exists on disk", () => {
    // terminal/__tests__ -> web/, then the route dirs live under my/api/pty.
    const webRoot = new URL("../../..", import.meta.url).pathname;
    for (const [name, path] of Object.entries(TERMINAL_PATHS)) {
      expect(path.startsWith("/my/api/")).toBe(true);
      const routeFile = `${webRoot}${path.replace("/my/api", "my/api")}/route.ts`;
      expect({ name, exists: existsSync(routeFile) }).toEqual({ name, exists: true });
    }
  });

  it("builds a stream URL that resumes from the given cursor", () => {
    expect(terminalStreamUrl("pty-1-2", 0)).toBe(
      "/my/api/pty/stream?jobId=pty-1-2&cursor=0",
    );
    expect(terminalStreamUrl("a b/c", 42)).toBe(
      "/my/api/pty/stream?jobId=a%20b%2Fc&cursor=42",
    );
  });
});
