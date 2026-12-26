import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { interruptFrame } from "../peer";
import { promptFromLine, readSessionsLive } from "../sessions";

const originalHome = process.env.HOME;
const testHome = mkdtempSync(join(tmpdir(), "sessions-test-home-"));
process.env.HOME = testHome;
afterAll(() => {
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  rmSync(testHome, { recursive: true, force: true });
});
import { applySessionNames, splitFilterTerms, matchesSessionFilter, describeSessionFilter, sessionLabel, findSessions, findSessionsFuzzy, encodeProjectDir, parseTranscriptSessionName, trimValue, compressTranscript, isStopped, duplicateSession, readSessionNames, resolveOfflineSession, findOfflineTranscriptPath, readTranscriptModel, projectsDir, sessionsDir } from "../sessions";
import { liveSessionStatus, liveSessionWaitingFor } from "../status";
import { useTempHome } from "./session-fixture";

describe("applySessionNames", () => {
  it("pins the custom name and marks nameSource=user when a registry entry exists", () => {
    const sessions = [{ sessionId: "s1", name: "derived", nameSource: undefined as string | undefined }];
    const names = { s1: "pinned-name" };
    const out = applySessionNames(sessions, names);
    expect(out).toBe(sessions);
    expect(sessions[0]!.name).toBe("pinned-name");
    expect(sessions[0]!.nameSource).toBe("user");
  });

  it("leaves sessions without a registry entry untouched (name and nameSource)", () => {
    const sessions = [{ sessionId: "s2", name: "derived", nameSource: undefined as string | undefined }];
    const out = applySessionNames(sessions, {});
    expect(out).toBe(sessions);
    expect(sessions[0]!.name).toBe("derived");
    expect(sessions[0]!.nameSource).toBeUndefined();
  });

  it("does not overwrite a session's derived name when registry has a different key", () => {
    const sessions = [{ sessionId: "s3", name: "derived", nameSource: undefined as string | undefined }];
    const names = { other: "pinned" };
    applySessionNames(sessions, names);
    expect(sessions[0]!.name).toBe("derived");
    expect(sessions[0]!.nameSource).toBeUndefined();
  });

  it("applies names across multiple sessions independently", () => {
    const sessions = [
      { sessionId: "a", name: "derived-a", nameSource: undefined as string | undefined },
      { sessionId: "b", name: "derived-b", nameSource: undefined as string | undefined },
    ];
    applySessionNames(sessions, { a: "alpha", b: "beta" });
    expect(sessions[0]!.name).toBe("alpha");
    expect(sessions[0]!.nameSource).toBe("user");
    expect(sessions[1]!.name).toBe("beta");
    expect(sessions[1]!.nameSource).toBe("user");
  });

  it("partially applies when only some sessions are in the registry", () => {
    const sessions = [
      { sessionId: "a", name: "derived-a", nameSource: undefined as string | undefined },
      { sessionId: "b", name: "derived-b", nameSource: undefined as string | undefined },
    ];
    applySessionNames(sessions, { a: "alpha" });
    expect(sessions[0]!.name).toBe("alpha");
    expect(sessions[0]!.nameSource).toBe("user");
    expect(sessions[1]!.name).toBe("derived-b");
    expect(sessions[1]!.nameSource).toBeUndefined();
  });

  it("overwrites an already user-set nameSource when registry provides a new name", () => {
    const sessions = [{ sessionId: "s", name: "old", nameSource: "user" as string | undefined }];
    applySessionNames(sessions, { s: "new" });
    expect(sessions[0]!.name).toBe("new");
    expect(sessions[0]!.nameSource).toBe("user");
  });

});
describe("splitFilterTerms", () => {
  it("returns empty array for undefined/empty", () => {
    expect(splitFilterTerms(undefined)).toEqual([]);
    expect(splitFilterTerms("")).toEqual([]);
  });
  it("splits, trims, lowercases, drops empties", () => {
    expect(splitFilterTerms(" A, b , ,C ")).toEqual(["a", "b", "c"]);
  });
});

