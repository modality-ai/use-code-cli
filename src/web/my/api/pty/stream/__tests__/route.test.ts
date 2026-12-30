import { describe, expect, it } from "bun:test";
import { TimerMockManager } from "modality-bun-kit";
import { SSE_ROTATE_COMMENT } from "../../../../../../config/constants";
import type { JobStreamEvent, JobStreamSubscription } from "../../../../../../lib/pty";
import { streamJob, type StreamDeps } from "../route";
import { named } from "../../../../../../lib/__tests__/named-cases";

const CONTROL_PATH = "/tmp/pty-control/pty-1-1.sock";

/** A deps stub whose subscription hands back a controllable event emitter. */
function deps(over: Partial<StreamDeps> = {}) {
  const calls: { controlPath: string; cursor: number }[] = [];
  let emit: (event: JobStreamEvent) => void = () => {};
  let closed = 0;
  const subscribeJobStream = (
    controlPath: string,
    cursor: number,
    onEvent: (event: JobStreamEvent) => void,
  ): JobStreamSubscription => {
    calls.push({ controlPath, cursor });
    emit = onEvent;
    return { close: () => { closed++; } };
  };
  return {
    calls,
    get closedCount() { return closed; },
    emit: (event: JobStreamEvent) => emit(event),
    deps: {
      getControlTarget: async () => ({ pid: 42, controlPath: CONTROL_PATH, reachable: true }),
      subscribeJobStream,
      ...over,
    } as StreamDeps,
  };
}

const get = (query: string, signal?: AbortSignal) =>
  new Request(`http://localhost/my/api/pty/stream${query}`, { signal });

/** Read SSE frames from a Response until `wanted` data frames arrive. */
async function readFrames(res: Response, wanted: number): Promise<string[]> {
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  const frames: string[] = [];
  let buffer = "";
  while (frames.length < wanted) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += dec.decode(value, { stream: true });
    let end = buffer.indexOf("\n\n");
    while (end >= 0) {
      const frame = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      if (frame.includes("data:")) frames.push(frame);
      end = buffer.indexOf("\n\n");
    }
  }
  reader.cancel().catch(() => {});
  return frames;
}

const frame = (cursor: number, text: string, reset = false): JobStreamEvent => ({
  kind: "frame",
  frame: { cursor, data: new TextEncoder().encode(text), reset },
});

