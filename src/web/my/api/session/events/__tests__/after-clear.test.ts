import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { processFacts } from "../../../../../../lib/process-info";
import { encodeProjectDir } from "../../../../../../lib/sessions";
import { quickSse } from "../../../../../../lib/__tests__/quick-time";
import { GET } from "../route";
import { scopedEnv } from "../../../../../../lib/testing/scoped-env";

const testEnv = scopedEnv();

/**
 * T8: /clear keeps the process and gives it a new session id and transcript.
 * The registry entry and the first lines of the new file are the real shapes.
 * The real route over a temp HOME and CLAUDE_CONFIG_DIR; this test is the process.
 */
const OLD = "11111111-1111-4111-8111-111111111111";
const NEW = "22222222-2222-4222-8222-222222222222";
const START = "Sat Dec 26 00:39:30 2026";
const saved = { HOME: process.env.HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
let root: string;
let open: AbortController[] = [];
let realPolls: () => void;

beforeEach(() => {
  realPolls = quickSse();
  root = mkdtempSync(join(tmpdir(), "after-clear-"));
  testEnv.set("HOME", root);
  testEnv.set("CLAUDE_CONFIG_DIR", join(root, ".claude"));
  mkdirSync(join(root, ".claude", "sessions"), { recursive: true });
  mkdirSync(projectDir(), { recursive: true });
});
afterEach(() => {
  realPolls();
  for (const c of open.splice(0)) c.abort();
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) testEnv.unset(k);
    else testEnv.set(k, v);
  }
});

const cwd = () => join(root, "proj");
const projectDir = () => join(root, ".claude", "projects", encodeProjectDir(cwd()));
const registry = (sessionId: string, over: Record<string, unknown> = {}) =>
  writeFileSync(join(root, ".claude", "sessions", `${process.pid}.json`), JSON.stringify({
    pid: process.pid, sessionId, cwd: cwd(), startedAt: 1798245571741, procStart: START, version: "2.1.352",
    kind: "interactive", name: "alpha", nameSource: "user", status: "idle", updatedAt: 1, ...over,
  }));
const human = (text: string) => ({ type: "user", origin: { kind: "human" }, turnOrigin: "human", message: { role: "user", content: text } });
const write = (id: string, records: any[]) =>
  writeFileSync(join(projectDir(), `${id}.jsonl`), records.map((r) => JSON.stringify(r) + "\n").join(""));
const add = (id: string, record: any) => appendFileSync(join(projectDir(), `${id}.jsonl`), JSON.stringify(record) + "\n");
/** The head of a transcript /clear starts. */
const cleared = [
  { type: "mode", sessionId: NEW },
  { type: "derived-from", sessionId: NEW, sessions: [{ type: "claude_code_session", id: OLD, via: "clear" }] },
  { type: "user", isMeta: true, message: { role: "user", content: "<local-command-caveat>x</local-command-caveat>" } },
  { type: "user", message: { role: "user", content: "<command-name>/clear</command-name>\n<command-message>clear</command-message>\n<command-args></command-args>" } },
];

async function connect(name: string, process?: string) {
  const c = new AbortController();
  open.push(c);
  const q = new URLSearchParams({ name, ...(process && { process }) });
  const res = await GET(new Request(`http://localhost/my/api/session/events?${q}`, { signal: c.signal }));
  const reader = res.body!.getReader();
  let buffer = "";
  /** The ids of every "shells" message so far; each comes after the snapshot it belongs to. */
  const shells: string[][] = [];
  /** The last of them, whole. */
  const last: { shells?: any[] } = {};
  const next = async (): Promise<any> => {
    for (;;) {
      const end = buffer.indexOf("\n\n");
      if (end >= 0) {
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const message = frame.startsWith("data: ") && JSON.parse(frame.slice(6));
        if (message && message.type !== "shells") return message;
        if (message) shells.push((last.shells = message.shells as any[]).map((s) => s.id));
        continue;
      }
      const { value, done } = await reader.read();
      if (done) throw new Error("stream ended");
      buffer += new TextDecoder().decode(value);
    }
  };
  /** The first push that passes, among the next few polls. */
  const until = async (test: (d: any) => boolean) => {
    let last: any;
    for (let i = 0; i < 4; i++) if (test((last = await next()))) return last;
    throw new Error(`no such push; the last one showed ${basename(String(last?.data?.transcriptPath))}`);
  };
  return { next, until, shells, last };
}
const file = (d: any) => basename(String(d.data.transcriptPath), ".jsonl");

