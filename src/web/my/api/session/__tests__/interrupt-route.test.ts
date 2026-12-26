import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { bunMockModule } from "modality-bun-kit";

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
  // Fuzzy, like the real one: a URL slug goes stale when a session is
  // auto-titled, and resolving that is the whole reason this route matches
  // loosely while send-hold matches exactly.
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
    const res = await post({ name: "alpha" });
    expect(res.status).toBe(200);
    // --stop is the only mode: the Interrupt button ends the turn, and the next
    // message the user sends is simply the next turn. There is no freeze branch
    // and no `turn` flag left to choose between them.
    expect(calls[0]).toMatchObject({ command: "send-hold", target: "30078", stop: true });
    expect(calls[0].pause).toBeUndefined();
    const body = await res.json();
    expect(body).toMatchObject({ success: true, turnStopped: true, via: "terminal", frozen: false, discarded: 0 });
    // Nothing in the response may invite a resume, because nothing resumes.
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
    // "alph" only matches fuzzily. send-hold resolves a target exactly and
    // refuses an ambiguous one, so passing the name through would come back
    // "no session matches" - a 500 over the session resolved right here.
    const res = await post({ name: "alph" });
    expect(res.status).toBe(200);
    expect(calls[0]).toMatchObject({ target: "30078" });
  });

  it("answers a thrown tool call with an error envelope, not a bare framework 500", async () => {
    aiToolImpl = async () => { throw new Error("send-hold exploded"); };
    const res = await post({ name: "alpha" });
    expect(res.status).toBe(500);
    // The client reads `error`; an uncaught throw would reach it without one.
    expect(await res.json()).toMatchObject({ success: false, error: "send-hold exploded" });
  });

  it("ignores a legacy turn flag rather than taking a second path", async () => {
    aiToolImpl = async () => ({ success: true, data: { pid: 30078, name: "alpha", stopped: true, via: "terminal" } });
    await post({ name: "alpha", turn: true });
    expect(calls[0]).toMatchObject({ command: "send-hold", stop: true });
  });

  it("reports how many typed-ahead messages the interrupt discarded", async () => {
    aiToolImpl = async () => ({
      success: true,
      message: "Stopped the running turn ... Discarded 2 queued messages. Nothing is held: the next message sent starts a new turn.",
      data: { pid: 30078, name: "alpha", stopped: true, via: "terminal", discarded: 2, discardedIds: ["a", "b"] },
    });
    const res = await post({ name: "alpha" });
    const body = await res.json();
    // The user queued those messages themselves; dropping them silently is not
    // an option, so the count has to reach the client.
    expect(body).toMatchObject({ success: true, discarded: 2, discardedIds: ["a", "b"] });
  });

  it("reports an unconfirmed \"now\" abort as unconfirmed, never as stopped", async () => {
    aiToolImpl = async () => ({
      success: true,
      message: "Aborted the running response ... did not go idle within a few seconds ...",
      data: { pid: 30078, name: "alpha", stopped: true, via: "now", confirmed: false },
    });
    const res = await post({ name: "alpha" });
    const body = await res.json();
    expect(body).toMatchObject({ success: true, via: "now", confirmed: false });
  });

  it("leaves confirmed null on paths where the stop is not in doubt", async () => {
    aiToolImpl = async () => ({ success: true, data: { pid: 30078, name: "alpha", stopped: true, via: "interrupt" } });
    const res = await post({ name: "alpha" });
    const body = await res.json();
    expect(body.confirmed).toBeNull();
  });

  it("forwards whether an Escape stop was seen to end the turn", async () => {
    aiToolImpl = async () => ({ success: true, data: { pid: 30078, name: "alpha", stopped: true, via: "terminal", confirmed: true } });
    expect((await (await post({ name: "alpha" })).json()).confirmed).toBe(true);
    aiToolImpl = async () => ({ success: true, data: { pid: 30078, name: "alpha", stopped: true, via: "terminal" } });
    // Never defaulted to true: a missing confirmation is an unconfirmed stop.
    expect((await (await post({ name: "alpha" })).json()).confirmed).toBe(false);
  });

  it("surfaces the SIGSTOP last resort as frozen, as a caution not a control", async () => {
    aiToolImpl = async () => ({
      success: true,
      message: "Froze session alpha (pid 30078) with SIGSTOP as a last resort: ... The next message sent to it thaws it on delivery ...",
      data: { pid: 30078, name: "alpha", stopped: true, via: "sigstop", frozen: true, discarded: 0 },
    });
    const res = await post({ name: "alpha" });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ success: true, frozen: true, turnStopped: true, via: "sigstop" });
    // Nothing resumes it; the next message does, which is what the UI must say.
    expect(body.message).toContain("thaws it on delivery");
    expect(body.message).not.toContain("Resume");
  });

  it("does not report an idle session as stopped", async () => {
    aiToolImpl = async () => ({
      success: true,
      message: "No turn is running on session alpha (pid 30078). Nothing is held: the next message sent starts a new turn.",
      data: { pid: 30078, name: "alpha", stopped: false, idle: true, discarded: 0 },
    });
    const res = await post({ name: "alpha" });
    expect(res.status).toBe(200);
    const body = await res.json();
    // Nothing to stop and nothing left held: an interrupt on an idle session is
    // a no-op, not a state the user then has to clear.
    expect(body).toMatchObject({ success: true, turnStopped: false, idle: true, frozen: false });
  });

  it("returns 409 only when even SIGSTOP failed", async () => {
    aiToolImpl = async () => ({
      success: false,
      message: "Could not stop the turn of session alpha (pid 30078): no terminal, no interrupt, and SIGSTOP failed: kill ESRCH.",
    });
    const res = await post({ name: "alpha" });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.error).toContain("SIGSTOP failed");
  });
});
