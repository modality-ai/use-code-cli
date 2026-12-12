import { describe, expect, it } from "bun:test";
import type { LiveSession } from "../peer";
import { sendWithReply, type SendWithReplyDeps } from "../reply-send";
import { useTempHome } from "./session-fixture";

// Regression: three quick sends ('1','2','3') to a busy session delivered only
// '2' and '3', because each send interrupted the turn consuming the previous one.
// The send path now never interrupts: every message is queued for the turn.

useTempHome("rbq-");

const session = (status: string, overrides: Partial<LiveSession> = {}): LiveSession => ({
  pid: 1,
  sessionId: "s1",
  name: "s",
  cwd: "/tmp/proj",
  status,
  ...overrides,
});

function deps(log: string[]): SendWithReplyDeps {
  return {
    deliver: async (_session, body) => { log.push("deliver:" + body); return "ok"; },
    currentSession: async () => undefined,
  };
}

/**
 * The same deps plus an extra `interrupt` spy. It is not part of
 * SendWithReplyDeps anymore, so nothing reads it today; if the send path ever
 * grows an interrupt call again, this spy fails the test instead of silently
 * dropping queued messages.
 */
function depsWithInterruptSpy(log: string[]): SendWithReplyDeps {
  const spy = () => {
    log.push("interrupt");
    throw new Error("the send path must never interrupt");
  };
  return { ...deps(log), interrupt: spy } as unknown as SendWithReplyDeps;
}

describe("three quick sends to a busy session", () => {
  it("queues every send to a busy session without ever interrupting", async () => {
    const log: string[] = [];
    const d = depsWithInterruptSpy(log);
    for (const m of ["1", "2", "3"]) {
      const res = await sendWithReply({ session: session("busy"), message: m, oneWay: true, deps: d });
      expect(res.success).toBe(true);
    }
    // All three made it into the queue; none was cut by an interrupt.
    expect(log).toEqual(["deliver:1", "deliver:2", "deliver:3"]);
  });

  it("says the delivery is unconfirmed for a busy session", async () => {
    const log: string[] = [];
    const res = await sendWithReply({ session: session("busy"), message: "1", oneWay: true, deps: deps(log) });
    expect(res.message).toContain("queued");
    expect(res.message).toContain("unconfirmed");
  });

  it("does not interrupt a waiting session either", async () => {
    const log: string[] = [];
    const res = await sendWithReply({ session: session("waiting"), message: "1", oneWay: true, deps: depsWithInterruptSpy(log) });
    expect(res.success).toBe(true);
    expect(log).toEqual(["deliver:1"]);
  });

  it("leaves an idle session's message unannotated by queue notes", async () => {
    const log: string[] = [];
    const res = await sendWithReply({ session: session("idle"), message: "1", oneWay: true, deps: deps(log) });
    expect(res.success).toBe(true);
    expect(res.message).not.toContain("unconfirmed");
    expect(log).toEqual(["deliver:1"]);
  });
});
