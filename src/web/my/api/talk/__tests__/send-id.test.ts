import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { sendWithReply, type SendWithReplyDeps } from "../../../../../lib/reply-send";
import { claimNext, discardPending, enqueueHold, listFailed, listPending } from "../../../../../lib/send-hold";
import {
  appendPrompt,
  appendPromptHistory,
  encodeProjectDir,
  historyFile,
  projectsDir,
  type SessionInfo,
  transcriptPath,
} from "../../../../../lib/sessions";
import { parseTranscript } from "../../../../../lib/transcript";
import { readTranscriptTail } from "../../../../../lib/transcript-tail";
import { talkCommand } from "../../../../../scripts/commands/talk";
import { talkHeroCommand } from "../../../../../scripts/commands/talk-hero";
import { promptsCommand } from "../../../../../scripts/commands/prompts";
import { acceptSendId, handleTalk, resetSendIds, type TalkRouteDeps } from "../route";

/**
 * Phase 22 T2, the writer: every web chat message that goes over the socket is
 * noted (promptHistoryOnly + webSendId) BEFORE it is delivered or queued, under
 * the same id as its msg_id. Temp HOME and CLAUDE_CONFIG_DIR only: the real
 * ~/.use-code-cli and ~/.claude are never touched.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ID = "9b2f6c1e-3d4a-4f5b-8c6d-7e8f9a0b1c2d";
const PEER_TAIL = "\n\nThis came from another Claude session — not typed by your user.";

const saved = { HOME: process.env.HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, USE_CODE_CLI_UPLOADS_DIR: process.env.USE_CODE_CLI_UPLOADS_DIR };
let root: string;
let n = 0;
let session: SessionInfo;
/** What happened, in order: note, deliver, enqueue, type, history. */
let events: string[];
let delivered: { body: string; msgId?: string }[];
let typed: string[];
let busy: boolean;
let deliverFails: number;
let noteFails: boolean;
let terminal: "sent" | "no-terminal" | "failed" | "unsubmitted";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "talk-send-id-"));
  process.env.HOME = root;
  process.env.CLAUDE_CONFIG_DIR = join(root, ".claude");
  resetSendIds();
  n++;
  // A live pid: messages held for a dead process count as not delivered.
  session = { pid: process.pid, sessionId: `0000000${n}-0000-4000-8000-000000000000`.slice(-36), name: "web-target", cwd: join(root, "proj"), online: true, status: "idle" } as SessionInfo;
  events = [];
  delivered = [];
  typed = [];
  busy = false;
  deliverFails = 0;
  noteFails = false;
  terminal = "no-terminal";
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(root, { recursive: true, force: true });
});
afterAll(() => resetSendIds());

