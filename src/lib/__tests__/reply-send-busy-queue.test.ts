import { describe, expect, it } from "bun:test";
import type { LiveSession } from "../peer";
import { sendWithReply, type SendWithReplyDeps } from "../reply-send";
import { listPending } from "../send-hold";
import { useTempHome } from "./session-fixture";

// Three quick sends ('1','2','3') to a busy session must all survive. They used
// to be folded into the running turn (absorbed_mid_turn) and answered at best
// as meta attachments; now they are held on the sender side and delivered once
// the session is idle, each as its own turn.

useTempHome("rbq-");

const session = (status: string, overrides: Partial<LiveSession> = {}): LiveSession => ({
  pid: 1,
  sessionId: "s1",
  name: "s",
  cwd: "/tmp/proj",
  status,
  ...overrides,
});

/** Real hold queue, no drainer spawn, no direct delivery. */
function holdDeps(log: string[]): SendWithReplyDeps {
  return {
    deliver: async (_session, body) => { log.push("deliver:" + body); return "ok"; },
    currentSession: async () => undefined,
    startHoldDrainer: () => undefined,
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
  return { ...holdDeps(log), interrupt: spy } as unknown as SendWithReplyDeps;
}

describe("three quick sends to a busy session", () => {
  it("holds every send to a busy session without ever interrupting", async () => {
    const log: string[] = [];
    const d = depsWithInterruptSpy(log);
    for (const m of ["1", "2", "3"]) {
      const res = await sendWithReply({ session: session("busy"), message: m, oneWay: true, deps: d });
      expect(res.success).toBe(true);
    }
    // Nothing went into the running turn, nothing was cut by an interrupt, and
    // all three wait in the hold queue in order.
    expect(log).toEqual([]);
    expect((await listPending(1)).map((i) => i.body)).toEqual(["1", "2", "3"]);
  });

  it("tells the busy sender the message is queued for delivery when idle, with its queue id", async () => {
    const res = await sendWithReply({ session: session("busy"), message: "1", oneWay: true, deps: holdDeps([]) });
    expect(res.success).toBe(true);
    expect(res.message).toContain("Queued");
    expect(res.message).toContain("delivered when the session is idle");
    expect(res.message).toContain("queue id");
    // It is not claimed to be delivered into the running turn.
    expect(res.message).not.toContain("absorbed_mid_turn");
  });

  it("holds for a waiting session too", async () => {
    const res = await sendWithReply({ session: session("waiting", { pid: 2 }), message: "1", oneWay: true, deps: holdDeps([]) });
    expect(res.message).toContain("delivered when the session is idle");
    expect((await listPending(2)).map((i) => i.body)).toEqual(["1"]);
  });

  it("does not interrupt a waiting session either", async () => {
    const log: string[] = [];
    const res = await sendWithReply({ session: session("waiting", { pid: 3 }), message: "1", oneWay: true, deps: depsWithInterruptSpy(log) });
    expect(res.success).toBe(true);
    expect(log).toEqual([]);
  });

  it("delivers an idle session's message directly, with no queue note", async () => {
    const log: string[] = [];
    const res = await sendWithReply({ session: session("idle"), message: "1", oneWay: true, deps: holdDeps(log) });
    expect(res.success).toBe(true);
    expect(res.message).not.toContain("queue id");
    expect(log).toEqual(["deliver:1"]);
  });
});
