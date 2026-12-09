import { afterAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { bunMockModule } from "modality-bun-kit";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import * as scripts from "../../../../../scripts/index";
import { sessionStatusRank } from "../../../../../lib/status";

const actual = await import("../../../../../lib/sessions");

let listed: any[] = [];
let offlinePath: string | null = null;
let metaHero: string | undefined = "SARAH";
let metaThrows = false;
const metaCalls: { cwd: string; sessionId: string }[] = [];

const resetSessions = await bunMockModule(
  "../../../../../lib/sessions",
  () => ({
    ...actual,
    readSessions: async () => listed,
    readSessionsLive: async () => listed,
    findSessionsFuzzy: (all: any[], name: string) =>
      all.filter((s) => s.name === name),
    findOfflineTranscriptPath: async () => offlinePath,
    readTranscriptMeta: async (s: { cwd: string; sessionId: string }) => {
      metaCalls.push(s);
      if (metaThrows) throw new Error("meta read failed");
      return { hero: metaHero };
    },
  }),
  import.meta.dir
);

const {
  pickBestSession,
  stripToolResults,
  stripThinking,
  findToolById,
  fetchThinking,
  fetchSessionData,
  fetchSessionStatus,
} = await import("../session-data");

const tmpDir = mkdtempSync(join(tmpdir(), "session-data-hero-"));

afterAll(() => {
  resetSessions();
  rmSync(tmpDir, { recursive: true, force: true });
});

beforeEach(() => {
  metaCalls.length = 0;
  metaHero = "SARAH";
  metaThrows = false;
  offlinePath = null;
});

describe("sessionStatusRank", () => {
  it("ranks statuses", () => {
    expect(sessionStatusRank("busy")).toBe(4);
    expect(sessionStatusRank("waiting")).toBe(3);
    expect(sessionStatusRank("active")).toBe(3);
    expect(sessionStatusRank("idle")).toBe(2);
    expect(sessionStatusRank("shell")).toBe(1);
    expect(sessionStatusRank(undefined)).toBe(0);
    expect(sessionStatusRank("other")).toBe(0);
  });
});

describe("pickBestSession", () => {
  it("returns null for empty", () => {
    expect(pickBestSession([])).toBeNull();
  });
  it("returns single", () => {
    const s = { sessionId: "a", pid: 1, online: true, status: "idle", updatedAt: 5 } as any;
    expect(pickBestSession([s])).toBe(s);
  });
  it("prefers online", () => {
    const off = { sessionId: "off", pid: 0, online: false, status: "busy", updatedAt: 100 } as any;
    const on = { sessionId: "on", pid: 2, online: true, status: "idle", updatedAt: 1 } as any;
    expect(pickBestSession([off, on])?.sessionId).toBe("on");
  });
  it("prefers busy over active", () => {
    const a = { sessionId: "a", pid: 1, online: true, status: "active", updatedAt: 1 } as any;
    const b = { sessionId: "b", pid: 2, online: true, status: "busy", updatedAt: 1 } as any;
    expect(pickBestSession([a, b])?.sessionId).toBe("b");
  });
  it("ties broken by updatedAt", () => {
    const a = { sessionId: "a", pid: 1, online: true, status: "idle", updatedAt: 5 } as any;
    const b = { sessionId: "b", pid: 2, online: true, status: "idle", updatedAt: 10 } as any;
    expect(pickBestSession([a, b])?.sessionId).toBe("b");
  });
});


describe("stripToolResults", () => {
  it("removes input/result/resultHtml from every tool", () => {
    const entries = [
      { tools: [{ id: "t1", name: "bash", input: { cmd: "ls" }, result: "out", resultHtml: "<p>out</p>" }] },
    ];
    stripToolResults(entries);
    expect(entries[0]!.tools![0]!.input).toBeUndefined();
    expect(entries[0]!.tools![0]!.result).toBeUndefined();
    expect(entries[0]!.tools![0]!.resultHtml).toBeUndefined();
    expect(entries[0]!.tools![0]!.id).toBe("t1");
  });

  it("keeps only a normalized nested description while deleting the rest of the payload", () => {
    const entries = [
      {
        tools: [
          {
            id: "t1",
            name: "bash",
            input: {
              cmd: "ls",
              description: "  Run   the\tfull\nBun test suite  ",
            },
            result: "out",
            resultHtml: "<p>out</p>",
          },
          { id: "t2", name: "bash", input: { cmd: "pwd", description: "   " } },
          { id: "t3", name: "bash", input: { cmd: "echo", description: 42 } },
        ],
      },
    ];
    stripToolResults(entries);
    const [withDescription, blankDescription, nonStringDescription] =
      entries[0]!.tools!;
    expect(withDescription.input).toEqual({
      description: "Run the full Bun test suite",
    });
    expect(withDescription.description).toBeUndefined();
    expect(withDescription.result).toBeUndefined();
    expect(withDescription.resultHtml).toBeUndefined();
    expect(withDescription.cmd).toBeUndefined();
    expect(blankDescription.input).toBeUndefined();
    expect(blankDescription.description).toBeUndefined();
    expect(nonStringDescription.input).toBeUndefined();
    expect(nonStringDescription.description).toBeUndefined();
  });

  it("keeps only a normalized nested file_path for read/edit/write tools", () => {
    const entries = [
      {
        tools: [
          {
            id: "r",
            name: "read",
            input: {
              file_path: "  /tmp/a  b.txt  ",
              path: "/fallback.txt",
              content: "x",
            },
            result: "out",
            resultHtml: "<p>out</p>",
          },
          {
            id: "e",
            name: "edit",
            input: { path: "  /tmp/edit.txt  ", content: "x" },
          },
          {
            id: "w",
            name: "write",
            input: { file_path: "  /tmp/write.txt  ", path: "/other.txt" },
          },
          { id: "n", name: "read", input: { content: "x" } },
          { id: "s", name: "WRITE", input: { file_path: "/tmp/upper.txt" } },
        ],
      },
    ];
    stripToolResults(entries);
    const [read, edit, write, none, upper] = entries[0]!.tools!;
    expect(read.input).toEqual({ file_path: "/tmp/a b.txt" });
    expect(edit.input).toEqual({ file_path: "/tmp/edit.txt" });
    expect(write.input).toEqual({ file_path: "/tmp/write.txt" });
    expect(upper.input).toEqual({ file_path: "/tmp/upper.txt" });
    expect(none.input).toBeUndefined();
    for (const tool of [read, edit, write, none, upper]) {
      expect(tool.result).toBeUndefined();
      expect(tool.resultHtml).toBeUndefined();
      expect(tool.content).toBeUndefined();
      expect(tool.path).toBeUndefined();
    }
  });

  it("drops input for an unknown tool even when it has a description", () => {
    const entries = [
      {
        tools: [
          {
            id: "u",
            name: "customTool",
            type: "tool_use",
            input: { description: "Run a custom check", cmd: "x" },
            result: "out",
            resultHtml: "<p>out</p>",
          },
        ],
      },
    ];
    stripToolResults(entries);
    const [unknown] = entries[0]!.tools!;
    expect(unknown.input).toBeUndefined();
    expect(unknown.result).toBeUndefined();
    expect(unknown.resultHtml).toBeUndefined();
    expect(unknown.id).toBe("u");
    expect(unknown.name).toBe("customTool");
    expect(unknown.type).toBe("tool_use");
  });

  it("keeps only the method for counter tools, including qualified names", () => {
    const entries = [
      {
        tools: [
          {
            id: "c",
            name: "counter",
            input: { method: "*review", content: "full payload" },
            result: "out",
            resultHtml: "<p>out</p>",
          },
          {
            id: "m",
            name: "mcp__counter___counter__executemethod",
            input: { method: "*assemble", content: "full payload" },
          },
        ],
      },
    ];
    stripToolResults(entries);
    const [counter, qualified] = entries[0]!.tools!;
    expect(counter.input).toEqual({ method: "*review" });
    expect(qualified.input).toEqual({ method: "*assemble" });
    for (const tool of [counter, qualified]) {
      expect(tool.result).toBeUndefined();
      expect(tool.resultHtml).toBeUndefined();
    }
  });

  it("is a no-op when there are no tools", () => {
    const entries = [{ text: "hi" }, { tools: null }];
    expect(() => stripToolResults(entries)).not.toThrow();
  });

  it("handles empty entries array", () => {
    expect(() => stripToolResults([])).not.toThrow();
  });
});

describe("stripThinking", () => {
  it("moves thinking into hasThinking and removes the body", () => {
    const entries = [
      { text: "hi", thinking: "reasoning" },
      { text: "ho", thinking: "" },
    ];
    stripThinking(entries);
    expect(entries[0]!.hasThinking).toBe(true);
    expect(entries[0]!.thinking).toBeUndefined();
    expect(entries[1]!.hasThinking).toBe(false);
    expect(entries[1]!.thinking).toBeUndefined();
  });

  it("is a no-op for entries without a thinking key", () => {
    const entries = [{ text: "hi" }];
    expect(() => stripThinking(entries)).not.toThrow();
    expect(entries[0]!.hasThinking).toBeUndefined();
  });

  it("handles empty entries array", () => {
    expect(() => stripThinking([])).not.toThrow();
  });
});

describe("fetchThinking", () => {
  it("returns missing name or index when name is empty", async () => {
    const r = await fetchThinking("", 0);
    expect(r.success).toBe(false);
    expect(r.error).toBe("missing name or index");
  });

  it("returns missing name or index when index is NaN", async () => {
    const r = await fetchThinking("name", NaN);
    expect(r.success).toBe(false);
    expect(r.error).toBe("missing name or index");
  });

  it("returns missing name or index when index is null", async () => {
    const r = await fetchThinking("name", null as any);
    expect(r.success).toBe(false);
    expect(r.error).toBe("missing name or index");
  });
});

describe("findToolById", () => {
  it("returns the tool data when id matches", () => {
    const entries = [
      { tools: [{ id: "t1", name: "bash", input: { cmd: "ls" }, result: "out", resultHtml: "<p>out</p>" }] },
    ];
    expect(findToolById(entries, "t1")).toEqual({ input: { cmd: "ls" }, result: "out", resultHtml: "<p>out</p>" });
  });

  it("returns undefined when id does not match", () => {
    const entries = [
      { tools: [{ id: "t1", name: "bash" }] },
    ];
    expect(findToolById(entries, "nope")).toBeUndefined();
  });

  it("searches across multiple entries", () => {
    const entries = [
      { tools: [{ id: "a", name: "x" }] },
      { tools: [{ id: "b", name: "y", result: "found" }] },
    ];
    expect(findToolById(entries, "b")?.result).toBe("found");
  });

  it("returns undefined for empty entries", () => {
    expect(findToolById([], "t1")).toBeUndefined();
  });
});

describe("hero propagation", () => {
  it("reads hero from transcript meta in the status-only path", async () => {
    listed = [{ name: "alpha", sessionId: "s1", cwd: "/work/alpha", online: true, status: "idle", updatedAt: 1 }];
    metaHero = "SARAH";
    const r = await fetchSessionData("alpha", { includeEntries: false });
    expect(r.success).toBe(true);
    expect(r.data?.hero).toBe("SARAH");
    expect(metaCalls).toEqual([{ cwd: "/work/alpha", sessionId: "s1" }]);
  });

  it("prefers transcript meta over a session-list hero", async () => {
    listed = [{ name: "alpha", sessionId: "s1", cwd: "/work/alpha", online: true, status: "idle", hero: "OLD", updatedAt: 1 }];
    metaHero = "NEW";
    const r = await fetchSessionData("alpha", { includeEntries: false });
    expect(r.data?.hero).toBe("NEW");
  });

  it("falls back to a session-list hero when transcript meta has none", async () => {
    listed = [{ name: "alpha", sessionId: "s1", cwd: "/work/alpha", online: true, status: "idle", hero: "OLD", updatedAt: 1 }];
    metaHero = undefined;
    const r = await fetchSessionData("alpha", { includeEntries: false });
    expect(r.data?.hero).toBe("OLD");
  });

  it("falls back to null when neither source has a hero", async () => {
    listed = [{ name: "alpha", sessionId: "s1", cwd: "/work/alpha", online: true, status: "idle", updatedAt: 1 }];
    metaHero = undefined;
    const r = await fetchSessionData("alpha", { includeEntries: false });
    expect(r.data?.hero).toBeNull();
  });

  it("falls back to null when the transcript meta read throws", async () => {
    listed = [{ name: "alpha", sessionId: "s1", cwd: "/work/alpha", online: true, status: "idle", updatedAt: 1 }];
    metaThrows = true;
    const r = await fetchSessionData("alpha", { includeEntries: false });
    expect(r.data?.hero).toBeNull();
  });

  it("uses null for an offline transcript without a session file", async () => {
    listed = [];
    offlinePath = "/tmp/offline.jsonl";
    const r = await fetchSessionData("alpha", { includeEntries: false });
    expect(r.success).toBe(true);
    expect(r.data?.status).toBe("offline");
    expect(r.data?.hero).toBeNull();
    expect(metaCalls).toHaveLength(0);
    offlinePath = null;
  });

  it("reads hero from transcript meta in the status refresh", async () => {
    listed = [{ name: "alpha", sessionId: "s1", cwd: "/work/alpha", online: true, status: "busy", updatedAt: 1 }];
    metaHero = "JAMES";
    const r = await fetchSessionStatus("alpha");
    expect(r.success).toBe(true);
    expect(r.data?.hero).toBe("JAMES");
    expect(metaCalls).toEqual([{ cwd: "/work/alpha", sessionId: "s1" }]);
  });

  it("skips the transcript meta read when the caller already has a fresh hero", async () => {
    listed = [{ name: "alpha", sessionId: "s1", cwd: "/work/alpha", online: true, status: "busy", updatedAt: 1 }];
    metaHero = "JAMES";
    const r = await fetchSessionStatus("alpha", { includeHero: false });
    expect(r.success).toBe(true);
    expect(r.data?.hero).toBeUndefined();
    expect(metaCalls).toHaveLength(0);
  });

  it("defaults status refresh hero to null when transcript meta has none", async () => {
    listed = [{ name: "alpha", sessionId: "s1", cwd: "/work/alpha", online: true, status: "idle", updatedAt: 1 }];
    metaHero = undefined;
    const r = await fetchSessionStatus("alpha");
    expect(r.data?.hero).toBeNull();
  });

  it("falls back to a session-list hero in the status refresh when meta throws", async () => {
    listed = [{ name: "alpha", sessionId: "s1", cwd: "/work/alpha", online: true, status: "idle", hero: "OLD", updatedAt: 1 }];
    metaThrows = true;
    const r = await fetchSessionStatus("alpha");
    expect(r.data?.hero).toBe("OLD");
  });

  it("keeps hero from the no-transcript path", async () => {
    listed = [{ name: "alpha", sessionId: "s1", online: true, status: "idle", updatedAt: 1 }];
    spyOn(scripts.aiTool, "execute").mockResolvedValue({
      success: true,
      data: { name: "alpha", transcriptPath: null, hero: "WANDA" },
    } as any);
    const r = await fetchSessionData("alpha");
    expect(r.success).toBe(true);
    expect(r.data?.entries).toEqual([]);
    expect(r.data?.hero).toBe("WANDA");
  });

  it("keeps hero from the initial transcript path", async () => {
    listed = [{ name: "alpha", sessionId: "s1", online: true, status: "idle", updatedAt: 1 }];
    const transcript = join(tmpDir, "transcript.jsonl");
    writeFileSync(
      transcript,
      JSON.stringify({ type: "user", message: { content: "hi" } }) + "\n"
    );
    spyOn(scripts.aiTool, "execute").mockResolvedValue({
      success: true,
      data: { name: "alpha", transcriptPath: transcript, hero: "PETER" },
    } as any);
    const r = await fetchSessionData("alpha");
    expect(r.success).toBe(true);
    expect(r.data?.entries).toHaveLength(1);
    expect(r.data?.hero).toBe("PETER");
  });

  it("defaults the transcript path hero to null when absent", async () => {
    listed = [{ name: "alpha", sessionId: "s1", online: true, status: "idle", updatedAt: 1 }];
    const transcript = join(tmpDir, "no-hero.jsonl");
    writeFileSync(
      transcript,
      JSON.stringify({ type: "user", message: { content: "hi" } }) + "\n"
    );
    spyOn(scripts.aiTool, "execute").mockResolvedValue({
      success: true,
      data: { name: "alpha", transcriptPath: transcript },
    } as any);
    const r = await fetchSessionData("alpha");
    expect(r.data?.hero).toBeNull();
  });
});

describe("stale UUID fast-fail", () => {
  it("returns not-found for an unknown UUID without the full offline scan", async () => {
    const { clearOfflineSessionsCache } = await import("../../../../../lib/sessions");
    clearOfflineSessionsCache();
    listed = []; // no live session matches
    offlinePath = null; // no transcript on disk for this id
    const r = await fetchSessionData("deadbeef-0000-0000-0000-000000000000", { includeEntries: false });
    expect(r.success).toBe(false);
    expect(r.error).toBe("session not found");
  });

  it("still resolves a real offline session found on disk", async () => {
    listed = [];
    offlinePath = "/tmp/real-offline.jsonl";
    const r = await fetchSessionData("alpha", { includeEntries: false });
    expect(r.success).toBe(true);
    expect(r.data?.status).toBe("offline");
    offlinePath = null;
  });
});
