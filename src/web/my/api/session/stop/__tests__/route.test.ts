import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { bunMockModule } from "modality-bun-kit";

const fixtureSessions = [
  { pid: 30078, sessionId: "ed6a79a1-0f7c-4de5-b455-ca19d4243eda", name: "alpha", online: true, cwd: "/tmp/a", status: "idle", updatedAt: 10 },
  { pid: 38240, sessionId: "ed6a79a1-0f7c-4de5-b455-ca19d4243eda", name: "beta", online: true, cwd: "/tmp/b", status: "idle", updatedAt: 20 },
  { pid: 40000, sessionId: "offline-session", name: "gamma", online: false, cwd: "/tmp/c", status: "idle", updatedAt: 5 },
];

const calls: any[] = [];
let readSessionsImpl = async (_includeOffline?: boolean) => fixtureSessions;
let aiToolImpl: (props: any) => Promise<any>;

function resetAiTool() {
  aiToolImpl = async (props: any) => {
    calls.push(props);
    return { success: true, data: { pid: 38240, name: "beta", sessionId: "ed6a79a1-0f7c-4de5-b455-ca19d4243eda" } };
  };
}
resetAiTool();

const resetSessions = await bunMockModule("../../../../../../lib/sessions", () => ({
  readSessions: (includeOffline?: boolean) => readSessionsImpl(includeOffline),
  findOfflineTranscriptPath: async () => null,
  findSessionsFuzzy: (sessions: any[], target: string) => {
    const exact = sessions.filter((s) => s.name === target || s.sessionId === target);
    if (exact.length > 0) return exact;
    return sessions.filter((s) => (s.name ?? "").startsWith(target));
  },
}), import.meta.dir);

const resetScripts = await bunMockModule("../../../../../../scripts/index", () => ({
  aiTool: {
    execute: async (props: any) => aiToolImpl(props),
  },
}), import.meta.dir);

const { POST } = await import("../route");

afterAll(() => {
  resetScripts();
  resetSessions();
});

describe("POST /my/api/session/stop", () => {
  beforeEach(() => {
    calls.length = 0;
    readSessionsImpl = async () => fixtureSessions;
    resetAiTool();
  });

  it("returns 400 when name is missing", async () => {
    const res = await POST(new Request("http://localhost/my/api/session/stop", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    }));
    expect(res.status).toBe(400);
  });

  it("returns 404 when no session matches", async () => {
    readSessionsImpl = async () => [];
    const res = await POST(new Request("http://localhost/my/api/session/stop", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "zzz" }),
    }));
    expect(res.status).toBe(404);
  });

  it("returns 409 when the selected session is offline", async () => {
    const res = await POST(new Request("http://localhost/my/api/session/stop", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "gamma" }),
    }));
    expect(res.status).toBe(409);
  });

  it("uses the selected pid as target when sessionIds collide", async () => {
    const shared = "ed6a79a1-0f7c-4de5-b455-ca19d4243eda";
    const res = await POST(new Request("http://localhost/my/api/session/stop", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: shared }),
    }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(calls[0].target).toBe("38240");
    expect(body.pid).toBe(38240);
    expect(body.sessionId).toBe("ed6a79a1-0f7c-4de5-b455-ca19d4243eda");
  });

  it("returns 409 when aiTool throws 'no such process'", async () => {
    aiToolImpl = async () => { throw new Error("no such process"); };
    const res = await POST(new Request("http://localhost/my/api/session/stop", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "beta" }),
    }));
    expect(res.status).toBe(409);
  });

  it("returns 409 when the target pid exits before the CLI resolves it", async () => {
    aiToolImpl = async () => ({ success: false, message: `No session matches "38240". Try: use-code-cli sessions --all` });
    const res = await POST(new Request("http://localhost/my/api/session/stop", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "beta" }),
    }));
    expect(res.status).toBe(409);
  });

  it("returns 404 when aiTool returns not found", async () => {
    aiToolImpl = async () => ({ success: false, message: "session not found" });
    const res = await POST(new Request("http://localhost/my/api/session/stop", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "beta" }),
    }));
    expect(res.status).toBe(404);
  });

  it("returns 409 when aiTool reports already stopped", async () => {
    aiToolImpl = async () => ({ success: false, message: "already stopped" });
    const res = await POST(new Request("http://localhost/my/api/session/stop", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "beta" }),
    }));
    expect(res.status).toBe(409);
  });
});

const { stopLogPath } = await import("../../../../../../lib/session-stop-log");
const { userInfo } = await import("node:os");
const { existsSync, readFileSync, rmSync } = await import("node:fs");

describe("S4: every stop request is logged (session-stop.log in the state dir)", () => {
  const lines = () => (existsSync(stopLogPath()) ? readFileSync(stopLogPath(), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
  const post = (name: string, extra: Record<string, unknown> = {}) =>
    POST(new Request("http://localhost/my/api/session/stop", {
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": "test-ua", Referer: "http://localhost:3000/my/sessions", "cf-connecting-ip": "203.0.113.9" },
      body: JSON.stringify({ name, ...extra }),
    }));
  beforeEach(() => {
    rmSync(stopLogPath(), { force: true });
    calls.length = 0;
    readSessionsImpl = async () => fixtureSessions;
    resetAiTool();
  });

  it("writes the log under the (temp) HOME, never the real home", () => {
    expect(stopLogPath().startsWith(process.env.HOME!)).toBe(true);
    // userInfo() reads the account database, not HOME: the real home.
    expect(stopLogPath().startsWith(userInfo().homedir + "/")).toBe(false);
  });

  it("a stop logs the asked name, the resolved session and pid, and the caller BEFORE the stop runs", async () => {
    let loggedBeforeStop: unknown[] = [];
    aiToolImpl = async (props: any) => {
      loggedBeforeStop = lines();
      calls.push(props);
      return { success: true, data: { pid: 30078, name: "alpha" } };
    };
    expect((await post("alpha", { confirmed: true })).status).toBe(200);
    expect(loggedBeforeStop).toHaveLength(1);
    expect(lines()).toEqual([
      expect.objectContaining({ route: "POST /my/api/session/stop", asked: "alpha", session: "alpha", pid: 30078, outcome: "stopping", confirmed: true, ip: "203.0.113.9", referer: "http://localhost:3000/my/sessions", ua: "test-ua" }),
    ]);
  });

  it("a stop without the dialog's confirmed:true (curl, a script, an old page) is logged confirmed:false", async () => {
    aiToolImpl = async () => ({ success: true, data: { pid: 30078 } });
    await post("alpha");
    await post("alpha", { confirmed: "yes" });
    expect(lines().map((l) => l.confirmed)).toEqual([false, false]);
  });

  it("stays out of test output: nothing is printed under bun test", async () => {
    const orig = console.log;
    const printed: unknown[][] = [];
    console.log = (...args: unknown[]) => { printed.push(args); };
    try {
      aiToolImpl = async () => ({ success: true, data: { pid: 30078 } });
      await post("alpha", { confirmed: true });
    } finally {
      console.log = orig;
    }
    expect(process.env.NODE_ENV).toBe("test");
    expect(printed.filter((a) => String(a[0]).includes("[session-stop]"))).toEqual([]);
    expect(lines()).toHaveLength(1);
  });

  it("a request that stops nothing is logged with its outcome", async () => {
    readSessionsImpl = async () => [];
    await post("zzz");
    readSessionsImpl = async () => fixtureSessions;
    await post("gamma");
    expect(lines().map((l) => [l.asked, l.outcome])).toEqual([["zzz", "not-found"], ["gamma", "offline"]]);
  });
});
