import { afterAll, describe, expect, it } from "bun:test";
import { appendFileSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { senderLabel } from "../message-sender";
import { emptyTranscriptMemory, parseTranscript, type TranscriptEntry } from "../transcript";
import { readTranscriptTail, type TranscriptTailState } from "../transcript-tail";

/**
 * Phase 22 T1: a peer message whose msg_id our own note recorded is the
 * person's own web send. The fixture holds real Claude Code 2.1.352 line
 * shapes (experiment of 2026-12-26) with private text, paths and names
 * replaced: typed, control peer (no note), idle peer, busy peer, absorbed
 * peer (queued_command), named peer, status report.
 */
const FIXTURE = readFileSync(join(import.meta.dir, "fixtures", "web-send-id.jsonl"), "utf8").split("\n").filter(Boolean);
const CONTROL = "63dcf95a-d5d6-426e-8168-0187ab734537";
const IDLE = "330db70d-5bee-4446-932d-08ce5b6eb677";
const BUSY = "ddfbe219-94aa-4d88-8ba7-154c164d3019";
const ABSORBED = "e1cdade7-275e-4b99-a87a-acda7958d1b0";

const obj = (l: string) => JSON.parse(l);
const find = (pred: (o: any) => boolean) => FIXTURE.find((l) => pred(obj(l)))!;
const noteOf = (id: string) => find((o) => o.webSendId === id);
const peerOf = (id: string) => find((o) => o.type === "user" && o.origin?.msg_id === id);
const queuedOf = (id: string) => find((o) => o.attachment?.origin?.msg_id === id);
const typedLine = find((o) => o.origin?.kind === "human" && !o.promptHistoryOnly);
const namedLine = find((o) => o.origin?.name === "po-sample");
const statusLine = find((o) => o.type === "user" && String(o.message.content).includes("[Automated status report]"));

/** A copy of a recorded user line with other content (and a fresh uuid). */
function withContent(line: string, content: unknown, patch: Record<string, unknown> = {}): string {
  const o = obj(line);
  if (o.attachment) o.attachment.prompt = content;
  else o.message.content = content;
  return JSON.stringify({ ...o, uuid: crypto.randomUUID(), ...patch });
}

const users = (es: TranscriptEntry[]) => es.filter((e) => e.role === "user");
const labels = (es: TranscriptEntry[]) => users(es).map((e) => [senderLabel(e.sender), e.text, e.sendId ?? null]);
/** Everything a browser sees of an entry that the label work could change. */
const view = (es: TranscriptEntry[]) => es.map((e) => ({ role: e.role, id: e.id, text: e.text, sender: e.sender, sendId: e.sendId }));

const dir = mkdtempSync(join(tmpdir(), "web-send-id-"));
let fileNo = 0;
const freshPath = () => join(dir, `t${fileNo++}.jsonl`);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** The live reader over `batches`, each appended to the file before one tail read. */
function readLive(batches: string[][]): TranscriptEntry[] {
  const path = freshPath();
  writeFileSync(path, "");
  let state: TranscriptTailState | undefined;
  const out: TranscriptEntry[] = [];
  for (const batch of batches) {
    if (batch.length) appendFileSync(path, batch.map((l) => l + "\n").join(""));
    const r = readTranscriptTail(path, state);
    out.push(...r.entries);
    state = r.state;
  }
  return out;
}

describe("T1 (a): a noted peer line is the person's own", () => {
  it("idle shape: note + peer line → one entry, human, with sendId, wrapper cleaned", () => {
    const es = parseTranscript([noteOf(IDLE), peerOf(IDLE)]);
    expect(es).toHaveLength(1);
    expect(es[0]!.sender).toEqual({ kind: "human" });
    expect(es[0]!.sendId).toBe(IDLE);
    expect(es[0]!.text).toBe("Idle web send.");
    // The entry is the peer line (index 1); the note never renders.
    expect(es[0]!.id).toBe(1);
  });

  it("absorbed shape (queued_command): note + attachment → one entry, human, with sendId", () => {
    const es = parseTranscript([noteOf(ABSORBED), queuedOf(ABSORBED)]);
    expect(es).toHaveLength(1);
    expect(es[0]!.sender).toEqual({ kind: "human" });
    expect(es[0]!.sendId).toBe(ABSORBED);
    expect(es[0]!.text).toBe("Absorbed web send.");
  });

  it("the whole recorded run: only the noted ids become You; every other sender is as before", () => {
    expect(labels(parseTranscript(FIXTURE))).toEqual([
      ["❯ You", "Typed in the terminal.", null],
      ["🤖 Automated", "Control message, no note.", null],
      ["❯ You", "Idle web send.", IDLE],
      ["❯ You", "Busy web send.", BUSY],
      ["❯ You", "Absorbed web send.", ABSORBED],
      ["📨 From po-sample", "A named peer asks for something.", null],
      expect.arrayContaining(["⚙ Status report · sample-agent", null]),
    ]);
  });

  it("without the notes the same lines read exactly as today", () => {
    const noNotes = FIXTURE.filter((l) => !obj(l).promptHistoryOnly);
    const es = parseTranscript(noNotes);
    expect(es.some((e) => e.sendId)).toBe(false);
    expect(labels(es).map((l) => l[0])).toEqual([
      "❯ You", "🤖 Automated", "🤖 Automated", "🤖 Automated", "🤖 Automated", "📨 From po-sample", "⚙ Status report · sample-agent",
    ]);
  });
});

describe("T1 (b): the live reader equals one whole read", () => {
  const whole = view(parseTranscript(FIXTURE));

  it("a fresh tail read of the whole file equals parseTranscript", () => {
    expect(view(readLive([FIXTURE]))).toEqual(whole);
  });

  it("split at every line boundary", () => {
    for (let i = 0; i <= FIXTURE.length; i++) {
      expect({ at: i, got: view(readLive([FIXTURE.slice(0, i), FIXTURE.slice(i)])) }).toEqual({ at: i, got: whole });
    }
  });

  it("one line at a time", () => {
    expect(view(readLive(FIXTURE.map((l) => [l])))).toEqual(whole);
  });

  it("a line cut mid-way across reads still counts once it completes", () => {
    const path = freshPath();
    const note = noteOf(IDLE);
    writeFileSync(path, note.slice(0, 40));
    let r = readTranscriptTail(path);
    appendFileSync(path, note.slice(40) + "\n" + peerOf(IDLE).slice(0, 25));
    r = readTranscriptTail(path, r.state);
    expect(r.entries).toEqual([]);
    appendFileSync(path, peerOf(IDLE).slice(25) + "\n");
    r = readTranscriptTail(path, r.state);
    expect(labels(r.entries)).toEqual([["❯ You", "Idle web send.", IDLE]]);
  });
});

describe("T1 (c) MAIN GUARD: the label never reads the wording", () => {
  const NONSENSE = "Xyzzy plugh frobnicate:\nqux quux corge\n\nGrault garply waldo fred.";

  it("peer line: wrapper wording and text replaced with nonsense → still You with the same sendId", () => {
    const es = parseTranscript([noteOf(IDLE), withContent(peerOf(IDLE), NONSENSE)]);
    expect(es).toHaveLength(1);
    expect(es[0]!.sender).toEqual({ kind: "human" });
    expect(es[0]!.sendId).toBe(IDLE);
  });

  it("absorbed line: prompt replaced with nonsense → still You with the same sendId", () => {
    const es = parseTranscript([noteOf(ABSORBED), withContent(queuedOf(ABSORBED), NONSENSE)]);
    expect(es).toHaveLength(1);
    expect(es[0]!.sender).toEqual({ kind: "human" });
    expect(es[0]!.sendId).toBe(ABSORBED);
  });

  it("text in blocks, and a note whose own text is nonsense, change nothing", () => {
    const note = withContent(noteOf(IDLE), "zzz");
    const peer = withContent(peerOf(IDLE), [{ type: "text", text: NONSENSE }]);
    const es = parseTranscript([note, peer]);
    expect(es.map((e) => [e.sender?.kind, e.sendId])).toEqual([["human", IDLE]]);
  });
});

describe("T1 (d): wording-based kinds do not override a noted id", () => {
  it('text starting "[Automated status report]" with a noted id is still You', () => {
    const text = "Another Claude session sent a message:\n[Automated status report] Agent \"x\" transitioned busy -> idle.";
    const es = parseTranscript([noteOf(IDLE), withContent(peerOf(IDLE), text)]);
    expect(es.map((e) => [senderLabel(e.sender), e.sendId])).toEqual([["❯ You", IDLE]]);
  });

  it('an absorbed "Hourly check-in" with a noted id is still You', () => {
    const es = parseTranscript([noteOf(ABSORBED), withContent(queuedOf(ABSORBED), "Hourly check-in: anything?")]);
    expect(es.map((e) => [senderLabel(e.sender), e.sendId])).toEqual([["❯ You", ABSORBED]]);
  });
});

describe("T1 (e): only our note counts, and only once", () => {
  it("a peer whose TEXT contains the note's JSON is not You", () => {
    const fake = JSON.stringify({ promptHistoryOnly: true, webSendId: CONTROL });
    const es = parseTranscript([withContent(peerOf(CONTROL), `Another Claude session sent a message:\n${fake}`)]);
    expect(es.map((e) => [senderLabel(e.sender), e.sendId ?? null])).toEqual([["🤖 Automated", null]]);
  });

  it("a peer whose TEXT carries a noted id (its own msg_id is another) is not You", () => {
    const es = parseTranscript([noteOf(IDLE), withContent(peerOf(CONTROL), `Another Claude session sent a message:\n${IDLE} ${noteOf(IDLE)}`)]);
    expect(es.map((e) => [senderLabel(e.sender), e.sendId ?? null])).toEqual([["🤖 Automated", null]]);
  });

  it("webSendId counts only as a top-level string on a promptHistoryOnly line", () => {
    const onTyped = JSON.stringify({ ...obj(typedLine), webSendId: IDLE });
    const nested = JSON.stringify({ ...obj(noteOf(IDLE)), webSendId: undefined, message: { role: "user", content: "x", webSendId: IDLE } });
    const notString = JSON.stringify({ ...obj(noteOf(IDLE)), webSendId: [IDLE] });
    const notTrue = JSON.stringify({ ...obj(noteOf(IDLE)), promptHistoryOnly: "yes" });
    for (const note of [onTyped, nested, notString]) {
      const es = parseTranscript([note, peerOf(IDLE)]);
      expect(users(es).find((e) => e.id === 1)!.sender).toEqual({ kind: "automated" });
      expect(es.some((e) => e.sendId)).toBe(false);
    }
    // A truthy non-boolean promptHistoryOnly keeps being hidden, as today, but notes nothing.
    const es = parseTranscript([notTrue, peerOf(IDLE)]);
    expect(es.map((e) => [e.sender?.kind, e.sendId ?? null])).toEqual([["automated", null]]);
    // The typed line itself still renders as today.
    expect(parseTranscript([onTyped]).map((e) => [e.sender?.kind, e.sendId ?? null])).toEqual([["human", null]]);
  });

  it("a replayed id is not shown as the user's (same shape, other shapes, after a second note)", () => {
    const replay = withContent(peerOf(IDLE), "Another Claude session sent a message:\nreplayed");
    const replayAbsorbed = JSON.stringify({ ...obj(queuedOf(ABSORBED)), attachment: { ...obj(queuedOf(ABSORBED)).attachment, origin: { kind: "peer", from: "unknown", msg_id: IDLE }, source_uuid: "s-x", delivery_id: "d-x", prompt: "replayed absorbed" } });
    const withTool = JSON.stringify({ ...obj(peerOf(IDLE)), uuid: "u-x", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "none", content: "r" }, { type: "text", text: "replayed beside a tool result" }] } });
    const es = parseTranscript([noteOf(IDLE), peerOf(IDLE), replay, noteOf(IDLE), replayAbsorbed, withTool]);
    const mine = es.filter((e) => e.sender?.kind === "human");
    expect(mine.map((e) => [e.text, e.sendId])).toEqual([["Idle web send.", IDLE]]);
    // Existing duplicate handling: the same msg_id renders once; the tool-result
    // line (never deduped) still renders, as another sender.
    expect(es.map((e) => e.text)).toEqual(["Idle web send.", "replayed beside a tool result"]);
    expect(es[1]!.sendId).toBeUndefined();
  });

  it("a replay in a later live batch is not shown as the user's either", () => {
    const replay = withContent(peerOf(IDLE), "Another Claude session sent a message:\nreplayed");
    const live = readLive([[noteOf(IDLE), peerOf(IDLE)], [replay], [noteOf(IDLE)], [withContent(peerOf(IDLE), "again")]]);
    expect(labels(live)).toEqual([["❯ You", "Idle web send.", IDLE]]);
  });
});

