import { describe, expect, it, jest } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SSE_MAX_STREAM_MS, SSE_ROTATE_COMMENT } from "../../config/constants";
import { sseResponse } from "../sse";
import { inTurn } from "./named-cases";

describe("sseResponse", () => {
  it("answers with SSE headers, for a plain or async payload", () => inTurn({
    "returns a Response with SSE headers": () => {
      const req = new Request("http://localhost/x");
      const res = sseResponse(req, { payload: () => ({ ok: true }) });
      expect(res).toBeInstanceOf(Response);
      expect(res.headers.get("Content-Type")).toBe("text/event-stream");
      expect(res.headers.get("Cache-Control")).toBe("no-cache");
      expect(res.headers.get("Connection")).toBe("keep-alive");
    },
    "accepts a payload returning a promise": async () => {
      const req = new Request("http://localhost/x");
      const res = sseResponse(req, { payload: async () => ({ n: 42 }) });
      expect(res).toBeInstanceOf(Response);
      // read a bit of the stream to ensure no throw
      const reader = res.body!.getReader();
      const { value } = await reader.read();
      expect(value).toBeDefined();
      reader.cancel();
    },
  }));

  it("closes the stream itself at its maximum lifetime, or once ended() says so", () => inTurn({
    "ends the stream itself once it reaches its maximum lifetime": async () => {
      jest.useFakeTimers();
      try {
        let polls = 0;
        const res = sseResponse(new Request("http://localhost/x"), {
          payload: () => ({ n: ++polls }),
          pollIntervalMs: 1000,
          debounceMs: 5,
        });
        const reader = res.body!.getReader();
        const decoder = new TextDecoder();
        await reader.read();

        jest.advanceTimersByTime(SSE_MAX_STREAM_MS);
        // Drain what the polls queued: the stream ends by itself, and its last
        // frame announces the hand-off so the client reconnects quietly.
        let text = "";
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          text += decoder.decode(value);
        }
        expect(text.trimEnd().endsWith(SSE_ROTATE_COMMENT)).toBe(true);

        const pollsAtEnd = polls;
        jest.advanceTimersByTime(10_000);
        expect(polls).toBe(pollsAtEnd);
      } finally {
        jest.useRealTimers();
      }
    },
    "ended() closes the stream instead of writing that push": async () => {
      jest.useFakeTimers();
      try {
        let payloadCalls = 0;
        let done = false;
        const res = sseResponse(new Request("http://localhost/x"), {
          payload: () => { payloadCalls++; return { n: payloadCalls }; },
          ended: () => done,
          pollIntervalMs: 20,
          debounceMs: 5,
          minIntervalMs: 0,
        });
        const reader = res.body!.getReader();
        const first = await reader.read();
        expect(new TextDecoder().decode(first.value)).toContain('"n":1');
        done = true;
        jest.advanceTimersByTime(30);
        const next = await reader.read();
        // Stream ended (client reconnects); the stale push was never written.
        expect(next.done).toBe(true);
        const calls = payloadCalls;
        jest.advanceTimersByTime(80);
        expect(payloadCalls).toBe(calls);
      } finally {
        jest.useRealTimers();
      }
    },
  }));

  it("tells unchanged() where a push comes from: initial, poll or watch", () => inTurn({
    "passes initial and poll sources to unchanged": async () => {
      jest.useFakeTimers();
      try {
        const sources: string[] = [];
        const ac = new AbortController();
        const res = sseResponse(new Request("http://localhost/x", { signal: ac.signal }), {
          payload: () => ({ ok: true }),
          unchanged: (source) => { sources.push(source ?? "none"); return false; },
          pollIntervalMs: 15,
          debounceMs: 5,
          minIntervalMs: 0,
        });
        const reader = res.body!.getReader();
        await reader.read();
        jest.advanceTimersByTime(80);
        ac.abort();
        reader.cancel();
        expect(sources[0]).toBe("initial");
        expect(sources).toContain("poll");
      } finally {
        jest.useRealTimers();
      }
    },
    "passes the watch source to unchanged": async () => {
      const dir = mkdtempSync(join(tmpdir(), "sse-source-"));
      const sources: string[] = [];
      const ac = new AbortController();
      try {
        const res = sseResponse(new Request("http://localhost/x", { signal: ac.signal }), {
          payload: () => ({ ok: true }),
          unchanged: (source) => { sources.push(source ?? "none"); return false; },
          watchDirs: [dir],
          debounceMs: 1,
        });
        const reader = res.body!.getReader();
        await reader.read();
        // fs.watch delivery latency is unbounded under load and a single event
        // can be missed; keep touching the dir until the watch source lands.
        const deadline = Date.now() + 10_000;
        let touch = 0;
        while (!sources.includes("watch") && Date.now() < deadline) {
          writeFileSync(join(dir, "touch"), String(++touch));
          await new Promise((r) => setTimeout(r, 1));
        }
        ac.abort();
        reader.cancel();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
      expect(sources).toContain("watch");
    },
  }));

  it("an abort or a cancel stops every later push", () => inTurn({
    "cleans up an already-aborted request without pushing": async () => {
      let payloadCalls = 0;
      const ac = new AbortController();
      ac.abort();
      const res = sseResponse(new Request("http://localhost/x", { signal: ac.signal }), {
        payload: () => { payloadCalls++; return { ok: true }; },
        pollIntervalMs: 20,
        debounceMs: 5,
      });
      const reader = res.body!.getReader();
      const first = await reader.read();
      expect(first.done).toBe(true);
      expect(payloadCalls).toBe(0);
      reader.cancel();
    },
    "stops poll pushes after reader.cancel()": async () => {
      jest.useFakeTimers();
      try {
        let payloadCalls = 0;
        const res = sseResponse(new Request("http://localhost/x"), {
          payload: () => { payloadCalls++; return { n: payloadCalls }; },
          pollIntervalMs: 20,
          debounceMs: 5,
          minIntervalMs: 0,
        });
        const reader = res.body!.getReader();
        await reader.read();
        expect(payloadCalls).toBe(1);
        await reader.cancel();
        jest.advanceTimersByTime(80);
        expect(payloadCalls).toBe(1);
      } finally {
        jest.useRealTimers();
      }
    },
    "cleans up on abort so later polls do not push": async () => {
      jest.useFakeTimers();
      try {
        let payloadCalls = 0;
        const ac = new AbortController();
        const res = sseResponse(new Request("http://localhost/x", { signal: ac.signal }), {
          payload: () => { payloadCalls++; return { n: payloadCalls }; },
          pollIntervalMs: 20,
          debounceMs: 5,
          minIntervalMs: 0,
        });
        const reader = res.body!.getReader();
        await reader.read();
        expect(payloadCalls).toBe(1);
        ac.abort();
        jest.advanceTimersByTime(80);
        expect(payloadCalls).toBe(1);
        reader.cancel();
      } finally {
        jest.useRealTimers();
      }
    },
  }));
});
