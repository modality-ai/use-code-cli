import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { createServer, type Server } from "node:net";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  currentModel,
  interruptFrame,
  modelFrame,
  servesControlRequests,
  setModel,
  type LiveSession,
} from "../peer";
import { encodeProjectDir } from "../sessions";
import { named } from "./named-cases";
import { scopedEnv } from "../testing/scoped-env";

const testEnv = scopedEnv();

let testHome: string;
let originalHome: string | undefined;

beforeAll(async () => {
  originalHome = process.env.HOME;
  testHome = await mkdtemp(join(tmpdir(), "peer-model-home-"));
  testEnv.set("HOME", testHome);
});
afterAll(async () => {
  if (originalHome === undefined) testEnv.unset("HOME");
  else testEnv.set("HOME", originalHome);
  await rm(testHome, { recursive: true, force: true });
});

function sessionsDir(): string {
  return join(process.env.HOME || homedir(), ".claude", "sessions");
}

/** One fake messaging socket: records every line, answers with `reply(line)`. */
async function fakeSocket(
  pid: number,
  reply?: (frame: any) => string | string[] | undefined,
): Promise<{ sock: string; lines: () => string[]; close: () => Promise<void> }> {
  await mkdir(sessionsDir(), { recursive: true });
  const keyPath = join(sessionsDir(), `${pid}.test.key`);
  await writeFile(keyPath, JSON.stringify({ peerToken: `tok-${pid}` }), "utf8");
  const sock = join(tmpdir(), `peer-model-${pid}-${Date.now()}.sock`);
  const seen: string[] = [];
  const server: Server = createServer((conn) => {
    let buffered = "";
    conn.on("data", (chunk) => {
      buffered += chunk.toString();
      for (;;) {
        const nl = buffered.indexOf("\n");
        if (nl < 0) break;
        const line = buffered.slice(0, nl);
        buffered = buffered.slice(nl + 1);
        if (!line.trim()) continue;
        seen.push(line);
        let parsed: any;
        try { parsed = JSON.parse(line); } catch { continue; }
        const out = reply?.(parsed);
        if (out === undefined) continue;
        for (const answer of Array.isArray(out) ? out : [out]) conn.write(answer + "\n");
      }
    });
    conn.on("error", () => {});
  });
  await new Promise<void>((resolve) => server.listen(sock, resolve));
  return {
    sock,
    lines: () => [...seen],
    close: async () => {
      server.close();
      await rm(sock, { force: true });
      await rm(keyPath, { force: true });
    },
  };
}

const session = (pid: number, sock: string, extra: Partial<LiveSession> = {}): LiveSession =>
  ({ pid, sessionId: `s-${pid}`, cwd: "/repo/demo", messagingSocketPath: sock, ...extra }) as LiveSession;

/** Timings that keep the suite quick; the exchange logic is unchanged by them. */
const FAST = { idleMs: 1, settleMs: 1, deadlineMs: 400 };

const ok = (requestId: string, payload?: Record<string, unknown>) =>
  JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: requestId, ...(payload ? { response: payload } : {}) } });
const refuse = (requestId: string, error: string, error_code?: string) =>
  JSON.stringify({ type: "control_response", response: { subtype: "error", request_id: requestId, error, ...(error_code ? { error_code } : {}) } });

describe("modelFrame", () => {
  it("names the model, trimmed; a reset has no model at all", async () => {
    await named("names the model on a plain switch", async () => {
      const frame = JSON.parse(modelFrame("req-1", "claude-opus-5"));
      expect(frame).toEqual({ type: "control_request", request_id: "req-1", request: { subtype: "set_model", model: "claude-opus-5" } });
    });
    await named('omits the model for "default", null, empty and undefined — the documented reset', async () => {
      for (const reset of ["default", "DEFAULT", "  default  ", "", "   ", null, undefined]) {
        const frame = JSON.parse(modelFrame("req-2", reset as string | null | undefined));
        expect(frame.request).toEqual({ subtype: "set_model" });
        expect(Object.hasOwn(frame.request, "model")).toBe(false);
      }
    });
    await named("trims a named model and leaves the interrupt frame alone", async () => {
      expect(JSON.parse(modelFrame("r", "  claude-haiku-5-5 ")).request.model).toBe("claude-haiku-5-5");
      expect(JSON.parse(interruptFrame("r")).request).toEqual({ subtype: "interrupt", reason: "user-cancel" });
    });
  });
});