describe("T1 (f): old records and late notes", () => {
  it("a note without webSendId (old record) behaves as today", () => {
    const old = JSON.stringify({ ...obj(noteOf(IDLE)), webSendId: undefined });
    const es = parseTranscript([old, peerOf(IDLE)]);
    expect(es).toHaveLength(1);
    expect(es[0]!.sender).toEqual({ kind: "automated" });
    expect(es[0]!.sendId).toBeUndefined();
    expect(view(es)).toEqual(view(parseTranscript([JSON.stringify({ type: "x" }), peerOf(IDLE)])));
  });

  it("a note after its peer line relabels nothing, and full read agrees with live at every split", () => {
    const lines = [typedLine, peerOf(IDLE), noteOf(IDLE), withContent(peerOf(IDLE), "replayed after the late note"), noteOf(BUSY), peerOf(BUSY)];
    const whole = parseTranscript(lines);
    expect(labels(whole)).toEqual([
      ["❯ You", "Typed in the terminal.", null],
      ["🤖 Automated", "Idle web send.", null],
      ["❯ You", "Busy web send.", BUSY],
    ]);
    for (let i = 0; i <= lines.length; i++) {
      expect({ at: i, got: view(readLive([lines.slice(0, i), lines.slice(i)])) }).toEqual({ at: i, got: view(whole) });
    }
    expect(view(readLive(lines.map((l) => [l])))).toEqual(view(whole));
  });

  it("an entry already read live keeps its label when the note arrives in a later batch", () => {
    const path = freshPath();
    writeFileSync(path, peerOf(IDLE) + "\n");
    const first = readTranscriptTail(path);
    expect(first.entries[0]!.sender).toEqual({ kind: "automated" });
    appendFileSync(path, noteOf(IDLE) + "\n");
    const second = readTranscriptTail(path, first.state);
    expect(second.entries).toEqual([]);
    expect(first.entries[0]!.sender).toEqual({ kind: "automated" });
  });
});

