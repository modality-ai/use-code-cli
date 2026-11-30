import { bunMockModule, clearAllMocks } from "modality-bun-kit";
import { afterAll, describe, expect, it } from "bun:test";

const tunnelAbs = new URL("../../../../../lib/tunnel.ts", import.meta.url).pathname;

const session = {
  id: "stream-test",
  output: ["chunk-one\n"],
  done: false,
  exitCode: null as number | null,
  listeners: new Set<(chunk: string) => void>(),
  proc: { pid: 1, exitCode: null as number | null, kill: () => {} },
};

const resetTunnel = await bunMockModule(
  tunnelAbs,
  () => ({
    getSession: (id: string) => (id === session.id ? session : undefined),
  }),
  import.meta.dir,
);
const { GET } = await import("../route");

afterAll(() => {
  resetTunnel();
  clearAllMocks();
});

describe("tunnel stream", () => {
  it("delivers chunks incrementally without content-encoding", async () => {
    const controller = new AbortController();
    const res = await GET(new Request("http://localhost/my/api/tunnel?stream=stream-test", {
      signal: controller.signal,
    }));
    expect(res.headers.get("content-encoding")).toBeNull();
    expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");

    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    const first = await reader.read();
    expect(dec.decode(first.value)).toContain("chunk-one");

    setTimeout(() => {
      for (const listener of session.listeners) listener("chunk-two\n");
      session.done = true;
    }, 25);

    const second = await reader.read();
    expect(dec.decode(second.value)).toContain("chunk-two");
    controller.abort();
  });
});
