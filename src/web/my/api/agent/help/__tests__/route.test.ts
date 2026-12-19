import { describe, expect, it } from "bun:test";
import { agentHelp } from "../route";

const post = (body: unknown) =>
  new Request("http://localhost/my/api/agent/help", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

describe("POST /my/api/agent/help", () => {
  it("runs the bin with --help and returns its output", async () => {
    const seen: string[] = [];
    const res = await agentHelp(post({ bin: "/opt/bin/claude" }), {
      runHelp: async (bin) => {
        seen.push(bin);
        return { code: 0, output: "Usage: claude [options] [prompt]", timedOut: false };
      },
    });
    expect(seen).toEqual(["/opt/bin/claude"]);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, code: 0, output: "Usage: claude [options] [prompt]" });
  });

  it("passes a quoted path through; the runner unquotes it", async () => {
    const seen: string[] = [];
    await agentHelp(post({ bin: "'/w/my tools/claude'" }), {
      runHelp: async (bin) => {
        seen.push(bin);
        return { code: 0, output: "", timedOut: false };
      },
    });
    expect(seen).toEqual(["'/w/my tools/claude'"]);
  });

  it("reports a bin the shell could not find as a 400, not a success", async () => {
    const res = await agentHelp(post({ bin: "nope" }), {
      runHelp: async () => ({ code: 127, output: "bash: nope: command not found", timedOut: false }),
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("not found");
  });

  it("requires a bin", async () => {
    const res = await agentHelp(post({}), { runHelp: async () => ({ code: 0, output: "", timedOut: false }) });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("missing bin");
  });

  it("rejects a bin carrying extra arguments without running it", async () => {
    let ran = false;
    const res = await agentHelp(post({ bin: "claude --dangerously-skip-permissions" }), {
      runHelp: async () => {
        ran = true;
        return { code: 0, output: "", timedOut: false };
      },
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("binary alone");
    expect(ran).toBe(false);
  });

  it("reports a spawn failure as a 500 with its message", async () => {
    const res = await agentHelp(post({ bin: "/missing/claude" }), {
      runHelp: async () => {
        throw new Error("spawn /missing/claude ENOENT");
      },
    });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ success: false, error: "spawn /missing/claude ENOENT" });
  });
});