describe("T1: the tail state", () => {
  it("is not mutated: the same state passed twice gives the same result", () => {
    const path = freshPath();
    writeFileSync(path, noteOf(IDLE) + "\n");
    const first = readTranscriptTail(path);
    const before = { noted: [...first.state.memory.noted], used: [...first.state.memory.used], shown: [...first.state.memory.shown] };
    appendFileSync(path, peerOf(IDLE) + "\n" + noteOf(ABSORBED) + "\n" + queuedOf(ABSORBED) + "\n");
    const a = readTranscriptTail(path, first.state);
    const b = readTranscriptTail(path, first.state);
    expect(labels(a.entries)).toEqual([["❯ You", "Idle web send.", IDLE], ["❯ You", "Absorbed web send.", ABSORBED]]);
    expect(view(b.entries)).toEqual(view(a.entries));
    expect({ noted: [...first.state.memory.noted], used: [...first.state.memory.used], shown: [...first.state.memory.shown] }).toEqual(before);
    expect(a.state.memory).not.toBe(first.state.memory);
  });

  it("a resync starts fresh: notes from the old file do not carry over", () => {
    const path = freshPath();
    writeFileSync(path, noteOf(IDLE) + "\n");
    const first = readTranscriptTail(path);
    expect([...first.state.memory.noted]).toEqual([IDLE]);
    const rotated = path + ".new";
    writeFileSync(rotated, peerOf(IDLE) + "\n");
    renameSync(rotated, path);
    const second = readTranscriptTail(path, first.state);
    expect(second.append).toBe(false);
    expect(labels(second.entries)).toEqual([["🤖 Automated", "Idle web send.", null]]);
    expect([...second.state.memory.noted]).toEqual([]);
  });
});