describe("setModel over a fake messaging socket", () => {
  const sockets: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const close of sockets.splice(0)) await close();
  });

  it("sends auth then the set_model frame and returns the effective model", async () => {
    const fake = await fakeSocket(99990001, (f) =>
      f.type === "control_request" ? ok(f.request_id, { model: "claude-opus-5-20260101" }) : undefined,
    );
    sockets.push(fake.close);
    const s = session(99990001, fake.sock, { peerFeatures: ["control_request"] });
    const result = await setModel(s, "opus", FAST);
    expect(result.model).toBe("claude-opus-5-20260101");

    const lines = fake.lines();
    expect(JSON.parse(lines[0]!)).toEqual({ type: "auth", token: "tok-99990001" });
    const frame = JSON.parse(lines[1]!);
    expect(frame.type).toBe("control_request");
    expect(frame.request).toEqual({ subtype: "set_model", model: "opus" });
    expect(frame.request_id).toBe(result.requestId);
  });

  it("matches the answer by request_id and ignores everything else on the wire", async () => {
    const fake = await fakeSocket(99990002, (f) =>
      f.type === "control_request"
        ? [
            "not json at all",
            JSON.stringify({ type: "user", message: { role: "user", content: "hi" } }),
            ok("some-other-request", { model: "wrong-model" }),
            ok(f.request_id, { model: "right-model" }),
          ]
        : undefined,
    );
    sockets.push(fake.close);
    const result = await setModel(session(99990002, fake.sock, { peerFeatures: ["control_request"] }), "x", FAST);
    expect(result.model).toBe("right-model");
  });

  it("acknowledges with no payload: success without a model is not an error", async () => {
    const fake = await fakeSocket(99990003, (f) => (f.type === "control_request" ? ok(f.request_id) : undefined));
    sockets.push(fake.close);
    const result = await setModel(session(99990003, fake.sock, { peerFeatures: ["control_request"] }), "default", FAST);
    expect(result.model).toBeUndefined();
    expect(JSON.parse(fake.lines()[1]!).request).toEqual({ subtype: "set_model" });
  });

  it("every refusal or unreadable answer rejects, with its code", async () => {
    await named("surfaces every rejection code verbatim", async () => {
      const codes = [
        "invalid_request",
        "catalog_unknown",
        "not_found",
        "restricted_by_org",
        "unavailable_for_account",
        "not_offered",
        "model_not_current",
        "verdict_pending",
        "internal_error",
        "a_code_this_build_never_heard_of",
      ];
      let pid = 99990100;
      for (const code of codes) {
        const fake = await fakeSocket(pid, (f) => (f.type === "control_request" ? refuse(f.request_id, `no: ${code}`, code) : undefined));
        sockets.push(fake.close);
        await expect(setModel(session(pid, fake.sock, { peerFeatures: ["control_request"] }), "m", FAST)).rejects.toThrow(
          `set_model refused by pid ${pid} (${code}): no: ${code}`,
        );
        pid++;
      }
    });
    await named("fails closed on an error answer with no code, and on an unreadable subtype", async () => {
      const plain = await fakeSocket(99990201, (f) => (f.type === "control_request" ? refuse(f.request_id, "nope") : undefined));
      sockets.push(plain.close);
      await expect(setModel(session(99990201, plain.sock, { peerFeatures: ["control_request"] }), "m", FAST)).rejects.toThrow("nope");

      const weird = await fakeSocket(99990202, (f) =>
        f.type === "control_request"
          ? JSON.stringify({ type: "control_response", response: { subtype: "maybe?", request_id: f.request_id } })
          : undefined,
      );
      sockets.push(weird.close);
      await expect(setModel(session(99990202, weird.sock, { peerFeatures: ["control_request"] }), "m", FAST)).rejects.toThrow(
        "Unreadable control_response subtype",
      );
    });
  });

  it("times out instead of reporting a silent success when nothing answers", async () => {
    const fake = await fakeSocket(99990301);
    sockets.push(fake.close);
    await expect(
      setModel(session(99990301, fake.sock, { peerFeatures: ["control_request"], peerProtocol: 1 }), "m", { ...FAST, deadlineMs: 20 }),
    ).rejects.toThrow(/No control_response for request .* within 20ms/);
  });

  it("refuses before connecting when the session cannot take the frame", async () => {
    await named("refuses before connecting when the socket does not advertise control_request", async () => {
      const fake = await fakeSocket(99990401, (f) => (f.type === "control_request" ? ok(f.request_id, { model: "m" }) : undefined));
      sockets.push(fake.close);
      const s = session(99990401, fake.sock, { peerFeatures: ["notify_idle", "artifact_yield"], peerProtocol: 1 });
      await expect(setModel(s, "m", FAST)).rejects.toThrow("does not serve control_request frames");
      expect(fake.lines()).toEqual([]); // nothing was sent
      expect(servesControlRequests(s)).toBe(false);
    });
    await named("still guards the socket and token preconditions", async () => {
      await expect(setModel({ pid: 11, sessionId: "s", cwd: "/tmp" } as LiveSession, "m", FAST)).rejects.toThrow(
        "Session 11 has no messaging socket.",
      );
      await expect(
        setModel({ pid: 99999111, sessionId: "s", cwd: "/tmp", messagingSocketPath: join(tmpdir(), "nope.sock") } as LiveSession, "m", FAST),
      ).rejects.toThrow("No peer token found for pid 99999111.");
    });
  });
});

describe("currentModel", () => {
  it("is the newest assistant turn's model, or none", async () => {
    await named("reads the newest assistant turn's model from the transcript", async () => {
      const cwd = "/repo/model-read";
      const sessionId = "transcript-session";
      const dir = join(process.env.HOME!, ".claude", "projects", encodeProjectDir(cwd));
      await mkdir(dir, { recursive: true });
      await writeFile(
        join(dir, `${sessionId}.jsonl`),
        [
          JSON.stringify({ type: "user", message: { role: "user", content: "hi" } }),
          JSON.stringify({ type: "assistant", message: { role: "assistant", model: "claude-sonnet-5-5", content: [] } }),
          JSON.stringify({ type: "assistant", message: { role: "assistant", model: "claude-opus-5", content: [] } }),
        ].join("\n") + "\n",
        "utf8",
      );
      expect(await currentModel({ pid: 1, sessionId, cwd } as LiveSession)).toEqual({ model: "claude-opus-5", source: "transcript" });
    });
    await named("reports no model when the session has no transcript", async () => {
      expect(await currentModel({ pid: 1, sessionId: "missing-session", cwd: "/repo/none" } as LiveSession)).toEqual({
        model: undefined,
        source: "transcript",
      });
    });
  });
});
