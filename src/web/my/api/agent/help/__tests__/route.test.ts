import { describe, expect, it } from "bun:test";
import { agentHelp } from "../route";
import { named } from "../../../../../../lib/__tests__/named-cases";

const post = (body: unknown) =>
  new Request("http://localhost/my/api/agent/help", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

describe("POST /my/api/agent/help", () => {
  it("runs the bin with --help, a quoted path as given, and returns its output", async () => {
    for (const bin of ["/opt/bin/claude", "'/w/my tools/claude'"]) await named(bin, async () => {
      const seen: string[] = [];
      const res = await agentHelp(post({ bin }), {
        runHelp: async (b) => {
          seen.push(b);
          return { code: 0, output: "Usage: claude [options] [prompt]", timedOut: false };
        },
      });
      expect(seen).toEqual([bin]);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ success: true, code: 0, output: "Usage: claude [options] [prompt]" });
    });
  });

  it("a bin the shell cannot find is 400, a spawn failure 500, both with the reason", async () => {
    await named("reports a bin the shell could not find as a 400, not a success", async () => {
      const res = await agentHelp(post({ bin: "nope" }), {
        runHelp: async () => ({ code: 127, output: "bash: nope: command not found", timedOut: false }),
      });
      expect(res.status).toBe(400);
      expect((await res.json()).error).toContain("not found");
    });
    await named("reports a spawn failure as a 500 with its message", async () => {
      const res = await agentHelp(post({ bin: "/missing/claude" }), {
        runHelp: async () => {
          throw new Error("spawn /missing/claude ENOENT");
        },
      });
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ success: false, error: "spawn /missing/claude ENOENT" });
    });
  });

  it("requires a bin alone: one with extra arguments is never run", async () => {
    await named("requires a bin", async () => {
      const res = await agentHelp(post({}), { runHelp: async () => ({ code: 0, output: "", timedOut: false }) });
      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe("missing bin");
    });
    await named("rejects a bin carrying extra arguments without running it", async () => {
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
  });
});