describe("GET /my/api/pty/stream", () => {
  it("rejects a missing jobId, a cursor that is not plain decimal and an unknown job", async () => {
    await named("rejects a missing jobId and an invalid cursor", async () => {
      const missing = await streamJob(get(""), deps().deps);
      expect(missing.status).toBe(400);
      // Number() would accept the last four; the cursor must be plain decimal.
      for (const cursor of ["-1", "1.5", "abc", "%207%20", "0x10", "1e3", "+5"]) {
        const bad = await streamJob(get(`?jobId=j1&cursor=${cursor}`), deps().deps);
        expect(bad.status).toBe(400);
        expect((await bad.json()).error).toContain("cursor");
      }
    });
    await named("returns 404 when the job has no control target", async () => {
      const d = deps({ getControlTarget: async () => undefined });
      const res = await streamJob(get("?jobId=j1"), d.deps);
      expect(res.status).toBe(404);
      expect((await res.json()).success).toBe(false);
    });
  });

  it("ends the stream at its maximum lifetime with a rotate notice", async () => {
    // The web tree must not use jest fake timers: the build graph scans this
    // tree for hook-shaped calls (see hooksOutsideGraph) and "jest.useFake"
    // matches /use[A-Z]\w*\s*[<(]/. TimerMockManager replaces setTimeout
    // with a mock that fires on the next microtask instead.
    const timers = new TimerMockManager();
    timers.setup(true);
    try {
      const d = deps();
      const res = await streamJob(get("?jobId=j1"), d.deps);
      const reader = res.body!.getReader();
      const dec = new TextDecoder();
      const readAll = async () => {
        let text = "";
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          text += dec.decode(value, { stream: true });
        }
        return text;
      };
      const reading = readAll();
      // Let the lifetime timer register, then let its mocked callback run.
      await new Promise((resolve) => queueMicrotask(resolve));
      const text = await reading;
      // The hand-off is announced and the job-side subscription is released.
      expect(text.trimEnd().endsWith(SSE_ROTATE_COMMENT)).toBe(true);
      expect(text).toContain(`${SSE_ROTATE_COMMENT}\n\n`);
      expect(d.closedCount).toBe(1);
    } finally {
      timers.restore();
    }
  });

  it("streams frames as SSE and honors the requested cursor", async () => {
    const d = deps();
    const res = await streamJob(get("?jobId=j1&cursor=7"), d.deps);
    expect(res.headers.get("Content-Type")).toBe("text/event-stream");
    expect(res.headers.get("Cache-Control")).toBe("no-cache");
    expect(res.headers.get("Connection")).toBe("keep-alive");
    // The helper is handed the resolved socket and the caller's cursor.
    expect(d.calls).toEqual([{ controlPath: CONTROL_PATH, cursor: 7 }]);

    const pending = readFrames(res, 2);
    d.emit(frame(10, "hi", true));
    d.emit(frame(14, "there"));
    const frames = await pending;

    expect(frames[0]).toContain("event: frame");
    expect(JSON.parse(frames[0]!.split("data: ")[1]!)).toEqual({
      cursor: 10,
      data: Buffer.from("hi").toString("base64"),
      reset: true,
    });
    expect(JSON.parse(frames[1]!.split("data: ")[1]!)).toEqual({
      cursor: 14,
      data: Buffer.from("there").toString("base64"),
      reset: false,
    });
  });

  it("subscribes through the job's own control socket, from 0 when no cursor is given", async () => {
    await named("streams a job owned by a detached host through its control socket", async () => {
      // The web process has no local job; the target comes from the journal.
      const d = deps({
        getControlTarget: async (jobId) => {
          expect(jobId).toBe("pty-host-1");
          return { pid: 4242, controlPath: "/tmp/pty-control/pty-host-1.sock", reachable: true };
        },
      });
      const res = await streamJob(get("?jobId=pty-host-1&cursor=3"), d.deps);
      expect(res.status).toBe(200);
      expect(d.calls).toEqual([{ controlPath: "/tmp/pty-control/pty-host-1.sock", cursor: 3 }]);
      res.body!.cancel().catch(() => {});
    });
    await named("defaults the cursor to 0 when absent", async () => {
      const d = deps();
      const res = await streamJob(get("?jobId=j1"), d.deps);
      expect(d.calls[0]?.cursor).toBe(0);
      res.body!.cancel().catch(() => {});
    });
  });

  it("an error ends the stream and closes the subscription, whenever it arrives", async () => {
    await named("forwards an error event and closes the stream", async () => {
      const d = deps();
      const res = await streamJob(get("?jobId=j1"), d.deps);
      const pending = readFrames(res, 1);
      d.emit({ kind: "error", message: "boom", statusCode: 500 });
      const [frameText] = await pending;
      expect(frameText).toContain("event: error");
      expect(JSON.parse(frameText!.split("data: ")[1]!)).toEqual({
        error: "boom",
        statusCode: 500,
      });
      // Cleanup closes the subscription after a terminal event.
      expect(d.closedCount).toBe(1);
    });
    await named("closes the subscription when a terminal event arrives during subscribe", async () => {
      // The real helper emits synchronously on some failures, before the route
      // has stored the handle; the socket must still be closed, not leaked.
      let closed = 0;
      const d = deps({
        subscribeJobStream: (_path, _cursor, onEvent) => {
          onEvent({ kind: "error", message: "sync boom", statusCode: 500 });
          return { close: () => { closed++; } };
        },
      });
      const res = await streamJob(get("?jobId=j1"), d.deps);
      const frames = await readFrames(res, 1);
      expect(frames[0]).toContain("sync boom");
      expect(closed).toBe(1);
    });
    await named("reports a throwing subscribe as an error frame and ends the stream", async () => {
      const d = deps({
        subscribeJobStream: () => {
          throw new Error("socket gone");
        },
      });
      const res = await streamJob(get("?jobId=j1"), d.deps);
      const reader = res.body!.getReader();
      const dec = new TextDecoder();
      let text = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        text += dec.decode(value, { stream: true });
      }
      // The stream reaches `done`, so cleanup ran and the heartbeat is cleared.
      expect(text).toContain("event: error");
      expect(text).toContain("socket gone");
    });
  });

  it("an abort unsubscribes; an already aborted request never subscribes", async () => {
    await named("unsubscribes when the request aborts", async () => {
      const d = deps();
      const ac = new AbortController();
      const res = await streamJob(get("?jobId=j1", ac.signal), d.deps);
      // Consume one read so the stream is live before aborting.
      const reader = res.body!.getReader();
      ac.abort();
      await reader.cancel().catch(() => {});
      expect(d.closedCount).toBe(1);
    });
    await named("never subscribes when the request is already aborted", async () => {
      const d = deps();
      const ac = new AbortController();
      ac.abort();
      await streamJob(get("?jobId=j1", ac.signal), d.deps);
      expect(d.calls).toHaveLength(0);
    });
  });

  it("POST alias delegates to the same handler", async () => {
    const { POST } = await import("../route");
    // No such job exists, so the alias must fail exactly like GET would:
    // same validation, same 404 status.
    const res = await POST(
      new Request("http://localhost/my/api/pty/stream?jobId=missing-job", { method: "POST" }),
    );
    expect(res.status).toBe(404);
    expect((await res.json()).success).toBe(false);
  });
});
