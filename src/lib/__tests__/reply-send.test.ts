import { describe, expect, it } from "bun:test";
import { sendWithReply, type SendWithReplyDeps } from "../reply-send";
import { listPending, holdTargetQueue } from "../send-hold";
import type { LiveSession } from "../peer";
import { useTempHome } from "./session-fixture";
import { named } from "./named-cases";

// State under ~/.use-code-cli (reply ledger) is isolated per test.
useTempHome("rs-");

const session: LiveSession = {
  pid: 42,
  sessionId: "target-session",
  name: "james",
  cwd: "/tmp/proj",
  messagingSocketPath: "/tmp/s",
};

function makeDeps(overrides: Record<string, unknown> = {}) {
  const delivered: { body: string; msgId: string | undefined }[] = [];
  const recorded: unknown[] = [];
  const deps = {
    findReply: async () => undefined,
    recordReply: async (r: unknown) => { recorded.push(r); },
    cleanRepliesForSender: async () => 0,
    currentSession: async () => ({ pid: 7, sessionId: "sender-session", name: "sender", cwd: "/tmp/proj" } as LiveSession),
    liveSessions: async () => [],
    deliver: async (_s: LiveSession, body: string, msgId?: string) => {
      delivered.push({ body, msgId });
      return msgId ?? "generated-msg-id";
    },
    label: (s: LiveSession) => s.name ?? `pid-${s.pid}`,
    ...overrides,
  };
  return { deps, delivered, recorded };
}

