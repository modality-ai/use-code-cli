import { afterAll, describe, expect, it } from "bun:test";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sseResponse } from "../../sse";
import { htmlResponse, jsonResponse } from "../gzip";
import { inTurn } from "../../__tests__/named-cases";

const GZIP = { "accept-encoding": "gzip, deflate, br" };
const body = { success: true, data: { entries: Array.from({ length: 200 }, (_, i) => ({ id: i, text: "hello ".repeat(20) })) } };

describe("jsonResponse", () => {
  it("JSON is gzipped only when the client accepts it", () => inTurn({
    "returns plain JSON without Accept-Encoding: gzip": async () => {
      const res = jsonResponse(new Request("http://x/"), body, { status: 404 });
      expect([res.status, res.headers.get("content-encoding"), res.headers.get("vary")]).toEqual([404, null, "accept-encoding"]);
      expect(await res.json()).toEqual(body);
    },
    "gzips to bytes that decode to the identical JSON when the client accepts gzip": async () => {
      const res = jsonResponse(new Request("http://x/", { headers: GZIP }), body, { status: 404 });
      expect([res.status, res.headers.get("content-encoding"), res.headers.get("content-type")]).toEqual([
        404,
        "gzip",
        "application/json;charset=utf-8",
      ]);
      const raw = new Uint8Array(await res.arrayBuffer());
      expect(new TextDecoder().decode(Bun.gunzipSync(raw))).toBe(JSON.stringify(body));
      expect(raw.length).toBeLessThan(JSON.stringify(body).length / 4);
    },
  }));
});

// Each test gets its own transcript dir + server, so the two run concurrently.
describe.concurrent("sseResponse live appends (real HTTP server)", () => {
  const roots: string[] = [];
  afterAll(() => roots.forEach((d) => rmSync(d, { recursive: true, force: true })));

  async function appendLatencyMs(headers: Record<string, string>): Promise<{ encoding: string | null; ms: number }> {
    const dir = mkdtempSync(join(tmpdir(), "sse-gzip-"));
    roots.push(dir);
    const transcript = join(dir, "t.jsonl");
    writeFileSync(transcript, "first\n");
    // No rate cap, a minimal debounce, and a 10 ms poll so macOS fs.watch
    // jitter cannot stall delivery: the tests measure whether a gzip stream
    // flushes each event, not the route's push timing.
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (request) =>
        sseResponse(request, {
          watchDirs: [dir],
          minIntervalMs: 0,
          debounceMs: 5,
          pollIntervalMs: 10,
          payload: () => ({ lines: readFileSync(transcript, "utf8").trim().split("\n") }),
        }),
    });
    const res = await fetch(`http://127.0.0.1:${server.port}/`, { headers });
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    const readUntil = async (needle: string) => {
      while (!text.includes(needle)) {
        const { value, done } = await reader.read();
        if (done) throw new Error(`stream ended before ${needle}`);
        text += decoder.decode(value, { stream: true });
      }
    };
    try {
      await readUntil('"first"');
      const t0 = performance.now();
      appendFileSync(transcript, "second\n");
      await readUntil('"second"');
      return { encoding: res.headers.get("content-encoding"), ms: performance.now() - t0 };
    } finally {
      await reader.cancel();
      server.stop(true);
    }
  }

  it("an appended line arrives in under 1 s, gzipped or plain", () => inTurn({
    "delivers an appended line in under 1s over a gzip stream": async () => {
      const { encoding, ms } = await appendLatencyMs(GZIP);
      expect(encoding).toBe("gzip");
      expect(ms).toBeLessThan(1000);
    },
    "delivers an appended line in under 1s over a plain stream": async () => {
      const { encoding, ms } = await appendLatencyMs({ "accept-encoding": "identity" });
      expect(encoding).toBeNull();
      expect(ms).toBeLessThan(1000);
    },
  }));
});

describe("jsonResponse serialization", () => {
  it("serializes the body exactly once on both the plain and gzip paths", () => {
    const original = JSON.stringify;
    let calls = 0;
    JSON.stringify = ((...args: Parameters<typeof JSON.stringify>) => {
      calls++;
      return original(...args);
    }) as typeof JSON.stringify;
    try {
      jsonResponse(new Request("http://x/"), body);
      jsonResponse(new Request("http://x/", { headers: GZIP }), body);
    } finally {
      JSON.stringify = original;
    }
    expect(calls).toBe(2);
  });
});

describe("htmlResponse", () => {
  it("plain returns HTML headers, gzip decodes to the identical HTML", async () => {
    const html = "<!doctype html><html><body>" + "hello ".repeat(200) + "</body></html>";
    const plain = htmlResponse(new Request("http://x/"), html);
    const gz = htmlResponse(new Request("http://x/", { headers: GZIP }), html);
    const raw = new Uint8Array(await gz.arrayBuffer());
    expect([
      plain.headers.get("content-type"),
      plain.headers.get("content-encoding"),
      plain.headers.get("vary"),
      await plain.text(),
      gz.headers.get("content-encoding"),
      gz.headers.get("vary"),
      new TextDecoder().decode(Bun.gunzipSync(raw)),
    ]).toEqual([
      "text/html; charset=UTF-8",
      null,
      "accept-encoding",
      html,
      "gzip",
      "accept-encoding",
      html,
    ]);
  });
});
