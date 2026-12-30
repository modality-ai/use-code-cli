import { afterAll, afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { bunMockModule } from "modality-bun-kit";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { inTurn } from "../../../../../lib/__tests__/named-cases";
import { sessionStatusRank } from "../../../../../lib/status";

const actual = await import("../../../../../lib/sessions");

let listed: any[] = [];
/** Returned only by readSessions(true): sessions absent from the live list. */
let offlineListed: any[] = [];
let offlinePath: string | null = null;
let listedTranscript: string | undefined;
let metaHero: string | undefined = "SARAH";
let metaThrows = false;
const metaCalls: { cwd: string; sessionId: string }[] = [];

const resetSessions = await bunMockModule(
  "../../../../../lib/sessions",
  () => ({
    ...actual,
    readSessions: async (includeOffline?: boolean) => (includeOffline ? [...listed, ...offlineListed] : listed),
    readSessionsLive: async () => listed,
    findSessionsFuzzy: (all: any[], name: string) =>
      all.filter((s) => s.name === name),
    findOfflineTranscriptPath: async () => offlinePath,
    transcriptPath: async () => listedTranscript,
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
  stripRedundantText,
  findToolById,
  fetchThinking,
  fetchSessionData,
  fetchSessionStatus,
  readBrowserEntries,
} = await import("../session-data");
// Imported only after the lib/sessions mock, like session-data itself: when an
// earlier test file already loaded scripts/index, mocking lib/sessions makes Bun
// re-evaluate it, and a static import would hold the stale copy, so a spy on
// its aiTool would never reach the aiTool session-data calls.
const scripts = await import("../../../../../scripts/index");
const { parseTranscript: parseTranscriptForTest } = await import("../../../../../lib/transcript");

const tmpDir = mkdtempSync(join(tmpdir(), "session-data-hero-"));

afterAll(() => {
  resetSessions();
  rmSync(tmpDir, { recursive: true, force: true });
});

const setUp = () => {
  metaCalls.length = 0;
  metaHero = "SARAH";
  metaThrows = false;
  offlinePath = null;
  listedTranscript = undefined;
};
beforeEach(setUp);

// Hero tests spy on aiTool.execute without restoring; never let a stub outlive its test.
const tearDown = () => {
  (scripts.aiTool.execute as { mockRestore?: () => void }).mockRestore?.();
};
afterEach(tearDown);
const fresh = () => { tearDown(); setUp(); };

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
  it("picks online first, then the busier, then the newer", () => inTurn({
    "returns null for empty": () => {
      expect(pickBestSession([])).toBeNull();
    },
    "returns single": () => {
      const s = { sessionId: "a", pid: 1, online: true, status: "idle", updatedAt: 5 } as any;
      expect(pickBestSession([s])).toBe(s);
    },
    "prefers online": () => {
      const off = { sessionId: "off", pid: 0, online: false, status: "busy", updatedAt: 100 } as any;
      const on = { sessionId: "on", pid: 2, online: true, status: "idle", updatedAt: 1 } as any;
      expect(pickBestSession([off, on])?.sessionId).toBe("on");
    },
    "prefers busy over active": () => {
      const a = { sessionId: "a", pid: 1, online: true, status: "active", updatedAt: 1 } as any;
      const b = { sessionId: "b", pid: 2, online: true, status: "busy", updatedAt: 1 } as any;
      expect(pickBestSession([a, b])?.sessionId).toBe("b");
    },
    "ties broken by updatedAt": () => {
      const a = { sessionId: "a", pid: 1, online: true, status: "idle", updatedAt: 5 } as any;
      const b = { sessionId: "b", pid: 2, online: true, status: "idle", updatedAt: 10 } as any;
      expect(pickBestSession([a, b])?.sessionId).toBe("b");
    },
  }));
});


describe("stripToolResults", () => {
  it("strips every payload, keeping only the normalised field a tool's row shows", () => inTurn({
    "removes input/result/resultHtml from every tool": () => {
      const entries: any[] = [
        { tools: [{ id: "t1", name: "bash", input: { cmd: "ls" }, result: "out", resultHtml: "<p>out</p>" }] },
      ];
      stripToolResults(entries);
      expect(entries[0]!.tools![0]!.input).toBeUndefined();
      expect(entries[0]!.tools![0]!.result).toBeUndefined();
      expect(entries[0]!.tools![0]!.resultHtml).toBeUndefined();
      expect(entries[0]!.tools![0]!.id).toBe("t1");
    },
    "keeps only a normalized nested description while deleting the rest of the payload": () => {
      const entries: any[] = [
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
        entries[0]!.tools! as any[];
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
    },
    "keeps only a normalized nested file_path for read/edit/write tools": () => {
      const entries: any[] = [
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
      const [read, edit, write, none, upper] = entries[0]!.tools! as any[];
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
    },
    "drops input for an unknown tool even when it has a description": () => {
      const entries: any[] = [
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
      const [unknown] = entries[0]!.tools! as any[];
      expect(unknown.input).toBeUndefined();
      expect(unknown.result).toBeUndefined();
      expect(unknown.resultHtml).toBeUndefined();
      expect(unknown.id).toBe("u");
      expect(unknown.name).toBe("customTool");
      expect(unknown.type).toBe("tool_use");
    },
    "keeps only the method for counter tools, including qualified names": () => {
      const entries: any[] = [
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
      const [counter, qualified] = entries[0]!.tools! as any[];
      expect(counter.input).toEqual({ method: "*review" });
      expect(qualified.input).toEqual({ method: "*assemble" });
      for (const tool of [counter, qualified]) {
        expect(tool.result).toBeUndefined();
        expect(tool.resultHtml).toBeUndefined();
      }
    },
    "is a no-op when there are no tools": () => {
      const entries = [{ text: "hi" }, { tools: null }];
      expect(() => stripToolResults(entries)).not.toThrow();
    },
    "handles empty entries array": () => {
      expect(() => stripToolResults([])).not.toThrow();
    },
  }));

});

describe("stripThinking", () => {
  it("replaces the thinking body with hasThinking", () => inTurn({
    "moves thinking into hasThinking and removes the body": () => {
      const entries: any[] = [
        { text: "hi", thinking: "reasoning" },
        { text: "ho", thinking: "" },
      ];
      stripThinking(entries);
      expect(entries[0]!.hasThinking).toBe(true);
      expect(entries[0]!.thinking).toBeUndefined();
      expect(entries[1]!.hasThinking).toBe(false);
      expect(entries[1]!.thinking).toBeUndefined();
    },
    "is a no-op for entries without a thinking key": () => {
      const entries: any[] = [{ text: "hi" }];
      expect(() => stripThinking(entries)).not.toThrow();
      expect(entries[0]!.hasThinking).toBeUndefined();
    },
    "handles empty entries array": () => {
      expect(() => stripThinking([])).not.toThrow();
    },
  }));

});

describe("fetchThinking", () => {
  it("refuses an empty name and a missing index", () => inTurn({
    "returns missing name or index when name is empty": async () => {
      const r = await fetchThinking("", 0);
      expect(r.success).toBe(false);
      expect(r.error).toBe("missing name or index");
    },
    "returns missing name or index when index is NaN": async () => {
      const r = await fetchThinking("name", NaN);
      expect(r.success).toBe(false);
      expect(r.error).toBe("missing name or index");
    },
    "returns missing name or index when index is null": async () => {
      const r = await fetchThinking("name", null as any);
      expect(r.success).toBe(false);
      expect(r.error).toBe("missing name or index");
    },
  }));

});

describe("findToolById", () => {
  it("finds the tool with that id in any entry", () => inTurn({
    "returns the tool data when id matches": () => {
      const entries: any[] = [
        { tools: [{ id: "t1", name: "bash", input: { cmd: "ls" }, result: "out", resultHtml: "<p>out</p>" }] },
      ];
      expect(findToolById(entries, "t1")).toEqual({ input: { cmd: "ls" }, result: "out", resultHtml: "<p>out</p>" });
    },
    "returns undefined when id does not match": () => {
      const entries: any[] = [
        { tools: [{ id: "t1", name: "bash" }] },
      ];
      expect(findToolById(entries, "nope")).toBeUndefined();
    },
    "searches across multiple entries": () => {
      const entries: any[] = [
        { tools: [{ id: "a", name: "x" }] },
        { tools: [{ id: "b", name: "y", result: "found" }] },
      ];
      expect(findToolById(entries, "b")?.result).toBe("found");
    },
    "returns undefined for empty entries": () => {
      expect(findToolById([], "t1")).toBeUndefined();
    },
  }));

});

describe("hero propagation", () => {
  it("status-only read: the transcript's hero, then the session list's, then null", () => inTurn({
    "reads hero from transcript meta in the status-only path": async () => {
      listed = [{ name: "alpha", sessionId: "s1", cwd: "/work/alpha", online: true, status: "idle", updatedAt: 1 }];
      metaHero = "SARAH";
      const r = await fetchSessionData("alpha", { includeEntries: false });
      expect(r.success).toBe(true);
      expect(r.data?.hero).toBe("SARAH");
      expect(metaCalls).toEqual([{ cwd: "/work/alpha", sessionId: "s1" }]);
    },
    "prefers transcript meta over a session-list hero": async () => {
      listed = [{ name: "alpha", sessionId: "s1", cwd: "/work/alpha", online: true, status: "idle", hero: "OLD", updatedAt: 1 }];
      metaHero = "NEW";
      const r = await fetchSessionData("alpha", { includeEntries: false });
      expect(r.data?.hero).toBe("NEW");
    },
    "falls back to a session-list hero when transcript meta has none": async () => {
      listed = [{ name: "alpha", sessionId: "s1", cwd: "/work/alpha", online: true, status: "idle", hero: "OLD", updatedAt: 1 }];
      metaHero = undefined;
      const r = await fetchSessionData("alpha", { includeEntries: false });
      expect(r.data?.hero).toBe("OLD");
    },
    "falls back to null when neither source has a hero": async () => {
      listed = [{ name: "alpha", sessionId: "s1", cwd: "/work/alpha", online: true, status: "idle", updatedAt: 1 }];
      metaHero = undefined;
      const r = await fetchSessionData("alpha", { includeEntries: false });
      expect(r.data?.hero).toBeNull();
    },
    "falls back to null when the transcript meta read throws": async () => {
      listed = [{ name: "alpha", sessionId: "s1", cwd: "/work/alpha", online: true, status: "idle", updatedAt: 1 }];
      metaThrows = true;
      const r = await fetchSessionData("alpha", { includeEntries: false });
      expect(r.data?.hero).toBeNull();
    },
    "uses null for an offline transcript without a session file": async () => {
      listed = [];
      offlinePath = "/tmp/offline.jsonl";
      const r = await fetchSessionData("alpha", { includeEntries: false });
      expect(r.success).toBe(true);
      expect(r.data?.status).toBe("offline");
      expect(r.data?.hero).toBeNull();
      expect(metaCalls).toHaveLength(0);
      offlinePath = null;
    },
  }, fresh));

  it("status refresh: the same order, and no transcript read when the caller has the hero", () => inTurn({
    "reads hero from transcript meta in the status refresh": async () => {
      listed = [{ name: "alpha", sessionId: "s1", cwd: "/work/alpha", online: true, status: "busy", updatedAt: 1 }];
      metaHero = "JAMES";
      const r = await fetchSessionStatus("alpha");
      expect(r.success).toBe(true);
      expect(r.data?.hero).toBe("JAMES");
      expect(metaCalls).toEqual([{ cwd: "/work/alpha", sessionId: "s1" }]);
    },
    "skips the transcript meta read when the caller already has a fresh hero": async () => {
      listed = [{ name: "alpha", sessionId: "s1", cwd: "/work/alpha", online: true, status: "busy", updatedAt: 1 }];
      metaHero = "JAMES";
      const r = await fetchSessionStatus("alpha", { includeHero: false });
      expect(r.success).toBe(true);
      expect(r.data?.hero).toBeUndefined();
      expect(metaCalls).toHaveLength(0);
    },
    "defaults status refresh hero to null when transcript meta has none": async () => {
      listed = [{ name: "alpha", sessionId: "s1", cwd: "/work/alpha", online: true, status: "idle", updatedAt: 1 }];
      metaHero = undefined;
      const r = await fetchSessionStatus("alpha");
      expect(r.data?.hero).toBeNull();
    },
    "falls back to a session-list hero in the status refresh when meta throws": async () => {
      listed = [{ name: "alpha", sessionId: "s1", cwd: "/work/alpha", online: true, status: "idle", hero: "OLD", updatedAt: 1 }];
      metaThrows = true;
      const r = await fetchSessionStatus("alpha");
      expect(r.data?.hero).toBe("OLD");
    },
  }, fresh));

  it("entries read: the hero comes with the transcript, or null", () => inTurn({
    "keeps hero from the no-transcript path": async () => {
      listed = [{ name: "alpha", sessionId: "s1", online: true, status: "idle", updatedAt: 1 }];
      spyOn(scripts.aiTool, "execute").mockResolvedValue({
        success: true,
        data: { name: "alpha", transcriptPath: null, hero: "WANDA" },
      } as any);
      const r = await fetchSessionData("alpha");
      expect(r.success).toBe(true);
      expect(r.data?.entries).toEqual([]);
      expect(r.data?.hero).toBe("WANDA");
    },
    "keeps hero from the initial transcript path": async () => {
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
    },
    "defaults the transcript path hero to null when absent": async () => {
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
    },
  }, fresh));

});

describe("stale UUID fast-fail", () => {
  it("an id nobody knows is not found; one on disk is offline", () => inTurn({
    "returns not-found for an unknown UUID without the full offline scan": async () => {
      const { clearOfflineSessionsCache } = await import("../../../../../lib/sessions");
      clearOfflineSessionsCache();
      listed = []; // no live session matches
      offlinePath = null; // no transcript on disk for this id
      const r = await fetchSessionData("deadbeef-0000-0000-0000-000000000000", { includeEntries: false });
      expect(r.success).toBe(false);
      expect(r.error).toBe("session not found");
    },
    "still resolves a real offline session found on disk": async () => {
      listed = [];
      offlinePath = "/tmp/real-offline.jsonl";
      const r = await fetchSessionData("alpha", { includeEntries: false });
      expect(r.success).toBe(true);
      expect(r.data?.status).toBe("offline");
      offlinePath = null;
    },
  }, fresh));

});

describe("stripRedundantText", () => {
  it("drops text only where html carries the body, keeping it on user entries", () => {
    const entries: any[] = [
      { role: "assistant", text: "**a**", html: "<p><strong>a</strong></p>" },
      { role: "assistant", text: "plain only" },
      { role: "user", text: "hi", html: "<p>hi</p>" },
      { role: "system", text: "recap", html: "<p>recap</p>" },
      { role: "assistant", text: "empty html", html: "" },
    ];
    stripRedundantText(entries);
    expect(entries).toEqual([
      { role: "assistant", html: "<p><strong>a</strong></p>" },
      { role: "assistant", text: "plain only" },
      { role: "user", text: "hi", html: "<p>hi</p>" },
      { role: "system", html: "<p>recap</p>" },
      { role: "assistant", text: "empty html", html: "" },
    ]);
  });
});

describe("SSR transcript tail", () => {
  /** n user lines, then one assistant line with thinking + html-able text. */
  const writeTranscript = (file: string, n: number) => {
    const lines = Array.from({ length: n }, (_, i) =>
      JSON.stringify({ type: "user", message: { content: `msg-${i}` } }),
    );
    lines.push(
      JSON.stringify({
        type: "assistant",
        message: { content: [{ type: "thinking", thinking: "secret plan" }, { type: "text", text: "**done**" }] },
      }),
    );
    writeFileSync(join(tmpDir, file), lines.join("\n") + "\n");
    return join(tmpDir, file);
  };

  it("readBrowserEntries keeps the newest N, stripped like the API", () => {
    const path = writeTranscript("tail.jsonl", 80);
    const all = readBrowserEntries(path);
    const tail = readBrowserEntries(path, 50);
    expect(tail).toHaveLength(50);
    // Same entries (ids and content) as the last 50 of the full read.
    expect(tail.map((e: any) => e.id)).toEqual(all.slice(-50).map((e: any) => e.id));
    expect(tail.at(-2).text).toBe("msg-79");
    const last = tail.at(-1);
    expect(last.role).toBe("assistant");
    expect("thinking" in last).toBe(false);
    // stripThinking ran (it is what adds hasThinking), stripRedundantText dropped
    // the text the html already carries.
    expect("hasThinking" in last).toBe(true);
    expect(last.html).toContain("<strong>done</strong>");
    expect("text" in last).toBe(false);
    expect(readBrowserEntries(path, 0)).toEqual([]);
  });

  it("T1: readBrowserEntries keeps sendId on a noted peer entry", () => {
    const id = "330db70d-5bee-4446-932d-08ce5b6eb677";
    const path = join(tmpDir, "web-send.jsonl");
    writeFileSync(
      path,
      [
        JSON.stringify({ type: "user", promptHistoryOnly: true, webSendId: id, origin: { kind: "human" }, message: { content: "hi" } }),
        JSON.stringify({ type: "user", isMeta: true, origin: { kind: "peer", from: "unknown", msg_id: id }, message: { content: "Another Claude session sent a message:\nhi" } }),
      ].join("\n") + "\n",
    );
    for (const entries of [readBrowserEntries(path), readBrowserEntries(path, 50)]) {
      expect(entries.map((e: any) => [e.text, e.sender, e.sendId])).toEqual([["hi", { kind: "human" }, id]]);
    }
  });

  it("T7: Bash file changes: rows stay in every payload, diff bodies only with the tool result", () => {
    const path = join(tmpDir, "bash-diff.jsonl");
    const record = {
      files: [{ filePath: "/work/p/a.ts", hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["-a", "+b"] }] }],
      moreFiles: 0,
      changedFiles: ["/work/p/a.ts"],
    };
    const lines = [
      JSON.stringify({ type: "assistant", message: { id: "m1", content: [{ type: "tool_use", id: "tb", name: "Bash", input: { command: "sed", description: "d" } }] } }),
      JSON.stringify({ type: "user", cwd: "/work/p", message: { content: [{ type: "tool_result", tool_use_id: "tb", content: "ok" }] }, toolUseResult: { stdout: "ok", bashEditDiff: record } }),
    ];
    writeFileSync(path, lines.join("\n") + "\n");
    const tool = readBrowserEntries(path)[0].tools[0];
    expect(tool.fileChanges).toEqual({ rows: [{ kind: "updated", path: "a.ts", added: 1, removed: 1, diff: true }], notShown: 0 });
    expect("fileDiffs" in tool).toBe(false);
    expect("resultHtml" in tool).toBe(false);
    const full = findToolById(parseTranscriptForTest(lines), "tb")!;
    expect(full.fileDiffs).toHaveLength(1);
    expect(full.fileDiffs![0]).toContain('class="diff-add"');
  });

  it("status-only read ships a tail only when asked, and none from an unreadable transcript", () => inTurn({
    "status-only path returns the tail when tailEntries is set": async () => {
      listed = [{ name: "alpha", sessionId: "s1", cwd: "/work/alpha", online: true, status: "idle", updatedAt: 1 }];
      listedTranscript = writeTranscript("listed.jsonl", 70);
      const r = await fetchSessionData("alpha", { includeEntries: false, tailEntries: 50 });
      expect(r.success).toBe(true);
      expect(r.data?.entries).toHaveLength(50);
      expect(r.data?.entries?.at(-2).text).toBe("msg-69");
      expect(r.data?.hero).toBe("SARAH");
    },
    "status-only path without tailEntries still ships no entries": async () => {
      listed = [{ name: "alpha", sessionId: "s1", cwd: "/work/alpha", online: true, status: "idle", updatedAt: 1 }];
      listedTranscript = writeTranscript("listed2.jsonl", 70);
      const r = await fetchSessionData("alpha", { includeEntries: false });
      expect(r.data?.entries).toEqual([]);
    },
    "offline-by-id path returns the tail from the offline transcript": async () => {
      listed = [];
      offlinePath = writeTranscript("offline-tail.jsonl", 5);
      const r = await fetchSessionData("alpha", { includeEntries: false, tailEntries: 50 });
      expect(r.data?.status).toBe("offline");
      expect(r.data?.entries).toHaveLength(6);
    },
    "an unreadable transcript degrades to no entries, never a failed page": async () => {
      listed = [{ name: "alpha", sessionId: "s1", cwd: "/work/alpha", online: true, status: "idle", updatedAt: 1 }];
      listedTranscript = join(tmpDir, "missing.jsonl");
      const r = await fetchSessionData("alpha", { includeEntries: false, tailEntries: 50 });
      expect(r.success).toBe(true);
      expect(r.data?.entries).toEqual([]);
    },
  }, fresh));

});

describe("peers (switcher chips in the SSR markup)", () => {
  /** The listing projectPeers reads, isolated from the machine's sessions. */
  const withListing = async (rows: any[], run: () => Promise<void>) => {
    const { clearSessionsCache } = await import("../../../../../lib/live");
    const spy = spyOn(scripts.aiTool, "execute").mockResolvedValue({ success: true, data: rows } as any);
    clearSessionsCache();
    try {
      await run();
    } finally {
      spy.mockRestore();
      clearSessionsCache();
    }
  };

  it("ships the same-project chips, only when asked and when there are any", () => inTurn({
    "ships the same-project chips, only when asked": async () => {
      listed = [{ name: "alpha", sessionId: "s1", cwd: "/work/alpha", online: true, status: "idle", updatedAt: 1 }];
      await withListing(
        [
          { name: "alpha", sessionId: "s1", cwd: "/work/alpha", status: "idle", hero: "SARAH" },
          { name: "beta", sessionId: "s2", cwd: "/work/alpha", status: "busy", hero: "JAMES" },
          { name: "gamma", sessionId: "s3", cwd: "/work/other", status: "idle", hero: "PETER" },
        ],
        async () => {
          const r = await fetchSessionData("alpha", { includeEntries: false, peers: true });
          expect(r.data?.peers?.map((p) => p.name).sort()).toEqual(["alpha", "beta"]);
          const plain = await fetchSessionData("alpha", { includeEntries: false });
          expect(plain.data && "peers" in plain.data).toBe(false);
        },
      );
    },
    "omits the field when the listing comes back empty, so placeholders stand": async () => {
      listed = [{ name: "alpha", sessionId: "s1", cwd: "/work/alpha", online: true, status: "idle", updatedAt: 1 }];
      await withListing([], async () => {
        const r = await fetchSessionData("alpha", { includeEntries: false, peers: true });
        expect(r.data && "peers" in r.data).toBe(false);
      });
    },
  }, fresh));

  it("carries the pty job id for a pty session and null otherwise", async () => {
    listed = [{ name: "alpha", sessionId: "s1", cwd: "/work/alpha", online: true, status: "idle", updatedAt: 1 }];
    await withListing(
      [
        // `jobId` is the approve command's field: the summary never reads it.
        { name: "alpha", sessionId: "s1", cwd: "/work/alpha", status: "waiting", launchedBy: "pty", ptyJobId: "pty-1-111", jobId: "other" },
        { name: "beta", sessionId: "s2", cwd: "/work/alpha", status: "waiting", launchedBy: null, jobId: "other" },
      ],
      async () => {
        const r = await fetchSessionData("alpha", { includeEntries: false, peers: true });
        const byName = Object.fromEntries((r.data?.peers ?? []).map((p) => [p.name, p]));
        expect(byName.alpha!.ptyJobId).toBe("pty-1-111");
        expect(byName.beta!.ptyJobId).toBeNull();
        expect("jobId" in byName.alpha!).toBe(false);
      },
    );
  });

});

describe("projectSize (switcher strip reservation)", () => {
  it("counts the project's live sessions and itself, only when asked", () => inTurn({
    "counts live sessions sharing the cwd, only when asked": async () => {
      listed = [
        { name: "alpha", sessionId: "s1", cwd: "/work/alpha", online: true, status: "idle", updatedAt: 1 },
        { name: "beta", sessionId: "s2", cwd: "/work/alpha", online: true, status: "busy", updatedAt: 2 },
        { name: "gamma", sessionId: "s3", cwd: "/work/other", online: true, status: "idle", updatedAt: 3 },
      ];
      const r = await fetchSessionData("alpha", { includeEntries: false, projectSize: true });
      expect(r.data?.projectSize).toBe(2);
      const plain = await fetchSessionData("alpha", { includeEntries: false });
      expect(plain.data && "projectSize" in plain.data).toBe(false);
    },
    "a single-session project reports 1 (the page then reserves nothing)": async () => {
      listed = [{ name: "alpha", sessionId: "s1", cwd: "/work/alpha", online: true, status: "idle", updatedAt: 1 }];
      const r = await fetchSessionData("alpha", { includeEntries: false, projectSize: true });
      expect(r.data?.projectSize).toBe(1);
    },
    "an offline session counts itself beside its live peers": async () => {
      listed = [{ name: "beta", sessionId: "s2", cwd: "/work/alpha", online: true, status: "idle", updatedAt: 2 }];
      offlineListed = [{ name: "alpha", sessionId: "s1", cwd: "/work/alpha", online: false, status: "offline", updatedAt: 1 }];
      try {
        const r = await fetchSessionData("alpha", { includeEntries: false, projectSize: true });
        expect(r.data?.online).toBe(false);
        expect(r.data?.projectSize).toBe(2);
      } finally {
        offlineListed = [];
      }
    },
  }, fresh));

});

describe("projectPo (switcher marks exactly one)", () => {
  it("names the project's PO only when asked, and only with a cwd", () => inTurn({
    "reports the project's PO name, only when asked, without touching the default": async () => {
      listed = [{ name: "alpha", sessionId: "s1", cwd: "/work/golden-snake", online: true, status: "idle", updatedAt: 1 }];
      const r = await fetchSessionData("alpha", { includeEntries: false, projectPo: true });
      // No stored override: the default derives from the folder name.
      expect(r.data?.projectPo).toBe("po-golden-snake");
      const plain = await fetchSessionData("alpha", { includeEntries: false });
      expect(plain.data && "projectPo" in plain.data).toBe(false);
    },
    "is omitted when the session has no cwd to key the project by": async () => {
      listed = [];
      offlinePath = "/some/where/alpha.jsonl";
      const r = await fetchSessionData("alpha", { includeEntries: false, projectPo: true });
      expect(r.data && "projectPo" in r.data).toBe(false);
      offlinePath = null;
    },
  }, fresh));

});