describe("sendWithReply", () => {
  it("blocks a duplicate reply unless --force", async () => {
    await named("blocks a duplicate reply unless --force", async () => {
      const previous = { at: 1234567890, msgId: "prev-msg" };
      const { deps } = makeDeps({ findReply: async () => previous });
      const res = await sendWithReply({ session, message: "hi", inReplyTo: "msg-1", deps });
      expect(res.success).toBe(false);
      expect(res.message).toContain("Already replied");
    });
    await named("sends when --force bypasses the ledger", async () => {
      const previous = { at: 1234567890, msgId: "prev-msg" };
      const { deps, delivered } = makeDeps({ findReply: async () => previous });
      const res = await sendWithReply({ session, message: "hi", inReplyTo: "msg-1", force: true, deps });
      expect(res.success).toBe(true);
      expect(delivered).toHaveLength(1);
    });
  });

  it("the reply instruction is added once, and only where a reply makes sense", async () => {
    await named("disables the reply instruction with --one-way", async () => {
      const { deps, delivered } = makeDeps();
      const res = await sendWithReply({ session, message: "hi", oneWay: true, deps });
      expect(res.success).toBe(true);
      expect((res.data as any).replyHint).toBe("disabled");
      expect(delivered[0]!.body).toBe("hi");
    });
    await named("skips the instruction and notes when there is no sender", async () => {
      const { deps, delivered } = makeDeps({ currentSession: async () => undefined });
      const res = await sendWithReply({ session, message: "hi", deps });
      expect(res.success).toBe(true);
      expect((res.data as any).replyHint).toBe("skipped-no-sender");
      expect(delivered[0]!.body).toBe("hi");
      expect(res.message).toContain("could not determine the sender session");
    });
    await named("marks an already-instructed message as already-present", async () => {
      const { deps, delivered } = makeDeps();
      const msg = "do x\nuse-code-cli talk foo \"y\" --one-way";
      const res = await sendWithReply({ session, message: msg, deps });
      expect(res.success).toBe(true);
      expect((res.data as any).replyHint).toBe("already-present");
      expect(delivered[0]!.body).toBe(msg);
    });
    await named("treats an auto-reply as auto-reply and notes it", async () => {
      const { deps, delivered } = makeDeps();
      // hop=MAX_REPLY_HOP marker makes isAutoReply true
      const marker = "<!-- use-code-cli:auto-reply hop=999 -->";
      const msg = `answer ${marker}`;
      const res = await sendWithReply({ session, message: msg, deps });
      expect(res.success).toBe(true);
      expect((res.data as any).replyHint).toBe("auto-reply");
      expect(delivered[0]!.body).toBe(msg);
      expect(res.message).toContain("automatic reply");
    });
    await named("appends the reply instruction to a plain message", async () => {
      const { deps, delivered } = makeDeps();
      const res = await sendWithReply({ session, message: "please do X", deps });
      expect(res.success).toBe(true);
      expect((res.data as any).replyHint).toBe("appended");
      expect(delivered[0]!.body).toContain("please do X");
      expect(delivered[0]!.body).toContain("use-code-cli talk");
      expect(delivered[0]!.body).toContain("--one-way");
    });
  });

  it("records the reply in the ledger on --in-reply-to, but not with --one-way", async () => {
    await named("does not record the reply when --one-way even with --in-reply-to", async () => {
      const { deps, recorded } = makeDeps();
      const res = await sendWithReply({ session, message: "hi", inReplyTo: "msg-1", oneWay: true, deps });
      expect(res.success).toBe(true);
      expect(recorded).toHaveLength(0);
    });
    await named("records the reply in the ledger on --in-reply-to", async () => {
      const { deps, recorded } = makeDeps();
      const res = await sendWithReply({ session, message: "hi", inReplyTo: "msg-1", deps });
      expect(res.success).toBe(true);
      expect(recorded).toHaveLength(1);
      expect((recorded[0] as any).inReplyTo).toBe("msg-1");
      expect((recorded[0] as any).targetSessionId).toBe(session.sessionId);
    });
  });

  it("notes (not fails) when the ledger write fails", async () => {
    const { deps } = makeDeps({ recordReply: async () => { throw new Error("disk full"); } });
    const res = await sendWithReply({ session, message: "hi", inReplyTo: "msg-1", deps });
    expect(res.success).toBe(true);
    expect(res.message).toContain("LEDGER NOT UPDATED");
  });

  it("returns failure when delivery throws", async () => {
    const { deps } = makeDeps({ deliver: async () => { throw new Error("socket down"); } });
    const res = await sendWithReply({ session, message: "hi", deps });
    expect(res.success).toBe(false);
    expect(res.message).toBe("socket down");
  });

  it("cleans self-replies for the sender, if there is one", async () => {
    await named("cleans self-replies for the sender when a sender is present", async () => {
      const cleaned: string[] = [];
      const { deps } = makeDeps({
        cleanRepliesForSender: async (sid: string) => { cleaned.push(sid); return 2; },
      });
      const res = await sendWithReply({ session, message: "hi", deps });
      expect(res.success).toBe(true);
      expect(cleaned).toEqual(["sender-session"]);
    });
    await named("does not clean self-replies when there is no sender", async () => {
      const cleaned: string[] = [];
      const { deps } = makeDeps({
        currentSession: async () => undefined,
        cleanRepliesForSender: async (sid: string) => { cleaned.push(sid); return 0; },
      });
      const res = await sendWithReply({ session, message: "hi", deps });
      expect(res.success).toBe(true);
      expect(cleaned).toHaveLength(0);
    });
  });

  it("forwards the sender identity so receivers can attribute and reply", async () => {
    const calls: unknown[] = [];
    const deliver = async (_s: LiveSession, _b: string, msgId: string, opts?: unknown) => {
      calls.push(opts);
      return msgId;
    };

    const withSender = makeDeps({
      deliver,
      currentSession: async () => ({
        pid: 7,
        sessionId: "sender-session",
        name: "sender",
        cwd: "/tmp/proj",
        messagingSocketPath: "/tmp/sender.sock",
      } as LiveSession),
    });
    await sendWithReply({ session, message: "hi", oneWay: true, deps: withSender.deps });

    const withoutSender = makeDeps({ deliver, currentSession: async () => undefined });
    await sendWithReply({ session, message: "hi", oneWay: true, deps: withoutSender.deps });

    expect(calls).toEqual([
      { sender: { socketPath: "/tmp/sender.sock", sessionId: "sender-session", name: "sender" } },
      { sender: undefined },
    ]);
  });
});

describe("sendWithReply priority", () => {
  const session = { pid: 42, sessionId: "target", name: "target", cwd: "/tmp", messagingSocketPath: "/tmp/t.sock" } as LiveSession;

  it("passes a priority to deliver only when the caller asks", async () => {
    await named("leaves priority unset for ordinary sends (deliver defaults to next)", async () => {
      const calls: unknown[] = [];
      const deps = {
        findReply: async () => undefined,
        recordReply: async () => {},
        cleanRepliesForSender: async () => 0,
        currentSession: async () => undefined,
        liveSessions: async () => [],
        deliver: async (_s: LiveSession, _b: string, msgId?: string, d?: unknown) => {
          calls.push(d);
          return msgId ?? "generated-msg-id";
        },
        label: (s: LiveSession) => s.name ?? `pid-${s.pid}`,
      };
      await sendWithReply({ session, message: "hi", oneWay: true, deps });
      expect(calls).toEqual([{ sender: undefined }]);
    });
    await named("passes priority now through to deliver when the caller asks", async () => {
      const calls: unknown[] = [];
      const deps = {
        findReply: async () => undefined,
        recordReply: async () => {},
        cleanRepliesForSender: async () => 0,
        currentSession: async () => undefined,
        liveSessions: async () => [],
        deliver: async (_s: LiveSession, _b: string, msgId?: string, d?: unknown) => {
          calls.push(d);
          return msgId ?? "generated-msg-id";
        },
        label: (s: LiveSession) => s.name ?? `pid-${s.pid}`,
      };
      await sendWithReply({ session, message: "stop", oneWay: true, priority: "now", deps });
      expect(calls).toEqual([{ sender: undefined, priority: "now" }]);
    });
  });
});

