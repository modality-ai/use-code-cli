import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SESSION_PEERS_TTL_MS } from "../../../../../config/constants";
import { named } from "../../../../../lib/__tests__/named-cases";
import { quickSse, skippingClock } from "../../../../../lib/__tests__/quick-time";
import { clearSessionsCache } from "../../../../../lib/live";
import * as sessions from "../../../../../lib/sessions";
import { aiTool } from "../../../../../scripts/index";
import { issueSession, SESSION_COOKIE } from "../../../../../lib/web/auth";
import { createApp } from "../../../../../runner/server";
import { GET } from "../../../api/session/events/route";
import { POST as stop } from "../../../api/session/stop/route";
import { fetchSessionData } from "../session-data";
import { scopedEnv } from "../../../../../lib/testing/scoped-env";

const testEnv = scopedEnv();

/**
 * An ended session still belongs to its project. The real code over a temp HOME
 * and CLAUDE_CONFIG_DIR; every "session" is a `sleep` this file started.
 */
const SELF = "11111111-1111-4111-8111-111111111111";
const NEW = "22222222-2222-4222-8222-222222222222";
const PEER = "33333333-3333-4333-8333-333333333333";
const CWD = "/gone/my.project"; // no such folder: only its recorded name counts
const saved = { HOME: process.env.HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
let root: string;
let children: ReturnType<typeof Bun.spawn>[] = [];
let streams: AbortController[] = [];
let realPolls: () => void;

beforeEach(() => {
  realPolls = quickSse();
  root = mkdtempSync(join(tmpdir(), "offline-project-"));
  testEnv.set("HOME", root);
  testEnv.set("CLAUDE_CONFIG_DIR", join(root, ".claude"));
  mkdirSync(join(root, ".claude", "sessions"), { recursive: true });
  clearSessionsCache();
});
afterEach(async () => {
  realPolls();
  for (const c of streams.splice(0)) c.abort();
  for (const c of children.splice(0)) { c.kill(); await c.exited; }
  clearSessionsCache();
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) testEnv.unset(k);
    else testEnv.set(k, v);
  }
});

const file = (pid: number) => join(root, ".claude", "sessions", `${pid}.json`);
function live(sessionId: string, name: string, child = Bun.spawn(["/bin/sleep", "60"])) {
  if (!children.includes(child)) children.push(child);
  writeFileSync(file(child.pid), JSON.stringify({
    pid: child.pid, sessionId, cwd: CWD, startedAt: 1, procStart: "then", name, nameSource: "user", status: "idle", updatedAt: 1,
  }));
  return child;
}
function transcript(sessionId: string, cwd: string | null = CWD) {
  const dir = join(root, ".claude", "projects", sessions.encodeProjectDir(CWD));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${sessionId}.jsonl`), JSON.stringify({ type: "user", ...(cwd && { cwd }), message: { role: "user", content: "hi" } }) + "\n");
}
async function connect(name: string) {
  const c = new AbortController();
  streams.push(c);
  const res = await GET(new Request(`http://localhost/x?peers=1&name=${name}`, { signal: c.signal }));
  const reader = res.body!.getReader();
  let buffer = "";
  return async (): Promise<any> => {
    for (;;) {
      const end = buffer.indexOf("\n\n");
      if (end < 0) {
        const { value, done } = await reader.read();
        if (done) throw new Error("stream ended");
        buffer += new TextDecoder().decode(value);
        continue;
      }
      const frame = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      const message = frame.startsWith("data: ") ? JSON.parse(frame.slice(6)) : null;
      // The session's own state, not its shells.
      if (message && message.type !== "shells") return message.data;
    }
  };
}
const ids = (data: any) => data.peers?.map((p: any) => p.sessionId);

