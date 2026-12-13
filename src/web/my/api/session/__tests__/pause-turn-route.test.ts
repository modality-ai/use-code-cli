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
  findSessionsFuzzy: (sessions: any[], target: string) => sessions.filter((s) => s.name === target),
}), import.meta.dir);

const resetScripts = await bunMockModule("../../../../../scripts/index", () => ({
  aiTool: { execute: async (props: any) => { calls.push(props); return aiToolImpl(props); } },
}), import.meta.dir);

const { POST } = await import("../pause/route");

afterAll(() => {
  resetScripts();
  resetSessions();
});

const post = (body: unknown) =>
  POST(new Request("http://localhost/my/api/session/pause", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }));

describe("POST /my/api/session/pause", () => {
  beforeEach(() => {
    calls.length = 0;
    resetAiTool();
  });

  it("keeps the SIGSTOP freeze by default, on the session command", async () => {
    const res = await post({ name: "alpha" });
    expect(res.status).toBe(200);
    // Without --turn this is the separate freeze feature, which send-hold does
    // not own: it must not pick up a queue hold it never asked for.
    expect(calls[0]).toMatchObject({ command: "session", target: "alpha", pause: true });
    expect(calls[0].turn).toBeUndefined();
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.paused).toBe(true);
  });

  it("routes turn mode through send-hold so the queue is held with the turn", async () => {
    aiToolImpl = async () => ({ success: true, data: { pid: 30078, name: "alpha", stopped: true, via: "terminal", queueHeld: true } });
    const res = await post({ name: "alpha", turn: true });
    expect(res.status).toBe(200);
    expect(calls[0]).toMatchObject({ command: "send-hold", target: "alpha", pause: true });
    const body = await res.json();
    expect(body).toMatchObject({ success: true, paused: false, turnStopped: true, via: "terminal", queueHeld: true });
  });

  it("reports an unconfirmed \"now\" abort as unconfirmed, never as stopped", async () => {
    aiToolImpl = async () => ({
      success: true,
      message: "Aborted the running response ... did not go idle within a few seconds ...",
      data: { pid: 30078, name: "alpha", stopped: true, via: "now", confirmed: false, queueHeld: true },
    });
    const res = await post({ name: "alpha", turn: true });
    const body = await res.json();
    expect(body).toMatchObject({ success: true, via: "now", confirmed: false });
  });

  it("leaves confirmed null on paths where the stop is not in doubt", async () => {
    aiToolImpl = async () => ({ success: true, data: { pid: 30078, name: "alpha", stopped: true, via: "terminal" } });
    const res = await post({ name: "alpha", turn: true });
    const body = await res.json();
    expect(body.confirmed).toBeNull();
  });

  it("surfaces the SIGSTOP last resort as frozen, with Resume offered", async () => {
    aiToolImpl = async () => ({
      success: true,
      message: "Froze session alpha (pid 30078) with SIGSTOP as a last resort: ... needs Resume ...",
      data: { pid: 30078, name: "alpha", stopped: true, via: "sigstop", frozen: true, queueHeld: true },
    });
    const res = await post({ name: "alpha", turn: true });
    expect(res.status).toBe(200);
    const body = await res.json();
    // Frozen, not just stopped: the UI must offer Resume, not "send a message".
    expect(body).toMatchObject({ success: true, paused: true, frozen: true, turnStopped: true, via: "sigstop" });
    expect(body.message).toContain("needs Resume");
  });

  it("does not report an idle session as stopped", async () => {
    aiToolImpl = async () => ({
      success: true,
      message: "Nothing to stop: no turn is running on session alpha (pid 30078).",
      data: { pid: 30078, name: "alpha", stopped: false, idle: true, queueHeld: true },
    });
    const res = await post({ name: "alpha", turn: true });
    expect(res.status).toBe(200);
    const body = await res.json();
    // Nothing to stop, but the queue is still held: that is the pause.
    expect(body).toMatchObject({ success: true, paused: false, turnStopped: false, idle: true, queueHeld: true });
  });

  it("returns 409 only when even SIGSTOP failed", async () => {
    aiToolImpl = async () => ({
      success: false,
      message: "Could not stop the turn of session alpha (pid 30078): no terminal, no interrupt, and SIGSTOP failed: kill ESRCH.",
    });
    const res = await post({ name: "alpha", turn: true });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.error).toContain("SIGSTOP failed");
  });
});
