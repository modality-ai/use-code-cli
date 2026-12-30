import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../../../lib/cli-core";
import { encodeProjectDir } from "../../../lib/sessions";
import { modelCommand } from "../model";
import { named } from "../../../lib/__tests__/named-cases";
import { scopedEnv } from "../../../lib/testing/scoped-env";

const testEnv = scopedEnv();

/** Short socket timings keep the suite quick; the exchange logic is unchanged by them. */
const FAST = { idleMs: 1, settleMs: 1, deadlineMs: 400 };

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function setup() {
  const home = mkdtempSync(join(tmpdir(), "use-code-cli-model-"));
  const sessionsDir = join(home, ".claude", "sessions");
  mkdirSync(sessionsDir, { recursive: true });
  const sleeps: Bun.Subprocess[] = [];
  const servers: Server[] = [];
  cleanups.push(() => {
    for (const p of sleeps) p.kill("SIGKILL");
    for (const s of servers) s.close();
    rmSync(home, { recursive: true, force: true });
  });

  /** A live session; `peerFeatures` decides whether its socket claims control_request. */
  function addSession(name: string, opts: { peerFeatures?: string[]; models?: string[]; answer?: (frame: any) => string | undefined } = {}) {
    const proc = Bun.spawn(["sleep", "30"]);
    sleeps.push(proc);
    const sessionId = `session-${proc.pid}`;
    const cwd = `/w/${name}`;
    const sock = join(home, `${proc.pid}.sock`);
    writeFileSync(
      join(sessionsDir, `${proc.pid}.json`),
      JSON.stringify({
        pid: proc.pid,
        sessionId,
        name,
        cwd,
        status: "idle",
        startedAt: Date.now() - 60_000,
        updatedAt: Date.now(),
        messagingSocketPath: sock,
        peerProtocol: 1,
        ...(opts.peerFeatures ? { peerFeatures: opts.peerFeatures } : {}),
      }),
    );
    writeFileSync(join(sessionsDir, `${proc.pid}.test.key`), JSON.stringify({ peerToken: "tok" }));
    if (opts.models) {
      const dir = join(home, ".claude", "projects", encodeProjectDir(cwd));
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, `${sessionId}.jsonl`),
        opts.models.map((m) => JSON.stringify({ type: "assistant", message: { role: "assistant", model: m } })).join("\n") + "\n",
      );
    }
    if (opts.answer) {
      const server = createServer((conn) => {
        let buffered = "";
        conn.on("data", (chunk) => {
          buffered += chunk.toString();
          for (;;) {
            const nl = buffered.indexOf("\n");
            if (nl < 0) break;
            const line = buffered.slice(0, nl);
            buffered = buffered.slice(nl + 1);
            let parsed: any;
            try { parsed = JSON.parse(line); } catch { continue; }
            const out = opts.answer!(parsed);
            if (out !== undefined) conn.write(out + "\n");
          }
        });
        conn.on("error", () => {});
      });
      servers.push(server);
      server.listen(sock);
    }
    return { sessionId, pid: proc.pid, name };
  }

  async function run(...args: string[]) {
    const previousHome = process.env.HOME;
    testEnv.set("HOME", home);
    let out = "";
    const originalWrite = process.stdout.write;
    const originalLog = console.log;
    const originalError = console.error;
    const append = (chunk: unknown) => {
      out += typeof chunk === "string" ? chunk : String(chunk);
      return true;
    };
    process.stdout.write = append as typeof process.stdout.write;
    console.log = (...a: unknown[]) => void append(a.map(String).join(" "));
    console.error = (...a: unknown[]) => void append(a.map(String).join(" "));
    try {
      const code = await runCli(args);
      return { code, out };
    } finally {
      process.stdout.write = originalWrite;
      console.log = originalLog;
      console.error = originalError;
      if (previousHome === undefined) testEnv.unset("HOME");
      else testEnv.set("HOME", previousHome);
    }
  }

  /** The command in-process with fast socket timings (switch paths wait on a socket). */
  async function switchModel(target: string, model: string) {
    const previousHome = process.env.HOME;
    testEnv.set("HOME", home);
    try {
      return (await modelCommand.create!({ timing: FAST })({ target, model } as any)) as any;
    } finally {
      if (previousHome === undefined) testEnv.unset("HOME");
      else testEnv.set("HOME", previousHome);
    }
  }

  return { addSession, run, switchModel };
}

const ok = (requestId: string, model?: string) =>
  JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: requestId, ...(model ? { response: { model } } : {}) } });

describe("model command", () => {
  it("prints the model of the last turn, or says none is recorded", async () => {
    await named("prints the model the session's last turn ran on", async () => {
      const h = setup();
      h.addSession("alpha", { models: ["claude-sonnet-5-5", "claude-opus-5"] });
      const res = await h.run("model", "alpha", "--human");
      expect(res.code).toBe(0);
      expect(res.out).toContain("claude-opus-5");
      expect(res.out).toContain("newest assistant turn in the transcript");
    });
    await named("says so when no turn has named a model yet", async () => {
      const h = setup();
      h.addSession("fresh");
      const res = await h.run("model", "fresh", "--human");
      expect(res.out).toContain("No model recorded");
      expect(res.out).toContain("initialize handshake");
    });
  });

  it("switches the model and reports the effective id", async () => {
    const h = setup();
    h.addSession("beta", {
      peerFeatures: ["control_request"],
      answer: (f) => (f.type === "control_request" ? ok(f.request_id, "claude-opus-5-20260101") : undefined),
    });
    const res = await h.switchModel("beta", "opus");
    expect(res.success).toBe(true);
    expect(res.message).toContain("claude-opus-5-20260101");
  });

  it("refuses, loudly, on a build whose socket does not serve control_request", async () => {
    const h = setup();
    h.addSession("gamma", { peerFeatures: ["notify_idle", "reply_across_default_dirs", "artifact_yield"] });
    const res = await h.run("model", "gamma", "claude-opus-5", "--human");
    expect(res.code).not.toBe(0);
    expect(res.out).toContain("does not serve control_request frames");
    expect(res.out).toContain("notify_idle");
  });

  it("surfaces a rejection code verbatim", async () => {
    const h = setup();
    h.addSession("delta", {
      peerFeatures: ["control_request"],
      answer: (f) =>
        f.type === "control_request"
          ? JSON.stringify({ type: "control_response", response: { subtype: "error", request_id: f.request_id, error: "no such model", error_code: "not_found" } })
          : undefined,
    });
    const res = await h.switchModel("delta", "nope-5");
    expect(res.success).toBe(false);
    expect(res.message).toContain("(not_found)");
    expect(res.message).toContain("no such model");
  });

  it('sends the reset frame for "default" and reports the reset in its data', async () => {
    const h = setup();
    const frames: any[] = [];
    h.addSession("epsilon", {
      peerFeatures: ["control_request"],
      answer: (f) => {
        if (f.type !== "control_request") return undefined;
        frames.push(f);
        return ok(f.request_id);
      },
    });
    const res = await h.switchModel("epsilon", "default");
    expect(res.success).toBe(true);
    expect(res.data.reset).toBe(true);
    expect(res.data.requested).toBeNull();
    expect(frames[0].request).toEqual({ subtype: "set_model" });
  });

  it("reports no match for an unknown session", async () => {
    const h = setup();
    const res = await h.run("model", "nobody", "--human");
    expect(res.code).not.toBe(0);
    expect(res.out).toContain('No live session matches "nobody"');
  });
});