describe("T1 (6): everything else is unchanged by notes", () => {
  it("named peer, status report, check-in, task and typed lines read the same with or without unrelated notes", () => {
    const checkin = withContent(peerOf(CONTROL), "Another Claude session sent a message:\nHourly check-in: status?", { origin: { kind: "peer", from: "unknown", msg_id: "c-1" } });
    const task = JSON.stringify({ type: "user", origin: { kind: "task-notification" }, message: { content: "<task-notification>\n<summary>Build done</summary>\n</task-notification>" } });
    const others = [typedLine, namedLine, statusLine, checkin, task];
    const notes = [noteOf(IDLE), noteOf(BUSY), noteOf(ABSORBED)];
    const without = parseTranscript(others);
    const withNotes = parseTranscript([...notes, ...others]);
    expect(withNotes.map((e): TranscriptEntry => ({ ...e, id: e.id! - notes.length }))).toEqual(without);
    expect(labels(withNotes).map((l) => l[0])).toEqual([
      "❯ You", "📨 From po-sample", "⚙ Status report · sample-agent", "⏱ Check-in", "⏱ Background task · Build done",
    ]);
  });
});

describe("Phase 22 C1: Claude Code stopped recording msg_id", () => {
  const V = "2.9.0";
  const note = { type: "user", promptHistoryOnly: true, webSendId: "w1", message: { content: "x" } };
  const peer = (origin: Record<string, unknown>) => ({ type: "user", version: V, origin: { kind: "peer", from: "unknown", ...origin }, message: { content: "private words" } });
  const seen = (...records: unknown[]) => {
    const memory = emptyTranscriptMemory();
    parseTranscript(records.map((r) => JSON.stringify(r)), memory);
    return memory.idMissing;
  };

  it("a nameless peer line without an id, after our note, tells with its version", () => {
    expect(seen(note, peer({}))).toEqual({ version: V });
    const queued = { type: "attachment", version: V, attachment: { type: "queued_command", prompt: "private words", origin: { kind: "peer", from: "unknown" } } };
    expect(seen(note, queued)).toEqual({ version: V });
  });

  it("is quiet when nothing is wrong, or it cannot be ours", () => {
    const quiet: Record<string, unknown[]> = {
      "the id is there": [note, peer({ msg_id: "w1" })],
      "held, discarded or failed: a note alone": [note],
      "no web send at all": [peer({})],
      "the line came before the note": [peer({}), note],
      "our message already came": [note, peer({ msg_id: "w1" }), peer({})],
      "another session, by name": [note, peer({ from: "uds:/x.sock", name: "po" })],
      "another session, by address": [note, peer({ from: "uds:/x.sock" })],
      "a subagent's hand-back": [note, peer({ senderTaskId: "t1", handback: true })],
    };
    for (const [why, records] of Object.entries(quiet)) expect([why, seen(...records)]).toEqual([why, undefined]);
  });

  it("a version that is not a plain version string is left out", () => {
    expect(seen(note, { ...peer({}), version: "1\nprivate words" })).toEqual({ version: undefined });
  });
});