describe("matchesSessionFilter", () => {
  const s = { name: "Foo", status: "busy", hero: "JAMES", cwd: "/x/myproj", latestCwd: "/x/myproj" };
  it("passes when no filters", () => {
    expect(matchesSessionFilter(s, {} as any)).toBe(true);
  });
  it("filters by name substring", () => {
    expect(matchesSessionFilter(s, { filterName: "foo" } as any)).toBe(true);
    expect(matchesSessionFilter(s, { filterName: "bar" } as any)).toBe(false);
  });
  it("filters by status exact (case-insensitive)", () => {
    expect(matchesSessionFilter(s, { filterStatus: "busy" } as any)).toBe(true);
    expect(matchesSessionFilter(s, { filterStatus: "BUSY" } as any)).toBe(true);
    expect(matchesSessionFilter(s, { filterStatus: "idle" } as any)).toBe(false);
  });
  it("filters by hero", () => {
    expect(matchesSessionFilter(s, { filterHero: "james" } as any)).toBe(true);
    expect(matchesSessionFilter(s, { filterHero: "wanda" } as any)).toBe(false);
  });
  it("filters by folder basename", () => {
    expect(matchesSessionFilter(s, { filterProject: "myproj" } as any)).toBe(true);
    expect(matchesSessionFilter(s, { filterProject: "/some/myproj" } as any)).toBe(true);
    expect(matchesSessionFilter(s, { filterProject: "other" } as any)).toBe(false);
  });
});

describe("describeSessionFilter", () => {
  it("empty when no filters", () => {
    expect(describeSessionFilter({} as any)).toBe("");
  });
  it("spells active filters", () => {
    expect(describeSessionFilter({ filterName: "x", filterStatus: "busy" } as any)).toBe(" matching --filter-name=x --filter-status=busy");
  });
});

describe("sessionLabel", () => {
  it("uses name when present else sessionId", () => {
    expect(sessionLabel({ sessionId: "id1" })).toBe("id1");
    expect(sessionLabel({ name: "n", sessionId: "id1" })).toBe("n");
  });
});

describe("findSessions", () => {
  const sessions = [
    { sessionId: "s1", name: "alpha", pid: 10 } as any,
    { sessionId: "s2", name: "beta", pid: 20 } as any,
  ];
  it("matches by name prefix", () => {
    expect(findSessions(sessions, "alp").map((x: any) => x.sessionId)).toEqual(["s1"]);
  });
  it("matches by sessionId", () => {
    expect(findSessions(sessions, "s2").map((x: any) => x.sessionId)).toEqual(["s2"]);
  });
  it("returns empty when no match", () => {
    expect(findSessions(sessions, "zzz")).toEqual([]);
  });
});

describe("findSessionsFuzzy", () => {
  const sessions = [
    { sessionId: "s1", name: "alpha", pid: 10 } as any,
    { sessionId: "s2", name: "Interrupt button on alpha", pid: 20 } as any,
  ];
  it("still matches exactly and by prefix like findSessions", () => {
    expect(findSessionsFuzzy(sessions, "s1").map((x: any) => x.sessionId)).toEqual(["s1"]);
    expect(findSessionsFuzzy(sessions, "alp").map((x: any) => x.sessionId)).toEqual(["s1"]);
  });
  it("falls back to substring match when the slug went stale after a rename", () => {
    expect(findSessionsFuzzy(sessions, "on alpha").map((x: any) => x.sessionId)).toEqual(["s2"]);
  });
  it("matches case-insensitively", () => {
    expect(findSessionsFuzzy(sessions, "interrupt button").map((x: any) => x.sessionId)).toEqual(["s2"]);
  });
  it("returns empty when nothing matches", () => {
    expect(findSessionsFuzzy(sessions, "zzz")).toEqual([]);
  });
  it("returns multiple substring hits for callers to disambiguate", () => {
    const many = [
      { sessionId: "a", name: "Interrupt button on one", pid: 1 } as any,
      { sessionId: "b", name: "Interrupt button on two", pid: 2 } as any,
    ];
    expect(findSessionsFuzzy(many, "interrupt button").map((x: any) => x.sessionId)).toEqual(["a", "b"]);
  });
  it("returns all named sessions for an empty target", () => {
    expect(findSessionsFuzzy(sessions, "").map((x: any) => x.sessionId)).toEqual(["s1", "s2"]);
  });
});

describe("interruptFrame", () => {
  it("builds the control-protocol interrupt request", () => {
    const parsed = JSON.parse(interruptFrame("req-1", "user-cancel"));
    expect(parsed).toEqual({
      type: "control_request",
      request_id: "req-1",
      request: { subtype: "interrupt", reason: "user-cancel" },
    });
  });

  it("uses a custom reason when provided", () => {
    const parsed = JSON.parse(interruptFrame("req-2", "timeout"));
    expect(parsed.request.reason).toBe("timeout");
    expect(parsed.request_id).toBe("req-2");
  });

  it("generates a request id when none is given", () => {
    const parsed = JSON.parse(interruptFrame());
    expect(typeof parsed.request_id).toBe("string");
    expect(parsed.request_id.length).toBeGreaterThan(0);
    expect(parsed.request.subtype).toBe("interrupt");
  });
});

describe("encodeProjectDir", () => {
  it("encodes a path", () => {
    const out = encodeProjectDir("/tmp/foo");
    expect(typeof out).toBe("string");
    expect(out.length).toBeGreaterThan(0);
  });
});

