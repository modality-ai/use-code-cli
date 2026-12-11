import { describe, expect, it } from "bun:test";
import type { LiveSession } from "../peer";
import { sendWithReply, type SendWithReplyDeps } from "../reply-send";
import { useTempHome } from "./session-fixture";

// Regression: three quick sends ('1','2','3') to a busy session delivered only
// '2' and '3', because each send interrupted the turn consuming the previous one.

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
    interrupt: async () => { log.push("interrupt"); return "ok"; },
    deliver: async (_session, body) => { log.push("deliver:" + body); return "ok"; },
    currentSession: async () => undefined,
  };
}

describe("three quick sends to a busy session", () => {
  it("still interrupts the first send to a busy session", async () => {
    const log: string[] = [];
    await sendWithReply({ session: session("busy"), message: "1", oneWay: true, deps: deps(log) });
    expect(log).toEqual(["interrupt", "deliver:1"]);
  });

  it("does not interrupt again while our delivery is pending, and keeps delivering", async () => {
    const log: string[] = [];
    const d = deps(log);
    for (const m of ["1", "2", "3"]) {
      const res = await sendWithReply({ session: session("busy"), message: m, oneWay: true, deps: d });
      expect(res.success).toBe(true);
    }
    expect(log).toEqual(["interrupt", "deliver:1", "deliver:2", "deliver:3"]);
  });

  it("interrupts again once no delivery is pending (expired, gone, or another process)", async () => {
    const log: string[] = [];
    let pending = false;
    const d: SendWithReplyDeps = { ...deps(log), deliveryPending: async () => pending };
    await sendWithReply({ session: session("busy"), message: "1", oneWay: true, deps: d });
    pending = true; // our delivery is queued: do not cut it
    await sendWithReply({ session: session("busy"), message: "2", oneWay: true, deps: d });
    pending = false; // marker expired / target restarted: interrupt again
    await sendWithReply({ session: session("busy"), message: "3", oneWay: true, deps: d });
    expect(log).toEqual(["interrupt", "deliver:1", "deliver:2", "interrupt", "deliver:3"]);
  });

  // Same path as above but through the real delivery-state module, which the
  // stubbed test cannot prove: our own marker must not shield a different
  // session that happens to have inherited the pid.
  it("interrupts a different session that reused the pid, despite our own marker", async () => {
    const log: string[] = [];
    const d = deps(log);
    await sendWithReply({ session: session("busy"), message: "1", oneWay: true, deps: d });
    const reused = session("busy", { sessionId: "s2" });
    await sendWithReply({ session: reused, message: "2", oneWay: true, deps: d });
    expect(log).toEqual(["interrupt", "deliver:1", "interrupt", "deliver:2"]);
  });
});
