import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { bunMockModule } from "modality-bun-kit";
import { named } from "../../../../../lib/__tests__/named-cases";

const fixtureSessions = [
  { pid: 30078, sessionId: "s-a", name: "alpha", online: true, cwd: "/tmp/a", status: "busy", updatedAt: 10 },
];

const calls: any[] = [];
let aiToolImpl: (props: any) => Promise<any>;

function resetAiTool() {
  aiToolImpl = async () => ({ success: true, data: { pid: 30078, name: "alpha" } });
}
resetAiTool();

const resetSessions = await bunMockModule("../../../../../lib/sessions", () => ({
  readSessions: async () => fixtureSessions,
  sessionOfProcess: async (id: unknown) => (id === "30078@start" ? { sessionId: "alpha" } : undefined),
  // REASON: The match is loose like the real one, because a URL slug goes stale when a session is
  // auto-titled.
  findSessionsFuzzy: (sessions: any[], target: string) =>
    sessions.filter((s) => s.name === target || String(s.name).includes(target)),
}), import.meta.dir);

const resetScripts = await bunMockModule("../../../../../scripts/index", () => ({
  aiTool: { execute: async (props: any) => { calls.push(props); return aiToolImpl(props); } },
}), import.meta.dir);

const { POST } = await import("../interrupt/route");

afterAll(() => {
  resetScripts();
  resetSessions();
});

const post = (body: unknown) =>
  POST(new Request("http://localhost/my/api/session/interrupt", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }));

describe("POST /my/api/session/interrupt", () => {
  beforeEach(() => {
    calls.length = 0;
    resetAiTool();
  });

  it("always routes through send-hold --stop, leaving nothing held to resume", async () => {
    aiToolImpl = async () => ({ success: true, data: { pid: 30078, name: "alpha", stopped: true, via: "terminal", discarded: 0 } });
    // INFO: The route ignores the `turn` flag.
    const res = await post({ name: "alpha", turn: true });
    expect(res.status).toBe(200);
    expect(calls[0]).toMatchObject({ command: "send-hold", target: "30078", stop: true });
    expect(calls[0].pause).toBeUndefined();
    const body = await res.json();
    expect(body).toMatchObject({ success: true, turnStopped: true, via: "terminal", frozen: false, discarded: 0 });
    // REASON: Nothing resumes a session, so the answer must not suggest it.
    expect(body).not.toHaveProperty("paused");
    expect(body).not.toHaveProperty("queueHeld");
  });

  it("T8: after /clear, stops the process the page shows; without it, only the named session", async () => {
    expect((await post({ name: "id-before-clear", process: "30078@start" })).status).toBe(200);
    expect(calls[0]).toMatchObject({ target: "30078" });
    expect((await post({ name: "id-before-clear", process: "30078@another" })).status).toBe(404);
  });

  it("hands send-hold the pid it resolved, never the name it was given", async () => {
    aiToolImpl = async () => ({ success: true, data: { pid: 30078, name: "alpha", stopped: true, via: "terminal" } });
    // REASON: "alph" matches only loosely, and send-hold matches names exactly, so passing the name on
    // would fail there.
    const res = await post({ name: "alph" });
    expect(res.status).toBe(200);
    expect(calls[0]).toMatchObject({ target: "30078" });
  });

  it("keeps the text of a stopped command out of the console, also when the turn goes on", async () => {
    const printed: unknown[] = [];
    const log = console.log;
    console.log = (...line: unknown[]) => void printed.push(...line);
    try {
      for (const success of [true, false]) {
        const message = "Stopped the running command: deploy --token s3cret. Could not stop the turn";
        aiToolImpl = async () => ({ success, message, data: { commands: [{ id: "t1", command: "deploy --token s3cret" }] } });
        await post({ name: "alpha" });
      }
    } finally {
      console.log = log;
    }
    expect(printed.join(" ")).toContain("1 stopped command");
    expect(printed.join(" ")).not.toContain("s3cret");
  });

  it("reports what the stop really did, and never claims more", async () => {
    const stopped = { pid: 30078, name: "alpha", stopped: true };
    const rows: Record<string, [data: Record<string, unknown>, answer: Record<string, unknown>]> = {
      // REASON: The user queued those messages, so dropping them must be reported.
      "discarded messages": [{ ...stopped, via: "terminal", discarded: 2, discardedIds: ["a", "b"] }, { discarded: 2, discardedIds: ["a", "b"] }],
      "a foreground command was ended first": [{ ...stopped, via: "now", confirmed: true, commands: [{ id: "t1", command: "sleep 600" }] }, { commandsStopped: 1 }],
      "no command was running": [{ ...stopped, via: "now", confirmed: true }, { commandsStopped: 0 }],
      "unconfirmed abort": [{ ...stopped, via: "now", confirmed: false }, { via: "now", confirmed: false }],
      "a path with no doubt": [{ ...stopped, via: "interrupt" }, { confirmed: null }],
      "Escape seen to end the turn": [{ ...stopped, via: "terminal", confirmed: true }, { confirmed: true }],
      // REASON: A missing confirmation must count as an unconfirmed stop.
      "Escape without a confirmation": [{ ...stopped, via: "terminal" }, { confirmed: false }],
      "SIGSTOP, the last resort": [{ ...stopped, via: "sigstop", frozen: true, discarded: 0 }, { frozen: true, turnStopped: true, via: "sigstop" }],
      "idle: nothing to stop": [{ ...stopped, stopped: false, idle: true, discarded: 0 }, { turnStopped: false, idle: true, frozen: false }],
    };
    for (const [name, [data, answer]] of Object.entries(rows)) await named(name, async () => {
      aiToolImpl = async () => ({ success: true, message: "what send-hold said", data });
      const res = await post({ name: "alpha" });
      // REASON: The message of send-hold is passed on because it says that the next message wakes a
      // frozen session.
      expect([res.status, await res.json()]).toEqual([200, expect.objectContaining({ success: true, message: "what send-hold said", ...answer })]);
    });
  });

  it("a stop that failed is 409, a thrown one 500, both with their reason", async () => {
    aiToolImpl = async () => ({ success: false, message: "Could not stop the turn of session alpha (pid 30078): no terminal, no interrupt, and SIGSTOP failed: kill ESRCH." });
    const failed = await post({ name: "alpha" });
    expect([failed.status, await failed.json()]).toEqual([409, expect.objectContaining({ success: false, error: expect.stringContaining("SIGSTOP failed") })]);
    // REASON: The client reads `error`, and an uncaught throw would reach it without that field.
    aiToolImpl = async () => { throw new Error("send-hold exploded"); };
    const thrown = await post({ name: "alpha" });
    expect([thrown.status, await thrown.json()]).toEqual([500, expect.objectContaining({ success: false, error: "send-hold exploded" })]);
  });
});