describe("T8: the stream of a live session after /clear", () => {
  it("tells the running shells on connect and on a change only, of the transcript it shows", async () => {
    const started = (id: string) => ({ type: "call-started", timestamp: new Date().toISOString(), toolUseId: id, name: "Bash", input: { command: "x" } });
    registry(OLD, { status: "busy", startedAt: Date.now() - 60_000 });
    write(OLD, [human("old one")]);
    // None is news too: a page that reconnects may still show one.
    const none = await connect(OLD);
    for (let i = 0; i < 2; i++) await none.next();
    expect(none.shells).toEqual([[]]);
    add(OLD, started("a"));
    const s = await connect(OLD);
    for (let i = 0; i < 3; i++) await s.next();
    expect(s.shells).toEqual([["a"]]);
    add(OLD, started("b"));
    for (let i = 0; i < 3; i++) await s.next();
    write(NEW, [...cleared, started("c")]);
    registry(NEW, { status: "busy", startedAt: Date.now() - 60_000 });
    for (let i = 0; i < 4; i++) await s.next();
    expect(s.shells).toEqual([["a"], ["a", "b"], ["c"]]);
  });

  it("one that just ended is still told, with how it ended, and no more about it than the page knows", async () => {
    const at = Date.now();
    registry(OLD, { status: "busy", startedAt: at - 60_000 });
    write(OLD, [human("old one"), { type: "call-started", timestamp: new Date(at).toISOString(), toolUseId: "a", name: "Bash", input: { command: "x" } }]);
    add(OLD, { type: "user", timestamp: new Date(at).toISOString(), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "a", content: "out", is_error: false }] }, toolUseResult: { stdout: "out", stderr: "", interrupted: false } });
    const s = await connect(OLD);
    for (let i = 0; i < 2; i++) await s.next();
    expect(s.last.shells).toEqual([{ id: "a", command: "x", background: false, startedAt: at, endedAt: at, state: "finished", exitCode: 0, readable: false }]);
  });

  it("tells what a Stop does with it now: it works, or it left some", async () => {
    const dir = join(root, ".use-code-cli", "shell-stops");
    mkdirSync(dir, { recursive: true });
    registry(OLD, { status: "busy", startedAt: Date.now() - 60_000 });
    write(OLD, ["a", "b"].map((toolUseId) => ({ type: "call-started", timestamp: new Date().toISOString(), toolUseId, name: "Bash", input: { command: toolUseId, run_in_background: true } })));
    writeFileSync(join(dir, "a"), "{}");
    writeFileSync(join(dir, "b"), JSON.stringify({ left: [[process.pid, processFacts(process.pid)!.start]] }));
    const s = await connect(OLD);
    for (let i = 0; i < 2; i++) await s.next();
    expect(s.last.shells!.map((x) => [x.id, x.state, x.stopping, x.left])).toEqual([["a", "running", true, undefined], ["b", "running", undefined, 1]]);
  });

  it("moves to the new transcript with a full snapshot, then appends from there", async () => {
    registry(OLD);
    write(OLD, [human("old one"), human("old two")]);
    const s = await connect(OLD);
    const first = await s.next();
    expect([file(first), first.data.sessionId]).toEqual([OLD, OLD]);
    write(NEW, cleared);
    registry(NEW, { sessionSince: 1798245677086 });
    const moved = await s.until((d) => file(d) === NEW);
    expect(moved.append).toBe(false);
    expect(moved.data.entries.map((e: any) => [e.id, e.text.slice(0, 20)])).toEqual([[3, "/clear"]]);
    expect(moved.data).toMatchObject({ sessionId: NEW, online: true, status: "idle", process: first.data.process });
    // An idle poll re-reads nothing: it carries an empty append.
    expect(await s.next()).toMatchObject({ append: true, appended: [] });
    add(NEW, human("after"));
    const after = await s.until((d) => d.appended?.length > 0);
    expect([after.append, after.appended[0].id, after.appended[0].text]).toEqual([true, 4, "after"]);
  });

  it("stays on the old transcript, and online, until the new file is there", async () => {
    registry(OLD);
    write(OLD, [human("old one")]);
    const s = await connect(OLD);
    await s.next();
    registry(NEW);
    const waiting = await s.next();
    expect([file(waiting), waiting.data.online]).toEqual([OLD, true]);
    write(NEW, cleared);
    expect(file(await s.until((d) => file(d) === NEW))).toBe(NEW);
  });

  it("a reconnect finds the same process again: /clear while the tab was hidden", async () => {
    registry(OLD);
    write(OLD, [human("old one")]);
    const token = (await (await connect(OLD)).next()).data.process;
    expect(token).toBeTruthy();
    write(NEW, cleared);
    registry(NEW);
    expect(file(await (await connect(OLD, token)).next())).toBe(NEW);
  });

  it("a page opened on purpose on the old id stays there, offline", async () => {
    registry(NEW);
    write(OLD, [human("old one")]);
    write(NEW, cleared);
    const s = await connect(OLD);
    for (const push of [await s.next(), await s.next()]) {
      expect([file(push), push.data.online, push.data.process ?? null]).toEqual([OLD, false, null]);
    }
  });

  it("never moves to another process that reused the pid", async () => {
    registry(OLD);
    write(OLD, [human("old one")]);
    const s = await connect(OLD);
    const token = (await s.next()).data.process;
    write(NEW, [human("a stranger's")]);
    registry(NEW, { procStart: "Sat Dec 26 09:00:00 2026", startedAt: 1798275600000, name: "stranger" });
    for (const push of [await s.next(), await s.next()]) expect(file(push)).toBe(OLD);
    expect(file(await (await connect(OLD, token)).next())).toBe(OLD);
  });
});

describe("C1: the msg_id warning", () => {
  it("is one line per server process, with the version and no message text", async () => {
    const warned: unknown[][] = [];
    const real = console.warn;
    console.warn = (...args: unknown[]) => { warned.push(args); };
    try {
      registry(OLD);
      const lost = { type: "user", version: "2.9.0", origin: { kind: "peer", from: "unknown" }, message: { content: "private words" } };
      write(OLD, [{ type: "user", promptHistoryOnly: true, webSendId: "w1", message: { content: "private words" } }, lost]);
      const s = await connect(OLD);
      await s.next();
      add(OLD, lost);
      await s.until((d) => d.appended?.length > 0);
      await (await connect(OLD)).next();
    } finally {
      console.warn = real;
    }
    const ours = warned.filter((a) => String(a[0]).startsWith("[web-send]"));
    expect(ours).toHaveLength(1);
    expect(ours[0]![1]).toEqual({ claudeCodeVersion: "2.9.0" });
    expect(JSON.stringify(ours)).not.toContain("private");
  });
});