describe("parseTranscriptSessionName", () => {
  it("returns undefined for empty/invalid", () => {
    expect(parseTranscriptSessionName("")).toBeUndefined();
    expect(parseTranscriptSessionName("not json")).toBeUndefined();
  });
  it("prefers custom-title over ai-title", () => {
    const text = [
      JSON.stringify({ type: "ai-title", aiTitle: "auto" }),
      JSON.stringify({ type: "custom-title", customTitle: "manual" }),
    ].join("\n");
    expect(parseTranscriptSessionName(text)).toBe("manual");
  });
  it("uses ai-title when no custom", () => {
    const text = JSON.stringify({ type: "ai-title", aiTitle: "auto" });
    expect(parseTranscriptSessionName(text)).toBe("auto");
  });
  it("agent-name counts as custom", () => {
    const text = [
      JSON.stringify({ type: "ai-title", aiTitle: "auto" }),
      JSON.stringify({ type: "agent-name", agentName: "agent" }),
    ].join("\n");
    expect(parseTranscriptSessionName(text)).toBe("agent");
  });
  it("last custom wins over earlier", () => {
    const text = [
      JSON.stringify({ type: "custom-title", customTitle: "first" }),
      JSON.stringify({ type: "custom-title", customTitle: "second" }),
    ].join("\n");
    expect(parseTranscriptSessionName(text)).toBe("second");
  });
});

/** The pre-prefilter parser (JSON.parse on every line), kept as the oracle. */
function parseEveryLine(text: string): string | undefined {
  let lastCustom: string | undefined;
  let lastAi: string | undefined;
  for (const line of text.split(/\r?\n/)) {
    const raw = line.trim();
    if (raw === "") continue;
    try {
      const e = JSON.parse(raw) as Record<string, unknown>;
      if (e.type === "custom-title" && typeof e.customTitle === "string" && e.customTitle !== "") lastCustom = e.customTitle;
      if (e.type === "agent-name" && typeof e.agentName === "string" && e.agentName !== "") lastCustom = e.agentName;
      if (e.type === "ai-title" && typeof e.aiTitle === "string" && e.aiTitle !== "") lastAi = e.aiTitle;
    } catch {
      // Skip malformed lines.
    }
  }
  return lastCustom ?? lastAi;
}