describe("an offline session's project", () => {
  it("comes from its transcript, with the live peers, and without the full scan", async () => {
    const scan = spyOn(sessions, "readSessions");
    const options = { includeEntries: false, projectSize: true, projectPo: true, peers: true };
    try {
      transcript(SELF);
      await named("no live session: an empty list, not an unknown one", async () => {
        const { data } = await fetchSessionData(SELF, options);
        expect(data).toMatchObject({ sessionId: SELF, online: false, cwd: CWD, projectSize: 1, projectPo: "po-my.project", peers: [] });
      });
      live(PEER, "peer");
      clearSessionsCache();
      await named("one live session", async () => {
        const { data } = await fetchSessionData(SELF, options);
        expect([data!.projectSize, ids(data)]).toEqual([2, [PEER]]);
      });
      transcript(SELF, null);
      await named("no path recorded: never guessed from the folder name", async () => {
        const { data } = await fetchSessionData(SELF, options);
        expect([data!.cwd, "peers" in data!]).toEqual([null, false]);
      });
      expect(scan.mock.calls.filter(([offline]) => offline)).toEqual([]);
    } finally {
      scan.mockRestore();
    }
  });

  it("the stream says the same, on connect and after", async () => {
    transcript(SELF);
    live(PEER, "peer");
    const next = await connect(SELF);
    for (const push of [await next(), await next()]) expect([push.online, ids(push)]).toEqual([false, [PEER]]);
  });

  it("a session that ends while its page is open is pushed as offline, with or without a transcript", async () => {
    const clock = skippingClock();
    try {
      for (const written of [true, false]) await named(written ? "transcript" : "no transcript yet", async () => {
        if (written) transcript(SELF);
        else rmSync(join(root, ".claude", "projects"), { recursive: true, force: true });
        const child = live(SELF, "alpha");
        live(PEER, "alpha-two"); // what the page's name "alpha" matches once alpha is gone
        const next = await connect("alpha");
        expect((await next()).online).toBe(true);
        child.kill();
        await child.exited;
        rmSync(file(child.pid));
        // The strip's list and the session list are kept for a moment: let it pass.
        clock.skip(SESSION_PEERS_TTL_MS);
        let push = await next();
        // A push from between the process's end and its file's still has the old status.
        const settled = () => push.status === "offline" && !ids(push).includes(SELF);
        for (let i = 0; i < 10 && !settled(); i++) push = await next();
        expect([push.online, push.status, ids(push).includes(SELF), ids(push).includes(PEER)]).toEqual([false, "offline", false, true]);
      });
    } finally {
      clock.restore();
    }
  });
});

const page = { includeEntries: false, tailEntries: 50, projectSize: true, projectPo: true, peers: true };
/** What our own stores keep: the stop log and the terminal job list. */
function stores({ stopLog = [], jobs = [] }: { stopLog?: object[]; jobs?: object[] }) {
  const dir = join(root, ".use-code-cli");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "session-stop.log"), stopLog.map((l) => JSON.stringify(l) + "\n").join(""));
  writeFileSync(join(dir, "pty-jobs.journal.ndjson"), JSON.stringify({ v: 1, at: 1, op: "snapshot", records: jobs }) + "\n");
}

describe("a session that ended before its first message", () => {
  const stopped = { asked: SELF, session: "alpha", sessionId: SELF, cwd: CWD, outcome: "stopping" };
  const job = (over: object) => ({ jobId: "pty-1-1", pid: 2 ** 30, cwd: CWD, command: `claude --name 'it'\\''s alpha' --session-id '${SELF}'`, startedAt: 1, finishedAt: Date.now(), ...over });

  it("keeps its name and project, on the page and in the stream; an unknown or starting one is not found", async () => {
    live(PEER, "peer");
    const cases: Record<string, { left: Parameters<typeof stores>[0]; name?: string; cwd?: string | null; online?: boolean }> = {
      "stopped from the web": { left: { stopLog: [stopped] }, name: "alpha", cwd: CWD },
      "exited in its terminal": { left: { jobs: [job({})] }, name: "it's alpha", cwd: CWD },
      "stopped before the log kept folders": { left: { stopLog: [{ asked: SELF, session: "alpha" }] }, name: "alpha", cwd: null },
      "a stop that found nothing": { left: { stopLog: [{ asked: SELF, outcome: "not-found" }] } },
      "still starting": { left: { stopLog: [stopped], jobs: [job({ pid: process.pid, finishedAt: undefined })] } },
      "never seen": { left: {} },
      // Last: its process stays. Resumed after a stop, and nothing written yet.
      "stopped once, live again": { left: { stopLog: [stopped] }, name: "alpha", cwd: CWD, online: true },
    };
    for (const [name, { left, online = false, ...known }] of Object.entries(cases)) await named(name, async () => {
      stores(left);
      if (online) live(SELF, "alpha");
      const peers = online ? [SELF, PEER] : [PEER]; // the page leaves itself out
      clearSessionsCache();
      const { success, error, data } = await fetchSessionData(SELF, page);
      if (!known.name) return expect([success, error]).toEqual([false, "session not found"]);
      expect(data).toMatchObject({ ...known, sessionId: SELF, online, status: online ? "idle" : "offline", entries: [] });
      expect(ids(data)?.sort()).toEqual(known.cwd ? peers : undefined);
      const next = await connect(SELF);
      for (const push of [await next(), await next()])
        expect([push.name, push.online, ids(push).sort()]).toEqual([known.name, online, known.cwd ? peers : []]);
      expect((await fetchSessionData(SELF)).data).toMatchObject({ ...known, online, entries: [] });
    });
  });

  it("a stop leaves what the page needs", async () => {
    const child = live(SELF, "alpha");
    const execute = spyOn(aiTool, "execute").mockImplementation((async () => ({ success: true, data: {} })) as any);
    try {
      await stop(new Request("http://localhost/x", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "alpha", confirmed: true }) }));
    } finally {
      execute.mockRestore();
    }
    rmSync(file(child.pid));
    expect((await fetchSessionData(SELF, page)).data).toMatchObject({ name: "alpha", cwd: CWD, online: false });
  });
});