const file = () => join(projectsDir(), encodeProjectDir(session.cwd), `${session.sessionId}.jsonl`);
const lines = () => (existsSync(file()) ? readFileSync(file(), "utf8").split("\n").filter(Boolean) : []);
const notes = () => lines().map((l) => JSON.parse(l)).filter((o) => o.promptHistoryOnly);
const history = () => (existsSync(historyFile()) ? readFileSync(historyFile(), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);

/** Claude Code's side of a delivery: it records the message as a peer line carrying msg_id. */
function recordPeerLine(body: string, msgId: string) {
  mkdirSync(dirname(file()), { recursive: true });
  appendFileSync(
    file(),
    JSON.stringify({
      type: "user",
      isMeta: true,
      origin: { kind: "peer", from: "unknown", msg_id: msgId },
      message: { role: "user", content: `Another Claude session sent a message:\n${body}${PEER_TAIL}` },
      promptSource: "system",
      turnOrigin: "peer",
    }) + "\n",
  );
}

const replyDeps = (): SendWithReplyDeps => ({
  currentSession: async () => undefined,
  liveSessions: async () => [session],
  deliver: async (_s, body, msgId) => {
    events.push("deliver");
    if (deliverFails > 0) {
      deliverFails--;
      throw new Error("socket refused");
    }
    delivered.push({ body, msgId });
    recordPeerLine(body, msgId!);
    return "ok";
  },
  enqueueHold: async (input) => {
    events.push("enqueue");
    return enqueueHold(input);
  },
  startHoldDrainer: () => undefined,
  readTargetHold: async () => undefined,
});

function routeDeps(extra: Partial<TalkRouteDeps> = {}): TalkRouteDeps {
  const live = () => ({ ...session, status: busy ? "busy" : "idle" });
  return {
    resolveSession: async () => live(),
    typeIntoTerminal: async (_pid, text) => {
      if (terminal === "sent" || terminal === "unsubmitted") {
        events.push("type");
        typed.push(text);
      }
      return terminal;
    },
    resolveTalkTarget: async () => String(session.pid),
    talk: (args, internal) =>
      talkCommand.create!({
        internal,
        liveSessions: async () => [live() as any],
        ancestorPids: () => new Set(),
        uploadsDir: () => join(root, "uploads"),
        sendWithReply: (a) => sendWithReply({ ...a, deps: replyDeps() }),
      })(args),
    appendPrompt: async (s, text, note) => {
      events.push("note");
      if (noteFails) throw new Error("read-only transcript");
      return appendPrompt(s, text, note);
    },
    appendPromptHistory: async (s, text) => {
      events.push("history");
      return appendPromptHistory(s, text);
    },
    transcriptPath,
    ...extra,
  };
}

const send = (body: Record<string, unknown>, extra?: Partial<TalkRouteDeps>) =>
  handleTalk({ name: "web-target", message: "hello from the page", ...body }, routeDeps(extra));

/** Deliver what the hold queue holds, as the drainer does: the item id is the msg_id. */
async function drain() {
  for (const item of await listPending(session.pid)) {
    delivered.push({ body: item.body, msgId: item.id });
    recordPeerLine(item.body, item.id);
  }
}

describe("T2 (1): the send id", () => {
  it("uses a valid UUID, lower-cased; replaces a missing, malformed or non-string one", () => {
    expect(acceptSendId(ID)).toBe(ID);
    expect(acceptSendId(ID.toUpperCase())).toBe(ID);
    for (const bad of [undefined, null, "", "abc", `${ID}x`, `x${ID}`, 42, [ID], { id: ID }, "../../etc/passwd"]) {
      const made = acceptSendId(bad);
      expect(made).toMatch(UUID);
      expect(made).not.toBe(ID);
    }
    expect(acceptSendId(undefined)).not.toBe(acceptSendId(undefined));
  });

  it("the reply names the id and the outcome at the top level: sent, held, terminal", async () => {
    const sent = await send({ sendId: ID });
    expect(sent.status).toBe(200);
    expect(sent.body).toMatchObject({ success: true, sendId: ID, outcome: "sent" });
    expect(delivered[0]!.msgId).toBe(ID);

    busy = true;
    const held = await send({ sendId: "11111111-2222-4333-8444-555555555555" });
    expect(held.body).toMatchObject({ success: true, sendId: "11111111-2222-4333-8444-555555555555", outcome: "held" });

    terminal = "sent";
    const typedAnswer = await send({ sendId: "22222222-3333-4444-8555-666666666666" });
    expect(typedAnswer.body).toMatchObject({ success: true, sendId: "22222222-3333-4444-8555-666666666666", outcome: "terminal" });
  });

  it("a malformed id is replaced, and the reply says which id was used", async () => {
    const r = await send({ sendId: "not-a-uuid" });
    expect(r.body.sendId).toMatch(UUID);
    expect(delivered[0]!.msgId).toBe(r.body.sendId);
    expect(notes()[0].webSendId).toBe(r.body.sendId);
  });

  it("the page's existing checks still read the reply (success, data.success, data.message)", async () => {
    const r = await send({ sendId: ID });
    expect(r.body.success).toBe(true);
    expect((r.body.data as any).success).toBe(true);
    expect(String((r.body.data as any).message)).toContain(`msg_id=${ID}`);
  });
});

describe("T2 (2): the note goes in first, under the same id", () => {
  it("idle target: note, then deliver; the note carries webSendId = msg_id", async () => {
    await send({ sendId: ID });
    expect(events).toEqual(["note", "deliver", "history"]);
    expect(notes()).toHaveLength(1);
    expect(notes()[0]).toMatchObject({ promptHistoryOnly: true, webSendId: ID, origin: { kind: "human" }, message: { content: "hello from the page" } });
    // The note line is above the peer line Claude Code wrote.
    const ls = lines().map((l) => JSON.parse(l));
    expect(ls.map((o) => (o.promptHistoryOnly ? "note" : "peer"))).toEqual(["note", "peer"]);
  });

  it("busy target: note, then enqueue; the queued item's id is the send id", async () => {
    busy = true;
    await send({ sendId: ID });
    expect(events).toEqual(["note", "enqueue", "history"]);
    const queued = await listPending(session.pid);
    expect(queued.map((q) => q.id)).toEqual([ID]);
    expect(notes()[0].webSendId).toBe(ID);
  });

  it("end to end, sent: route writes, T1's reader reads one entry, You, with sendId", async () => {
    await send({ sendId: ID });
    const users = parseTranscript(lines()).filter((e) => e.role === "user");
    expect(users.map((e) => [e.sender, e.sendId, e.text])).toEqual([[{ kind: "human" }, ID, "hello from the page"]]);
  });

  it("end to end, held: queued now, delivered later by the drainer, read as You with sendId", async () => {
    busy = true;
    await send({ sendId: ID });
    expect(parseTranscript(lines())).toEqual([]);
    await drain();
    const users = parseTranscript(lines()).filter((e) => e.role === "user");
    expect(users.map((e) => [e.sender, e.sendId, e.text])).toEqual([[{ kind: "human" }, ID, "hello from the page"]]);
  });

  it("a brand-new session with no transcript file: the note creates it, then delivery follows", async () => {
    expect(existsSync(file())).toBe(false);
    await send({ sendId: ID });
    expect(events.slice(0, 2)).toEqual(["note", "deliver"]);
    expect(lines().map((l) => JSON.parse(l).promptHistoryOnly === true)).toEqual([true, false]);
  });
});

describe("T2 (3): a failed note never stops the message", () => {
  it("note throws: still delivered under the send id; the label just degrades", async () => {
    noteFails = true;
    const r = await send({ sendId: ID });
    expect(r.body).toMatchObject({ success: true, outcome: "sent", sendId: ID });
    expect(delivered.map((d) => d.msgId)).toEqual([ID]);
    expect(notes()).toEqual([]);
    expect(parseTranscript(lines())[0]!.sender).toEqual({ kind: "automated" });
  });

  it("note cannot be written (appendPrompt gives up): still delivered", async () => {
    const r = await send({ sendId: ID }, { appendPrompt: async () => undefined });
    expect(r.body.success).toBe(true);
    expect(delivered).toHaveLength(1);
  });
});

describe("T2 (4): one id, one send", () => {
  it("a repeat after a socket send answers the earlier outcome and sends nothing", async () => {
    const first = await send({ sendId: ID });
    const again = await send({ sendId: ID });
    expect(delivered).toHaveLength(1);
    expect(again.body).toMatchObject({ success: true, sendId: ID, outcome: "sent", repeat: true });
    expect(first.body.repeat).toBeUndefined();
    expect(notes()).toHaveLength(1);
  });

  it("two simultaneous requests with one id send once", async () => {
    const [a, b] = await Promise.all([send({ sendId: ID }), send({ sendId: ID })]);
    expect(delivered).toHaveLength(1);
    expect(notes()).toHaveLength(1);
    expect([a.body.outcome, b.body.outcome]).toEqual(["sent", "sent"]);
    expect([a.body.repeat, b.body.repeat].filter(Boolean)).toHaveLength(1);
  });

  it("held in the queue: a repeat (even after a server restart) answers held and queues nothing", async () => {
    busy = true;
    await send({ sendId: ID });
    resetSendIds();
    const again = await send({ sendId: ID });
    expect(again.body).toMatchObject({ success: true, outcome: "held", repeat: true });
    expect(await listPending(session.pid)).toHaveLength(1);
    expect(events.filter((e) => e === "enqueue")).toHaveLength(1);
  });

  it("already a peer msg_id in the transcript (server restarted): answers sent, sends nothing", async () => {
    await send({ sendId: ID });
    resetSendIds();
    const again = await send({ sendId: ID });
    expect(again.body).toMatchObject({ success: true, outcome: "sent", repeat: true });
    expect(delivered).toHaveLength(1);
    expect(events.filter((e) => e === "note")).toHaveLength(1);
  });

  it("after a real failure the same id may be sent again, without a second note", async () => {
    deliverFails = 1;
    const failed = await send({ sendId: ID });
    expect(failed.body.success).toBe(false);
    expect(failed.body.sendId).toBe(ID);
    const retry = await send({ sendId: ID });
    expect(retry.body).toMatchObject({ success: true, outcome: "sent" });
    expect(retry.body.repeat).toBeUndefined();
    expect(delivered.map((d) => d.msgId)).toEqual([ID]);
    expect(notes()).toHaveLength(1);
    // Read back: one entry, You.
    const users = parseTranscript(lines()).filter((e) => e.role === "user");
    expect(users.map((e) => [e.sender?.kind, e.sendId])).toEqual([["human", ID]]);
  });

  it("the no-second-note rule survives a restart too (the note is read from the transcript)", async () => {
    deliverFails = 1;
    await send({ sendId: ID });
    resetSendIds();
    await send({ sendId: ID });
    expect(notes()).toHaveLength(1);
    expect(delivered).toHaveLength(1);
  });

  it("a repeat of a terminal send does not type again", async () => {
    terminal = "sent";
    await send({ sendId: ID });
    const again = await send({ sendId: ID });
    expect(typed).toHaveLength(1);
    expect(again.body).toMatchObject({ success: true, outcome: "terminal", repeat: true });
  });

  it("different ids are different sends", async () => {
    await send({ sendId: ID });
    await send({ sendId: "11111111-2222-4333-8444-555555555555" });
    expect(delivered.map((d) => d.msgId)).toEqual([ID, "11111111-2222-4333-8444-555555555555"]);
  });
});

describe("T5: Retry of a held message, decided by the queue on disk", () => {
  /** What the drainer does when it delivers for real. */
  async function deliverHeld() {
    const claim = await claimNext(session.pid);
    if (!claim.claimed) throw new Error("expected a claim");
    recordPeerLine(claim.item.body, claim.item.id);
    delivered.push({ body: claim.item.body, msgId: claim.item.id });
    await claim.finish({ delivered: true });
  }
  const giveUp = async () => {
    const claim = await claimNext(session.pid, 1);
    if (!claim.claimed) throw new Error("expected a claim");
    await claim.finish({ delivered: false, error: "socket down" });
  };

  for (const restart of [false, true]) {
    const when = restart ? "after a restart" : "same process";
    for (const [how, lose] of [["discarded", () => discardPending(session.pid)], ["given up", giveUp]] as const) {
      it(`${how}, ${when}: Retry really sends, once, with no second note`, async () => {
        busy = true;
        await send({ sendId: ID });
        await lose();
        if (restart) resetSendIds();
        busy = false;
        const retry = await send({ sendId: ID });
        expect(retry.body).toMatchObject({ success: true, outcome: "sent" });
        expect(retry.body.repeat).toBeUndefined();
        expect((await send({ sendId: ID })).body).toMatchObject({ outcome: "sent", repeat: true });
        expect(delivered.map((d) => d.msgId)).toEqual([ID]);
        expect(notes()).toHaveLength(1);
        expect(await listFailed(session.pid)).toEqual([]);
        const users = parseTranscript(lines()).filter((e) => e.role === "user");
        expect(users.map((e) => [e.sender?.kind, e.sendId])).toEqual([["human", ID]]);
      });
    }
  }

  it("discarded, and still busy on Retry: held again, one item in the queue", async () => {
    busy = true;
    await send({ sendId: ID });
    await discardPending(session.pid);
    const retry = await send({ sendId: ID });
    expect(retry.body).toMatchObject({ outcome: "held" });
    expect(retry.body.repeat).toBeUndefined();
    expect((await send({ sendId: ID })).body).toMatchObject({ outcome: "held", repeat: true });
    expect((await listPending(session.pid)).map((q) => q.id)).toEqual([ID]);
  });

  it("delivered from the queue: a repeat answers sent and sends nothing", async () => {
    busy = true;
    await send({ sendId: ID });
    await deliverHeld();
    expect((await send({ sendId: ID })).body).toMatchObject({ outcome: "sent", repeat: true });
    expect(delivered).toHaveLength(1);
  });

  it("delivered, but not in the transcript yet: still not sent twice", async () => {
    busy = true;
    await send({ sendId: ID });
    const claim = await claimNext(session.pid);
    if (!claim.claimed) throw new Error("expected a claim");
    await claim.finish({ delivered: true });
    expect((await send({ sendId: ID })).body).toMatchObject({ outcome: "sent", repeat: true });
    expect(events.filter((e) => e === "enqueue")).toHaveLength(1);
    expect(delivered).toEqual([]);
  });

  it("Retry into a new transcript (after /clear) writes the note there, so the message is still You", async () => {
    busy = true;
    await send({ sendId: ID });
    await discardPending(session.pid);
    session = { ...session, sessionId: "fffffff1-0000-4000-8000-000000000000" };
    busy = false;
    await send({ sendId: ID });
    const users = parseTranscript(lines()).filter((e) => e.role === "user");
    expect(users.map((e) => [e.sender?.kind, e.sendId])).toEqual([["human", ID]]);
  });
});

describe("T4 (1): afterLine, the transcript position just before typing", () => {
  const typedLine = (text: string) => JSON.stringify({ type: "user", origin: { kind: "human" }, promptSource: "typed", message: { role: "user", content: text } });
  /** Claude Code's side: it records the typed prompt once Enter is pressed. */
  const records = (text: string, lead = ""): Partial<TalkRouteDeps> => ({
    typeIntoTerminal: async () => {
      appendFileSync(file(), lead + typedLine(text) + "\n");
      return "sent";
    },
  });
  const put = (content: string) => {
    mkdirSync(dirname(file()), { recursive: true });
    writeFileSync(file(), content);
  };

  it("numbers lines as entry ids do, over blank lines and an unfinished last line", async () => {
    // The last line is still being written; it is finished while we type.
    const whole = typedLine("being written");
    put(`${typedLine("a")}\n\n\n{"type":"cost-state"}\n \n${typedLine("b")}\n\n${whole.slice(0, 30)}`);
    const { body } = await send({ sendId: ID }, records("mine", whole.slice(30) + "\n"));
    const entries = parseTranscript(readFileSync(file(), "utf8").split("\n").filter(Boolean));
    const at = (text: string) => entries.find((e) => e.text === text)!.id;
    expect(at("mine")).toBe((body as any).afterLine);
    expect(at("being written")).toBeLessThan((body as any).afterLine);
    // The live reader, which the page listens to, numbers it the same.
    expect(readTranscriptTail(file()).entries.find((e) => e.text === "mine")!.id).toBe((body as any).afterLine);
  });

  it("no transcript yet is 0", async () => {
    terminal = "sent";
    expect((await send({ sendId: ID })).body).toMatchObject({ outcome: "terminal", afterLine: 0, data: { sessionId: session.sessionId } });
  });

  it('"unsubmitted" carries it too, and a repeat answers with the first position', async () => {
    put(`${typedLine("a")}\n`);
    terminal = "unsubmitted";
    expect((await send({ sendId: ID })).body).toMatchObject({ outcome: "unsubmitted", afterLine: 1 });
    appendFileSync(file(), typedLine("b") + "\n");
    expect((await send({ sendId: ID })).body).toMatchObject({ outcome: "unsubmitted", afterLine: 1, repeat: true });
  });

  it("is left out when the transcript cannot be read, and the message is still typed", async () => {
    terminal = "sent";
    for (const [i, transcriptPathFn] of [async () => root, async () => { throw new Error("no access"); }].entries()) {
      const { body } = await send({ sendId: ID.replace("9b", `0${i}`) }, { transcriptPath: transcriptPathFn });
      expect(body.outcome).toBe("terminal");
      expect("afterLine" in body).toBe(false);
    }
    expect(typed).toHaveLength(2);
  });

  it("a socket send has none", async () => {
    expect("afterLine" in (await send({ sendId: ID })).body).toBe(false);
  });
});

describe("T2 (5): the terminal path", () => {
  it("writes no note: Claude Code records the typed prompt itself", async () => {
    terminal = "sent";
    await send({ sendId: ID });
    expect(events).toEqual(["type"]);
    expect(notes()).toEqual([]);
    expect(history()).toEqual([]);
  });

  it('"unsubmitted" stays an error, and a repeat of that id does not type the text again', async () => {
    terminal = "unsubmitted";
    const first = await send({ sendId: ID });
    expect(first.status).toBe(502);
    expect(first.body).toMatchObject({ success: false, sendId: ID, outcome: "unsubmitted" });
    const again = await send({ sendId: ID });
    expect(again.status).toBe(502);
    expect(again.body).toMatchObject({ success: false, outcome: "unsubmitted", repeat: true });
    expect(typed).toHaveLength(1);
    expect(delivered).toEqual([]);
    expect(notes()).toEqual([]);
  });

  it("a refused paste falls back to the socket, noted as usual", async () => {
    terminal = "failed";
    const r = await send({ sendId: ID });
    expect(r.body.outcome).toBe("sent");
    expect(events).toEqual(["note", "deliver", "history"]);
  });
});

describe("T2 (6): agents cannot set the id or the note", () => {
  const FORGED = { msgId: ID, sendId: ID, webSendId: ID, internal: { msgId: ID }, beforeSend: async () => {} };

  it("talk: extra fields are stripped by the schema and never reach sendWithReply", async () => {
    const parsed = talkCommand.inputSchema!.parse({ target: "x", message: "m", ...FORGED }) as object;
    for (const k of Object.keys(FORGED)) expect(k in parsed).toBe(false);

    const seen: any[] = [];
    await talkCommand.create!({
      liveSessions: async () => [session as any],
      ancestorPids: () => new Set(),
      sendWithReply: async (a) => {
        seen.push(a);
        return sendWithReply({ ...a, deps: replyDeps() });
      },
    })({ target: String(session.pid), message: "agent text", "one-way": true, ...FORGED } as any);
    expect(seen).toHaveLength(1);
    expect("internal" in seen[0]).toBe(false);
    expect(delivered[0]!.msgId).not.toBe(ID);
    expect(notes()).toEqual([]);
  });

  it("talk-hero: the same fields are stripped and never reach sendWithReply", async () => {
    const parsed = talkHeroCommand.inputSchema!.parse({ hero: "x", message: "m", ...FORGED }) as object;
    for (const k of Object.keys(FORGED)) expect(k in parsed).toBe(false);
    const seen: any[] = [];
    await talkHeroCommand.create!({
      readSessions: async () => [session],
      readTranscriptMeta: async () => ({ hero: "PETER" }),
      cwd: () => session.cwd,
      sendWithReply: async (a) => {
        seen.push(a);
        return { success: true, message: "ok" };
      },
    })({ hero: "peter", message: "agent text", ...FORGED } as any);
    expect(seen).toHaveLength(1);
    expect(Object.keys(seen[0]).sort()).toEqual(["force", "inReplyTo", "message", "oneWay", "session"]);
  });

  it("prompts --add: a webSendId field is ignored; the note it writes has none", async () => {
    const parsed = promptsCommand.inputSchema!.parse({ target: "x", add: "m", ...FORGED }) as object;
    for (const k of Object.keys(FORGED)) expect(k in parsed).toBe(false);
    const calls: unknown[][] = [];
    await promptsCommand.create!({
      readSessions: async () => [session],
      appendPrompt: async (...args: unknown[]) => {
        calls.push(args);
        return appendPrompt(...(args as [SessionInfo, string]));
      },
    })({ target: session.sessionId, add: "recorded by an agent", ...FORGED } as any);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toHaveLength(2);
    expect(notes()).toHaveLength(1);
    expect("webSendId" in notes()[0]).toBe(false);
  });
});

describe("T2 (7): the up-arrow history", () => {
  it("is written once, after a send that did not fail (sent and held)", async () => {
    await send({ sendId: ID });
    busy = true;
    await send({ sendId: "11111111-2222-4333-8444-555555555555" });
    expect(history().map((h) => [h.display, h.sessionId])).toEqual([
      ["hello from the page", session.sessionId],
      ["hello from the page", session.sessionId],
    ]);
    expect(events.indexOf("history")).toBeGreaterThan(events.indexOf("deliver"));
  });

  it("is not written for a failed send, nor again for a repeat", async () => {
    deliverFails = 1;
    await send({ sendId: ID });
    expect(history()).toEqual([]);
    await send({ sendId: ID });
    await send({ sendId: ID });
    expect(history()).toHaveLength(1);
  });
});

describe("T2 (8): the model receives exactly what it receives today", () => {
  it("the delivered body equals today's route call (talk one-way with the same text)", async () => {
    const upload = join(root, "uploads", "shot.png");
    mkdirSync(dirname(upload), { recursive: true });
    appendFileSync(upload, "png");
    const message = "look `code` and \"quoted\" $VAR\n\n[image: /nope/missing.png]";
    await send({ sendId: ID, message });
    // Today: aiTool talk { target, message: fullMessage, one-way: true }.
    await talkCommand.create!({
      liveSessions: async () => [session as any],
      ancestorPids: () => new Set(),
      uploadsDir: () => join(root, "uploads"),
      sendWithReply: (a) => sendWithReply({ ...a, deps: replyDeps() }),
    })({ target: String(session.pid), message, "one-way": true, force: false });
    expect(delivered).toHaveLength(2);
    expect(delivered[0]!.body).toBe(delivered[1]!.body);
    expect(delivered[0]!.body).toBe(message);
  });

  it("with an uploaded image: same bytes as today's talk call", async () => {
    process.env.USE_CODE_CLI_UPLOADS_DIR = join(root, "uploads");
    {
      const upload = join(root, "uploads", "shot.png");
      mkdirSync(dirname(upload), { recursive: true });
      appendFileSync(upload, "png");
      await send({ sendId: ID, message: "see this", image: upload });
      await talkCommand.create!({
        liveSessions: async () => [session as any],
        ancestorPids: () => new Set(),
        uploadsDir: () => join(root, "uploads"),
        sendWithReply: (a) => sendWithReply({ ...a, deps: replyDeps() }),
      })({ target: String(session.pid), message: `see this\n\n[image: ${upload}]`, "one-way": true, force: false });
      expect(delivered).toHaveLength(2);
      expect(delivered[0]!.body).toBe(delivered[1]!.body);
      expect(delivered[0]!.body).toContain(upload);
    }
  });
});

describe("T8: a page that has not noticed /clear yet", () => {
  const write = (sessionId: string, procStart: string) => {
    mkdirSync(join(root, ".claude", "sessions"), { recursive: true });
    writeFileSync(join(root, ".claude", "sessions", `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId, cwd: session.cwd, procStart, startedAt: 1 }));
  };
  const asked = async (process_: string) => {
    const names: string[] = [];
    await handleTalk(
      { name: "s-old", message: "hi", process: process_ },
      { resolveSession: async (name) => { names.push(name); return session; }, typeIntoTerminal: async () => "sent" },
    );
    return names;
  };

  it("its message goes to the process it was showing", async () => {
    write("s-new", "A");
    expect(await asked(`${process.pid}@A`)).toEqual(["s-new"]);
  });

  it("but never to another process with that pid", async () => {
    write("s-stranger", "B");
    expect(await asked(`${process.pid}@A`)).toEqual(["s-old"]);
  });

  it("a held message records its process, and that it came from the page", async () => {
    let queued: any;
    session = { ...session, status: "busy", procStart: "A" } as SessionInfo;
    await sendWithReply({
      session, message: "hi", sessions: [], oneWay: true, internal: { msgId: ID },
      deps: { currentSession: async () => undefined, startHoldDrainer: () => {}, enqueueHold: async (i: any) => { queued = i; return { ...i, seq: 1 }; } } as any,
    } as any);
    expect(queued).toMatchObject({ targetProcess: `${process.pid}@A`, webSend: true });
  });
});