describe("parseTranscriptSessionName byte prefilter", () => {
  const j = (o: unknown) => JSON.stringify(o);
  const user = (content: string) => j({ type: "user", message: { role: "user", content } });
  /** Mixed transcripts: noise, markers inside message text, malformed and CRLF lines. */
  const transcripts: Record<string, string> = {
    plain: [user("hi"), j({ type: "ai-title", aiTitle: "Auto name" })].join("\n"),
    "custom-after-ai": [j({ type: "ai-title", aiTitle: "auto" }), user("x"), j({ type: "custom-title", customTitle: "mine" })].join("\n"),
    "ai-after-custom": [j({ type: "custom-title", customTitle: "mine" }), j({ type: "ai-title", aiTitle: "later" })].join("\n"),
    "agent-then-custom": [j({ type: "agent-name", agentName: "agent" }), j({ type: "custom-title", customTitle: "custom" })].join("\n"),
    "custom-then-agent": [j({ type: "custom-title", customTitle: "custom" }), j({ type: "agent-name", agentName: "agent" })].join("\n"),
    "marker-in-text": [user('talk about "ai-title" and "custom-title" and "agent-name"'), j({ type: "ai-title", aiTitle: "real" })].join("\n"),
    "marker-in-text-only": user('{"type":"custom-title","customTitle":"fake"}'),
    malformed: ['{"type":"custom-title","customTitle":"broken', j({ type: "ai-title", aiTitle: "survivor" }), "not json -title\""].join("\n"),
    crlf: [user("a"), j({ type: "custom-title", customTitle: "crlf name" })].join("\r\n") + "\r\n",
    "no-trailing-newline": [user("a"), j({ type: "ai-title", aiTitle: "tail" })].join("\n"),
    "empty-values": [j({ type: "ai-title", aiTitle: "keep" }), j({ type: "custom-title", customTitle: "" }), j({ type: "ai-title", aiTitle: 7 })].join("\n"),
    "two-records-one-line": `${j({ type: "ai-title", aiTitle: "a" })}${j({ type: "ai-title", aiTitle: "b" })}`,
    unicode: [user("中文 -name\" 🐦"), j({ type: "custom-title", customTitle: "名字 ✓" })].join("\n"),
    nameless: [user("hello"), user("world")].join("\n"),
    empty: "",
  };

  it("resolves the same name as parsing every line, for each transcript in a temp projects dir", async () => {
    const { readFile, writeFile } = await import("node:fs/promises");
    const dir = mkdtempSync(join(tmpdir(), "name-prefilter-"));
    try {
      for (const [id, text] of Object.entries(transcripts)) {
        const path = join(dir, `${id}.jsonl`);
        await writeFile(path, text);
        const before = parseEveryLine(await readFile(path, "utf8"));
        expect({ id, name: parseTranscriptSessionName(await readFile(path)) }).toEqual({ id, name: before });
        expect({ id, name: parseTranscriptSessionName(text) }).toEqual({ id, name: before });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("ignores malformed lines and markers that only appear in message text", () => {
    expect(parseTranscriptSessionName(transcripts.malformed!)).toBe("survivor");
    expect(parseTranscriptSessionName(transcripts["marker-in-text-only"]!)).toBeUndefined();
    expect(parseTranscriptSessionName(transcripts["marker-in-text"]!)).toBe("real");
  });

  it("keeps file order across marker kinds: the later user-set record wins", () => {
    expect(parseTranscriptSessionName(transcripts["agent-then-custom"]!)).toBe("custom");
    expect(parseTranscriptSessionName(transcripts["custom-then-agent"]!)).toBe("agent");
  });
});

describe("trimValue", () => {
  it("leaves short strings", () => {
    expect(trimValue("abc", 10)).toBe("abc");
  });
  it("trims long strings with suffix", () => {
    const out = trimValue("a".repeat(20), 5) as string;
    expect(out.startsWith("aaaaa")).toBe(true);
    expect(out).toContain("[compressed:");
  });
  it("recurses arrays and objects", () => {
    expect(trimValue({ a: "x".repeat(20), b: ["y".repeat(20)] }, 3)).toEqual({
      a: "xxx… [compressed: 17 more chars]",
      b: ["yyy… [compressed: 17 more chars]"],
    });
  });
  it("leaves primitives", () => {
    expect(trimValue(42)).toBe(42);
    expect(trimValue(null)).toBe(null);
  });
});

describe("compressTranscript", () => {
  it("trims bulky payloads in a temp file", async () => {
    const { mkdtemp, writeFile, readFile, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = await mkdtemp(join(tmpdir(), "ct-"));
    const path = join(dir, "t.jsonl");
    const big = "z".repeat(2000);
    await writeFile(path, JSON.stringify({ type: "tool", content: big }) + "\n", "utf8");
    const r = await compressTranscript(path);
    expect(r.entries).toBe(1);
    expect(r.newBytes).toBeLessThan(r.originalBytes);
    const out = await readFile(path, "utf8");
    expect(out).toContain("[compressed:");
    await rm(dir, { recursive: true });
  });
  it("summary mode replaces file with single compact_boundary entry", async () => {
    const { mkdtemp, writeFile, readFile, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = await mkdtemp(join(tmpdir(), "ct-"));
    const path = join(dir, "t.jsonl");
    await writeFile(path, JSON.stringify({ type: "x" }) + "\n" + JSON.stringify({ type: "y" }) + "\n", "utf8");
    const r = await compressTranscript(path, "summary text");
    expect(r.entries).toBe(1);
    const out = await readFile(path, "utf8");
    const entry = JSON.parse(out.trim());
    expect(entry.type).toBe("assistant");
    expect(entry.message.content[0].text).toBe("summary text");
    await rm(dir, { recursive: true });
  });
});

describe("liveSessionStatus", () => {
  it("reports idle when the session is stopped", () => {
    expect(liveSessionStatus(true, "busy")).toBe("idle");
  });

  it("keeps the original status when not stopped", () => {
    expect(liveSessionStatus(false, "busy")).toBe("busy");
    expect(liveSessionStatus(false, "idle")).toBe("idle");
  });

  it("keeps undefined when not stopped and status was undefined", () => {
    expect(liveSessionStatus(false, undefined)).toBeUndefined();
  });
});

describe("liveSessionWaitingFor", () => {
  it("clears the reason when the session is stopped", () => {
    expect(liveSessionWaitingFor(true, "permission prompt")).toBeUndefined();
  });

  it("keeps the reason when not stopped", () => {
    expect(liveSessionWaitingFor(false, "permission prompt")).toBe("permission prompt");
  });

  it("keeps undefined when not stopped and reason was undefined", () => {
    expect(liveSessionWaitingFor(false, undefined)).toBeUndefined();
  });
});

describe("isStopped", () => {
  it("returns false for a non-existent pid", () => {
    expect(isStopped(999999999)).toBe(false);
  });

  it("returns false for the current process (not stopped)", () => {
    expect(isStopped(process.pid)).toBe(false);
  });
});

describe("promptFromLine", () => {
  const humanEntry = JSON.stringify({
    type: "user",
    message: { role: "user", content: "run the tests" },
    origin: { kind: "human" },
    turnOrigin: "human",
    timestamp: new Date().toISOString(),
  });

  it("treats a human-origin entry as a typed prompt", () => {
    const p = promptFromLine(humanEntry, 1);
    expect(p?.kind).toBe("typed");
    expect(p?.text).toBe("run the tests");
    expect(p?.line).toBe(1);
  });

  it("recognizes a peer message by envelope even without an origin marker", () => {
    const raw = JSON.stringify({
      type: "user",
      message: { role: "user", content: "Another Claude session sent a message:\nhi" },
    });
    const p = promptFromLine(raw, 2);
    expect(p?.kind).toBe("peer");
    expect(p?.text).toBe("hi");
  });

  it("recognizes a cross-session-message envelope as a peer prompt", () => {
    const raw = JSON.stringify({
      type: "user",
      message: { role: "user", content: '<cross-session-message from-name="po">hi</cross-session-message>' },
    });
    const p = promptFromLine(raw, 3);
    expect(p?.kind).toBe("peer");
    expect(p?.text).toBe("hi");
  });

  it("returns undefined for a plain user entry with no origin marker", () => {
    const raw = JSON.stringify({ type: "user", message: { role: "user", content: "tool-ish content" } });
    expect(promptFromLine(raw, 4)).toBeUndefined();
  });

  it("skips sidechain and tool-result user entries even with markers", () => {
    const sidechain = JSON.stringify({ type: "user", isSidechain: true, origin: { kind: "human" }, message: { role: "user", content: "x" } });
    const toolResult = JSON.stringify({ type: "user", toolUseResult: {}, origin: { kind: "human" }, message: { role: "user", content: "x" } });
    expect(promptFromLine(sidechain, 5)).toBeUndefined();
    expect(promptFromLine(toolResult, 6)).toBeUndefined();
  });

  it("C2: a command's output is not a typed prompt (real records); what was typed is", () => {
    const records = readFileSync(join(import.meta.dir, "../../web/my/session/[name]/__tests__/fixtures/typed-records.jsonl"), "utf8")
      .split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const listed = (kind: string) =>
      records.filter((r) => r.case === kind).map((r) => promptFromLine(JSON.stringify(r), 1)?.text).filter(Boolean);
    expect(listed("bash")).toEqual([]);
    expect(listed("interrupt")).toEqual([]);
    expect(listed("line")).toEqual(["sample"]);
    const quoting = { type: "user", origin: { kind: "human" }, message: { content: "<bash-stdout>x</bash-stdout>" } };
    expect(promptFromLine(JSON.stringify(quoting), 1)?.kind).toBe("typed");
  });

  it("skips entries whose cleaned text is empty", () => {
    const raw = JSON.stringify({
      type: "user",
      origin: { kind: "peer" },
      message: { role: "user", content: "<cross-session-message from-name=\"po\"></cross-session-message>" },
    });
    expect(promptFromLine(raw, 7)).toBeUndefined();
  });
});

describe("duplicateSession", () => {
  it("copies an existing transcript verbatim and pins the original name", async () => {
    const { mkdir, writeFile, readFile, rm } = await import("node:fs/promises");
    const { randomUUID } = await import("node:crypto");
    const { join } = await import("node:path");
    const cwd = `/tmp/dup-test-${randomUUID()}`;
    const sessionId = randomUUID();
    const projectDir = encodeProjectDir(cwd);
    const dir = join(projectsDir(), projectDir);
    await mkdir(dir, { recursive: true });
    const srcPath = join(dir, `${sessionId}.jsonl`);
    const content = JSON.stringify({ type: "user", message: { role: "user", content: "hi" } }) + "\n";
    await writeFile(srcPath, content, "utf8");

    const beforeNames = await readSessionNames();
    const s = { sessionId, cwd, name: "my-session", online: false } as any;
    const result = await duplicateSession(s);

    try {
      expect(typeof result.newSessionId).toBe("string");
      expect(result.newSessionId).not.toBe(sessionId);
      expect(result.transcriptPath).toBe(join(dir, `${result.newSessionId}.jsonl`));
      expect(result.pinnedName).toBe("my-session");
      const copied = await readFile(result.transcriptPath!, "utf8");
      expect(copied).toBe(content);
      const names = await readSessionNames();
      expect(names[result.newSessionId]).toBe("my-session");
    } finally {
      await rm(dir, { recursive: true, force: true });
      await mkdir(sessionsDir(), { recursive: true });
      await writeFile(join(sessionsDir(), "names.json"), JSON.stringify(beforeNames), "utf8");
    }
  });

  it("creates an empty transcript file and returns no transcriptPath when source is missing", async () => {
    const { mkdir, writeFile, readFile, rm } = await import("node:fs/promises");
    const { randomUUID } = await import("node:crypto");
    const { join } = await import("node:path");
    const cwd = `/tmp/dup-test-${randomUUID()}`;
    const sessionId = randomUUID();
    // ensure no transcript file exists
    const projectDir = encodeProjectDir(cwd);
    const dir = join(projectsDir(), projectDir);

    const beforeNames = await readSessionNames();
    const s = { sessionId, cwd, online: false } as any;
    const result = await duplicateSession(s);

    try {
      expect(typeof result.newSessionId).toBe("string");
      expect(result.transcriptPath).toBeUndefined();
      expect(result.pinnedName).toBe(sessionId); // sessionLabel falls back to sessionId
      // empty file should have been created
      const dest = join(dir, `${result.newSessionId}.jsonl`);
      const content = await readFile(dest, "utf8");
      expect(content).toBe("");
      const names = await readSessionNames();
      expect(names[result.newSessionId]).toBe(sessionId);
    } finally {
      await rm(dir, { recursive: true, force: true });
      await mkdir(sessionsDir(), { recursive: true });
      await writeFile(join(sessionsDir(), "names.json"), JSON.stringify(beforeNames), "utf8");
    }
  });
});

describe("findOfflineTranscriptPath", () => {
  it("returns undefined for empty sessionId", async () => {
    expect(await findOfflineTranscriptPath("")).toBeUndefined();
  });

  it("returns the path when a matching transcript exists", async () => {
    const { mkdir, writeFile, rm } = await import("node:fs/promises");
    const { randomUUID } = await import("node:crypto");
    const { join } = await import("node:path");
    const cwd = `/tmp/offline-test-${randomUUID()}`;
    const sessionId = randomUUID();
    const projectDir = encodeProjectDir(cwd);
    const dir = join(projectsDir(), projectDir);
    await mkdir(dir, { recursive: true });
    const tp = join(dir, `${sessionId}.jsonl`);
    await writeFile(tp, JSON.stringify({ type: "user", message: { role: "user", content: "hi", cwd } }) + "\n", "utf8");

    try {
      expect(await findOfflineTranscriptPath(sessionId)).toBe(tp);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("returns undefined when no matching transcript exists", async () => {
    const { randomUUID } = await import("node:crypto");
    expect(await findOfflineTranscriptPath(randomUUID())).toBeUndefined();
  });
});

describe("resolveOfflineSession", () => {
  it("returns null when no transcript exists", async () => {
    const { randomUUID } = await import("node:crypto");
    expect(await resolveOfflineSession(randomUUID())).toBeNull();
  });

  it("returns null for empty sessionId", async () => {
    expect(await resolveOfflineSession("")).toBeNull();
  });

  it("builds a minimal SessionInfo when transcript exists", async () => {
    const { mkdir, writeFile, rm } = await import("node:fs/promises");
    const { randomUUID } = await import("node:crypto");
    const { join } = await import("node:path");
    const cwd = `/tmp/offline-resolve-${randomUUID()}`;
    const sessionId = randomUUID();
    const projectDir = encodeProjectDir(cwd);
    const dir = join(projectsDir(), projectDir);
    await mkdir(dir, { recursive: true });
    const tp = join(dir, `${sessionId}.jsonl`);
    await writeFile(tp, JSON.stringify({ type: "user", message: { role: "user", content: "hi" }, cwd }) + "\n", "utf8");

    try {
      const s = await resolveOfflineSession(sessionId);
      expect(s).not.toBeNull();
      expect(s!.sessionId).toBe(sessionId);
      expect(s!.online).toBe(false);
      expect(s!.status).toBe("offline");
      expect(s!.pid).toBe(0);
      expect(s!.stopped).toBe(false);
      expect(typeof s!.startedAt).toBe("number");
      expect(typeof s!.updatedAt).toBe("number");
      // cwd extracted from transcript
      expect(s!.cwd).toBe(cwd);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("names the session like the full scan does: transcript name, overridden by a pinned name", async () => {
    const { mkdir, writeFile, rm } = await import("node:fs/promises");
    const { randomUUID } = await import("node:crypto");
    const { readSessions, clearOfflineSessionsCache, namesFile } = await import("../sessions");
    const titled = randomUUID();
    const pinned = randomUUID();
    const dir = join(projectsDir(), encodeProjectDir(`/tmp/offline-named-${randomUUID()}`));
    await mkdir(dir, { recursive: true });
    await mkdir(sessionsDir(), { recursive: true });
    for (const id of [titled, pinned]) {
      await writeFile(join(dir, `${id}.jsonl`), JSON.stringify({ type: "ai-title", aiTitle: "From transcript" }) + "\n");
    }
    await writeFile(namesFile(), JSON.stringify({ [pinned]: "pinned-name" }));
    try {
      expect((await resolveOfflineSession(titled))?.name).toBe("From transcript");
      expect((await resolveOfflineSession(titled))?.nameSource).toBe("transcript");
      expect((await resolveOfflineSession(pinned))?.name).toBe("pinned-name");
      expect((await resolveOfflineSession(pinned))?.nameSource).toBe("user");
      clearOfflineSessionsCache();
      const scanned = await readSessions(true);
      for (const id of [titled, pinned]) {
        const fromScan = scanned.find((s) => s.sessionId === id);
        expect((await resolveOfflineSession(id))?.name).toBe(fromScan?.name);
      }
    } finally {
      clearOfflineSessionsCache();
      await rm(namesFile(), { force: true });
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("falls back to the same cwd as the full scan when the transcript records none", async () => {
    const { mkdir, writeFile, rm } = await import("node:fs/promises");
    const { randomUUID } = await import("node:crypto");
    const { readSessions, clearOfflineSessionsCache } = await import("../sessions");
    const id = randomUUID();
    const project = encodeProjectDir(`/tmp/offline-nocwd-${randomUUID()}`);
    const dir = join(projectsDir(), project);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, `${id}.jsonl`), JSON.stringify({ type: "user", message: { content: "hi" } }) + "\n");
    try {
      clearOfflineSessionsCache();
      const fromScan = (await readSessions(true)).find((s) => s.sessionId === id);
      expect(fromScan?.cwd).toBe(project);
      expect((await resolveOfflineSession(id))?.cwd).toBe(project);
    } finally {
      clearOfflineSessionsCache();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("readSessions offline-scan cache", () => {
  it("reuses the offline scan on a repeat call and drops it when projects/ mtime changes", async () => {
    const { mkdir, writeFile, rm, utimes } = await import("node:fs/promises");
    const { randomUUID } = await import("node:crypto");
    const { join } = await import("node:path");
    const { readSessions, clearOfflineSessionsCache } = await import("../sessions");

    clearOfflineSessionsCache();
    const sessionId = randomUUID();
    const projectDir = join(projectsDir(), "cache-test-project");
    await mkdir(projectDir, { recursive: true });
    await writeFile(
      join(projectDir, `${sessionId}.jsonl`),
      JSON.stringify({ type: "user", message: { role: "user", content: "hi" }, cwd: "/cache/test" }) + "\n",
      "utf8",
    );

    try {
      const first = await readSessions(true);
      expect(first.some((s) => s.sessionId === sessionId)).toBe(true);

      // A transcript added behind the cache's back is invisible until the TTL
      // expires or projects/ mtime changes.
      const lateId = randomUUID();
      await writeFile(join(projectDir, `${lateId}.jsonl`), "{}\n", "utf8");
      const cached = await readSessions(true);
      expect(cached.some((s) => s.sessionId === lateId)).toBe(false);

      // Bump projects/ mtime: the next read rescans and sees the new file.
      const future = new Date(Date.now() + 60_000);
      await utimes(projectsDir(), future, future);
      const fresh = await readSessions(true);
      expect(fresh.some((s) => s.sessionId === lateId)).toBe(true);
    } finally {
      clearOfflineSessionsCache();
      await rm(projectDir, { recursive: true, force: true });
    }
  });

  it("still lists a session that was live when the cache was filled and is offline now", async () => {
    const { mkdir, writeFile, rm } = await import("node:fs/promises");
    const { randomUUID } = await import("node:crypto");
    const { join } = await import("node:path");
    const { readSessions, clearOfflineSessionsCache } = await import("../sessions");

    clearOfflineSessionsCache();
    const sessionId = randomUUID();
    const projectDir = join(projectsDir(), "cache-live-to-offline");
    const pidFile = join(sessionsDir(), `${process.pid}.json`);
    await mkdir(projectDir, { recursive: true });
    await mkdir(sessionsDir(), { recursive: true });
    await writeFile(join(projectDir, `${sessionId}.jsonl`), "{}\n", "utf8");
    await writeFile(pidFile, JSON.stringify({ pid: process.pid, sessionId, cwd: "/cache/live" }), "utf8");

    try {
      const live = await readSessions(true);
      expect(live.filter((s) => s.sessionId === sessionId).map((s) => s.online)).toEqual([true]);

      await rm(pidFile, { force: true });
      const later = await readSessions(true);
      expect(later.filter((s) => s.sessionId === sessionId).map((s) => s.online)).toEqual([false]);
    } finally {
      clearOfflineSessionsCache();
      await rm(pidFile, { force: true });
      await rm(projectDir, { recursive: true, force: true });
    }
  });
});

describe("readTranscriptModel", () => {
  it("returns the newest model id in the transcript, unescaped and trimmed", async () => {
    const { mkdir, writeFile, rm } = await import("node:fs/promises");
    const cwd = "/repo/model-demo";
    const projectDir = join(projectsDir(), encodeProjectDir(cwd));
    await mkdir(projectDir, { recursive: true });
    const lines = [
      JSON.stringify({ type: "api-request", params: { model: "claude-opus-5-5" } }),
      JSON.stringify({ type: "assistant", message: { model: "claude-opus-5-5" } }),
      JSON.stringify({ type: "api-request", params: { model: "  claude-haiku-5-5 " } }),
    ];
    await writeFile(join(projectDir, "model-demo.jsonl"), lines.join("\n") + "\n", "utf8");
    try {
      expect(await readTranscriptModel({ cwd, sessionId: "model-demo" })).toBe("claude-haiku-5-5");
    } finally {
      await rm(projectDir, { recursive: true, force: true });
    }
  });

  it("skips <synthetic> entries, which local commands write after the real turn", async () => {
    const { mkdir, writeFile, rm } = await import("node:fs/promises");
    const cwd = "/repo/model-synthetic";
    const projectDir = join(projectsDir(), encodeProjectDir(cwd));
    await mkdir(projectDir, { recursive: true });
    const lines = [
      JSON.stringify({ type: "assistant", message: { model: "claude-opus-5-5" } }),
      JSON.stringify({ type: "assistant", message: { model: "<synthetic>" } }),
    ];
    await writeFile(join(projectDir, "synthetic.jsonl"), lines.join("\n") + "\n", "utf8");
    try {
      expect(await readTranscriptModel({ cwd, sessionId: "synthetic" })).toBe("claude-opus-5-5");
    } finally {
      await rm(projectDir, { recursive: true, force: true });
    }
  });

  it("finds the newest model even when it sits beyond the first tail chunk", async () => {
    const { mkdir, writeFile, rm } = await import("node:fs/promises");
    const cwd = "/repo/model-far";
    const projectDir = join(projectsDir(), encodeProjectDir(cwd));
    await mkdir(projectDir, { recursive: true });
    // One line longer than the scan chunk, so the model id is only reachable
    // from an earlier chunk: a single-chunk read would cut it at the boundary.
    const filler = "x".repeat(1024 * 1024 + 64);
    const lines = [
      JSON.stringify({ type: "assistant", message: { model: "claude-opus-5-5" } }),
      JSON.stringify({ type: "assistant", message: { model: "claude-haiku-5-5", note: filler } }),
    ];
    await writeFile(join(projectDir, "far.jsonl"), lines.join("\n") + "\n", "utf8");
    try {
      expect(await readTranscriptModel({ cwd, sessionId: "far" })).toBe("claude-haiku-5-5");
    } finally {
      await rm(projectDir, { recursive: true, force: true });
    }
  });

  it("is undefined for a missing transcript or one with no model", async () => {
    const { mkdir, writeFile, rm } = await import("node:fs/promises");
    expect(await readTranscriptModel({ cwd: "/repo/no-such-project", sessionId: "nope" })).toBeUndefined();

    const cwd = "/repo/model-empty";
    const projectDir = join(projectsDir(), encodeProjectDir(cwd));
    await mkdir(projectDir, { recursive: true });
    await writeFile(join(projectDir, "empty.jsonl"), JSON.stringify({ type: "user", message: { role: "user" } }) + "\n", "utf8");
    try {
      expect(await readTranscriptModel({ cwd, sessionId: "empty" })).toBeUndefined();
    } finally {
      await rm(projectDir, { recursive: true, force: true });
    }
  });
});

// procStart is the delivery marker's process-identity field, and the check
// that uses it fails open: if the read path stopped carrying the field, both
// sides would be undefined, compare equal, and a stale marker would suppress
// the interrupt that keeps a queued message from being dropped.
const slHome = useTempHome("sl-");

const originalConfigDir = process.env.CLAUDE_CONFIG_DIR;
beforeEach(() => {
  process.env.CLAUDE_CONFIG_DIR = join(slHome(), ".claude");
});
afterAll(() => {
  if (originalConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = originalConfigDir;
});

describe("readSessionsLive", () => {
  it("carries procStart through from the session file", async () => {
    mkdirSync(sessionsDir(), { recursive: true });
    writeFileSync(
      join(sessionsDir(), `${process.pid}.json`),
      JSON.stringify({
        pid: process.pid,
        sessionId: "s-1",
        cwd: "/tmp/proj",
        startedAt: 1,
        procStart: "Fri Dec 11 14:29:56 2026",
      }),
    );
    const live = await readSessionsLive();
    expect(live.map((s) => [s.sessionId, s.online, s.procStart])).toEqual([
      ["s-1", true, "Fri Dec 11 14:29:56 2026"],
    ]);
  });
});