// Three quick sends ('1','2','3') to a busy session must all survive. They used
// to be folded into the running turn (absorbed_mid_turn) and answered at best
// as meta attachments; now they are held on the sender side and delivered once
// the session is idle, each as its own turn.

const hqSession = (status: string, overrides: Partial<LiveSession> = {}): LiveSession => ({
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
  it("holds every send to a busy or waiting session without ever interrupting", async () => {
    await named("holds every send to a busy session without ever interrupting", async () => {
      const log: string[] = [];
      const d = depsWithInterruptSpy(log);
      for (const m of ["1", "2", "3"]) {
        const res = await sendWithReply({ session: hqSession("busy"), message: m, oneWay: true, deps: d });
        expect(res.success).toBe(true);
      }
      // Nothing went into the running turn, nothing was cut by an interrupt, and
      // all three wait in the hold queue in order.
      expect(log).toEqual([]);
      expect((await listPending(1)).map((i) => i.body)).toEqual(["1", "2", "3"]);
    });
    await named("tells the busy sender the message is queued for delivery when idle, with its queue id", async () => {
      const res = await sendWithReply({ session: hqSession("busy"), message: "1", oneWay: true, deps: holdDeps([]) });
      expect(res.success).toBe(true);
      expect(res.message).toContain("Queued");
      expect(res.message).toContain("delivered when the session is idle");
      expect(res.message).toContain("queue id");
      // It is not claimed to be delivered into the running turn.
      expect(res.message).not.toContain("absorbed_mid_turn");
    });
    await named("holds for a waiting session too", async () => {
      const res = await sendWithReply({ session: hqSession("waiting", { pid: 2 }), message: "1", oneWay: true, deps: holdDeps([]) });
      expect(res.message).toContain("delivered when the session is idle");
      expect((await listPending(2)).map((i) => i.body)).toEqual(["1"]);
    });
    await named("does not interrupt a waiting session either", async () => {
      const log: string[] = [];
      const res = await sendWithReply({ session: hqSession("waiting", { pid: 3 }), message: "1", oneWay: true, deps: depsWithInterruptSpy(log) });
      expect(res.success).toBe(true);
      expect(log).toEqual([]);
    });
  });

  it("delivers an idle session's message directly, with no queue note", async () => {
    const log: string[] = [];
    const res = await sendWithReply({ session: hqSession("idle"), message: "1", oneWay: true, deps: holdDeps(log) });
    expect(res.success).toBe(true);
    expect(res.message).not.toContain("queue id");
    expect(log).toEqual(["deliver:1"]);
  });
});

describe("a send to a target whose queue is held", () => {
  it("is held instead of delivered, even though the session reads idle", async () => {
    // A target mid-interrupt reads idle because stopping its turn is what made
    // it read that way. Delivering here would restart the session the stop is
    // still landing on - and SIGCONT a frozen one on the way in.
    const log: string[] = [];
    await holdTargetQueue(11);
    const res = await sendWithReply({
      session: hqSession("idle", { pid: 11 }),
      message: "after the interrupt",
      oneWay: true,
      deps: holdDeps(log),
    });
    expect(res.success).toBe(true);
    expect(log).toEqual([]);
    expect((await listPending(11)).map((i) => i.body)).toEqual(["after the interrupt"]);
    expect(res.message).toContain("being interrupted");
    // There is no resume to point at any more: the interrupt that raised the
    // gate discards what it was holding - but a send after the discard survives,
    // so the advice is to check the queue first rather than risk a duplicate.
    expect(res.message).toContain("check use-code-cli send-hold before sending it again");
    expect(res.message).not.toContain("--resume");
  });

  it("starts no drainer for it: the interrupt that raised the gate clears it", async () => {
    const started: number[] = [];
    await holdTargetQueue(12);
    await sendWithReply({
      session: hqSession("idle", { pid: 12 }),
      message: "held",
      oneWay: true,
      deps: { ...holdDeps([]), startHoldDrainer: (pid) => { started.push(pid); return undefined; } },
    });
    expect(started).toEqual([]);
  });
});