it("an ended session keeps its name: pinned, else from its transcript, else from its stop; without the full scan", async () => {
  const scan = spyOn(sessions, "readSessions");
  try {
    transcript(SELF);
    const nameOf = async () => (await fetchSessionData(SELF, page)).data!.name;
    expect(await nameOf()).toBe(SELF);
    stores({ stopLog: [{ asked: SELF, session: "stopped-name" }] });
    expect(await nameOf()).toBe("stopped-name");
    appendFileSync(join(root, ".claude", "projects", sessions.encodeProjectDir(CWD), `${SELF}.jsonl`), JSON.stringify({ type: "custom-title", customTitle: "titled" }) + "\n");
    expect(await nameOf()).toBe("titled");
    await sessions.setSessionName(SELF, "pinned");
    expect(await nameOf()).toBe("pinned");
    expect(scan.mock.calls.filter(([offline]) => offline)).toEqual([]);
  } finally {
    scan.mockRestore();
  }
});

describe("POST /my/api/session/stop from the session's own page", () => {
  it("stops the process the page follows, never another one", async () => {
    const execute = spyOn(aiTool, "execute").mockImplementation((async () => ({ success: true, data: {} })) as any);
    const post = (body: unknown) =>
      stop(new Request("http://localhost/x", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }));
    try {
      const child = live(NEW, "alpha"); // /clear gave it a new id; the page still says SELF
      const other = live(PEER, "peer");
      await named("right after /clear", async () => {
        expect((await post({ name: SELF, process: `${child.pid}@then`, confirmed: true })).status).toBe(200);
        expect(execute.mock.calls.map(([a]: any) => [a.target, a.stop])).toEqual([[String(child.pid), true]]);
      });
      execute.mockClear();
      await named("the pid now belongs to another process", async () => {
        expect((await post({ name: SELF, process: `${other.pid}@earlier`, confirmed: true })).status).toBe(404);
        expect(execute).not.toHaveBeenCalled();
      });
    } finally {
      execute.mockRestore();
    }
  });
});

it("the browser tab names the session as the page's heading does, on a load and on a switch in the page", async () => {
  live(PEER, "peer & co");
  stores({ stopLog: [{ asked: SELF, session: "alpha", sessionId: SELF, cwd: CWD, outcome: "stopping" }] });
  clearSessionsCache();
  const app = createApp();
  const cookie = `${SESSION_COOKIE}=${await issueSession("owner")}`;
  const get = (id: string, accept: string) =>
    app.fetch(new Request(`http://localhost/my/session/${id}`, { headers: { Cookie: cookie, Accept: accept } }));
  const cases: Record<string, [id: string, title: string]> = {
    live: [PEER, "peer &amp; co"],
    ended: [SELF, "alpha"],
    "no name known": [NEW, NEW],
  };
  for (const [name, [id, title]] of Object.entries(cases)) await named(name, async () => {
    const html = await (await get(id, "text/html")).text();
    expect(/<title>(.*?)<\/title>/.exec(html)?.[1]).toBe(title);
    expect(/<h1[^>]*>([\s\S]*?)<\/h1>/.exec(html)?.[1]).toContain(title);
    const json = (await (await get(id, "application/json")).json()) as { title: string };
    expect(json.title.replace("&", "&amp;")).toBe(title);
  });
}, 30000);
