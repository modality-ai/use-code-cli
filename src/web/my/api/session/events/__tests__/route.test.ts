import { afterAll, describe, expect, it } from "bun:test";
import { bunMockModule } from "modality-bun-kit";
import { discardPending, enqueueHold } from "../../../../../../lib/send-hold";
import { SESSION_EVENTS_POLL_INTERVAL_MS } from "../../../../../../config/constants";
import {
  appendFileSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

interface CapturedSseOptions {
  minIntervalMs?: number;
  debounceMs?: number;
  pollIntervalMs?: number;
  watchDirs?: string[];
  watchFilter?: (filename: string | null, dir: string) => boolean;
  unchanged?: (source?: string) => boolean;
  payload: () => Promise<unknown> | unknown;
  ended?: () => boolean;
}

const dir = mkdtempSync(join(tmpdir(), "session-events-route-"));
// The stream reads the hold queue: a temp home, never the real one.
const realHome = process.env.HOME;
process.env.HOME = dir;
const transcriptPath = join(dir, "transcript.jsonl");
const line = (text: string) =>
  JSON.stringify({ type: "user", message: { content: text } });
writeFileSync(
  transcriptPath,
  '{"type":"user","message":{"content":"hello"}}\n'
);

let captured: CapturedSseOptions | null = null;
let resolveTargetCalls = 0;
let aiToolCalls = 0;
/** What the `sessions --json` call answers: projectPeers projects from it. */
let sessionsListing: any[] = [];
let statusCalls = 0;
let statusStage = 1;
let throwStatus = false;
let liveStatusCalls = 0;
let liveStatusStage = 1;
let throwLiveStatus = false;
const statusOptions: any[] = [];
/** Session command answers: null = transcript-less session (fresh, empty). */
let sessionTranscript: string | null = transcriptPath;

const resetSse = await bunMockModule(
  new URL("../../../../../../lib/sse", import.meta.url).pathname,
  () => ({
    sseResponse: (_request: Request, options: CapturedSseOptions) => {
      captured = options;
      return new Response("data: {}\n\n", {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    },
  }),
);
const resetScripts = await bunMockModule(
  new URL("../../../../../../scripts/index", import.meta.url).pathname,
  () => ({
    aiTool: {
      execute: async (args: any) => {
        aiToolCalls++;
        if (args?.command === "sessions" && args?.json) {
          return { success: true, data: sessionsListing };
        }
        return {
          success: true,
          data: { transcriptPath: sessionTranscript, name: "demo", online: true, status: "idle" },
        };
      },
    },
  }),
);
const resetSessionData = await bunMockModule(
  new URL("../../../../session/[name]/session-data", import.meta.url).pathname,
  () => ({
    fetchSessionData: async () => {
      statusCalls++;
      if (throwStatus) throw new Error("status read failed");
      return {
        success: true,
        data: {
          name: `resolved-${statusStage}`,
          online: true,
          status: `status-${statusStage}`,
          waitingFor: null,
          hero: "BOOT-HERO",
        },
      };
    },
    fetchSessionStatus: async (_name: string, options?: any) => {
      liveStatusCalls++;
      statusOptions.push(options);
      if (throwLiveStatus) throw new Error("status refresh failed");
      return {
        success: true,
        data: {
          name: `live-${liveStatusStage}`,
          online: true,
          status: `live-status-${liveStatusStage}`,
          waitingFor: `wait-${liveStatusStage}`,
          stopped: liveStatusStage > 1,
          hero: options?.includeHero === false ? undefined : `hero-${liveStatusStage}`,
        },
      };
    },
    resolveSessionTarget: async (name: string) => {
      resolveTargetCalls++;
      return name;
    },
    stripToolResults: () => {},
    stripThinking: () => {},
  }),
);

const { GET, POST } = await import("../route");
await GET(new Request("http://localhost/api/session/events?name=demo"));

afterAll(() => {
  resetSessionData();
  resetScripts();
  resetSse();
  if (realHome === undefined) delete process.env.HOME;
  else process.env.HOME = realHome;
  rmSync(dir, { recursive: true, force: true });
});

describe("session events route SSE options", () => {
  it("uses the approved timing values and the configured poll interval", () => {
    expect(captured).not.toBeNull();
    expect(captured!.minIntervalMs).toBe(200);
    expect(captured!.debounceMs).toBe(80);
    expect(captured!.pollIntervalMs).toBe(SESSION_EVENTS_POLL_INTERVAL_MS);
  });

  it("skips identical events but rebuilds after a size or mtime change", async () => {
    const options = captured!;
    // Initial push must not be skipped: cache empty
    expect(options.unchanged!()).toBe(false);

    await options.payload();
    expect(options.unchanged!()).toBe(true);

    const future = new Date(Date.now() + 60_000);
    utimesSync(transcriptPath, future, future);
    expect(options.unchanged!()).toBe(false);

    await options.payload();
    expect(options.unchanged!()).toBe(true);

    appendFileSync(
      transcriptPath,
      '{"type":"assistant","message":{"content":"next"}}\n'
    );
    expect(options.unchanged!()).toBe(false);
  });

  it("resolves connect status once per connection and refreshes later pushes", async () => {
    const before = {
      target: resolveTargetCalls,
      tool: aiToolCalls,
      status: statusCalls,
    };
    const options = captured!;

    statusStage = 2; // status changed after the first stream connected
    liveStatusStage = 2;
    const snapshot = (await options.payload()) as any;
    await options.payload();

    expect(snapshot.data.name).toBe("resolved-1");
    expect(snapshot.data.status).toBe("live-status-2");
    expect(resolveTargetCalls).toBe(before.target);
    expect(aiToolCalls).toBe(before.tool);
    expect(statusCalls).toBe(before.status);

    await GET(new Request("http://localhost/api/session/events?name=demo"));
    expect(resolveTargetCalls).toBe(before.target + 1);
    expect(aiToolCalls).toBe(before.tool + 1);
    expect(statusCalls).toBe(before.status + 1);

    const reconnected = (await captured!.payload()) as any;
    expect(reconnected.data.name).toBe("resolved-2");
    expect(reconnected.data.status).toBe("status-2");
  });

  it("still opens an SSE stream when the connect-time status read throws", async () => {
    const before = statusCalls;
    throwStatus = true;
    try {
      const response = await GET(
        new Request("http://localhost/api/session/events?name=demo")
      );
      expect(response).toBeInstanceOf(Response);
      expect(response.status).toBe(200);
      expect(statusCalls).toBe(before + 1);

      const snapshot = (await captured!.payload()) as any;
      expect(snapshot.success).toBe(false);
      expect(snapshot.error).toBe("status read failed");
      expect(snapshot.data.name).toBe("demo");
      expect(snapshot.data.online).toBe(false);
      expect(snapshot.data.status).toBe(null);
      expect(snapshot.data.waitingFor).toBe(null);
      expect(statusCalls).toBe(before + 1);
    } finally {
      throwStatus = false;
    }
  });

  it("emits a full snapshot with append false on connect", async () => {
    writeFileSync(transcriptPath, `${line("alpha")}\n${line("beta")}\n`);
    await GET(new Request("http://localhost/api/session/events?name=demo"));
    const snapshot = (await captured!.payload()) as any;
    expect(snapshot.append).toBe(false);
    expect(snapshot.appended).toEqual([]);
    expect(snapshot.data.entries.map((e: any) => e.text)).toEqual([
      "alpha",
      "beta",
    ]);
  });

  it("emits appended-only entries without the full array on later pushes", async () => {
    writeFileSync(transcriptPath, `${line("alpha")}\n`);
    await GET(new Request("http://localhost/api/session/events?name=demo"));
    const options = captured!;
    expect(((await options.payload()) as any).append).toBe(false);

    appendFileSync(transcriptPath, `${line("beta")}\n`);
    const second = (await options.payload()) as any;
    expect(second.append).toBe(true);
    expect(second.appended.map((e: any) => e.text)).toEqual(["beta"]);
    expect("entries" in second.data).toBe(false);
  });

  it("appended entries carry file-wide transcript ids that continue the snapshot ids", async () => {
    writeFileSync(transcriptPath, `${line("alpha")}\n${line("beta")}\n`);
    await GET(new Request("http://localhost/api/session/events?name=demo"));
    const options = captured!;
    const snapshot = (await options.payload()) as any;
    expect(snapshot.data.entries.map((e: any) => e.id)).toEqual([0, 1]);
    appendFileSync(transcriptPath, `${line("gamma")}\n${line("delta")}\n`);
    const second = (await options.payload()) as any;
    expect(second.append).toBe(true);
    expect(second.appended.map((e: any) => [e.id, e.text])).toEqual([[2, "gamma"], [3, "delta"]]);
    appendFileSync(transcriptPath, `${line("epsilon")}\n`);
    const third = (await options.payload()) as any;
    expect(third.appended.map((e: any) => e.id)).toEqual([4]);
  });

  it("forces a full resync when appended raw text contains tool markers", async () => {
    writeFileSync(transcriptPath, `${line("alpha")}\n`);
    await GET(new Request("http://localhost/api/session/events?name=demo"));
    const options = captured!;
    expect(((await options.payload()) as any).append).toBe(false);

    const toolLine = JSON.stringify({
      type: "assistant",
      message: {
        content: [{ type: "tool_use", id: "t1", name: "Read", input: {} }],
      },
    });
    appendFileSync(transcriptPath, `${toolLine}\n`);
    const second = (await options.payload()) as any;
    expect(second.append).toBe(false);
    expect(second.appended).toEqual([]);
    expect(second.data.entries).toHaveLength(2);
    expect(second.data.entries[1].tools[0].name).toBe("Read");
  });

  it("T7: a Bash tool's file changes ride the snapshot and the tool-marker resync, and a reload shows the same", async () => {
    const record = { files: [{ filePath: "/w/a.ts", hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["-a", "+b"] }] }], moreFiles: 0, changedFiles: ["/w/a.ts"] };
    const use = JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "tb", name: "Bash", input: { command: "sed" } }] } });
    const res = JSON.stringify({ type: "user", cwd: "/w", message: { content: [{ type: "tool_result", tool_use_id: "tb", content: "ok" }] }, toolUseResult: { bashEditDiff: record } });
    writeFileSync(transcriptPath, `${line("alpha")}\n`);
    await GET(new Request("http://localhost/api/session/events?name=demo"));
    const options = captured!;
    await options.payload();
    appendFileSync(transcriptPath, `${use}\n${res}\n`);
    const live = (await options.payload()) as any;
    expect(live.append).toBe(false);
    const liveTool = live.data.entries[1].tools[0];
    expect(liveTool.fileChanges.rows).toEqual([{ kind: "updated", path: "a.ts", added: 1, removed: 1, diff: true }]);
    // A fresh connect (a reload) shows the same.
    await GET(new Request("http://localhost/api/session/events?name=demo"));
    const reload = (await captured!.payload()) as any;
    expect(reload.data.entries[1].tools[0].fileChanges).toEqual(liveTool.fileChanges);
  });

  describe("T1: web send ids reach the payloads", () => {
    const ID = "330db70d-5bee-4446-932d-08ce5b6eb677";
    const note = JSON.stringify({ type: "user", promptHistoryOnly: true, webSendId: ID, origin: { kind: "human" }, message: { content: "hi" } });
    const peer = JSON.stringify({
      type: "user",
      isMeta: true,
      origin: { kind: "peer", from: "unknown", msg_id: ID },
      message: { content: "Another Claude session sent a message:\nhi\n\nThis came from another Claude session — not typed by your user." },
    });

    it("the connect snapshot carries sendId on the noted peer entry", async () => {
      writeFileSync(transcriptPath, `${note}\n${peer}\n`);
      await GET(new Request("http://localhost/api/session/events?name=demo"));
      const snapshot = (await captured!.payload()) as any;
      expect(snapshot.data.entries.map((e: any) => [e.text, e.sender, e.sendId])).toEqual([["hi", { kind: "human" }, ID]]);
    });

    it("an append carries sendId when the note came in an earlier push", async () => {
      writeFileSync(transcriptPath, `${line("alpha")}\n${note}\n`);
      await GET(new Request("http://localhost/api/session/events?name=demo"));
      const options = captured!;
      expect(((await options.payload()) as any).data.entries.map((e: any) => e.text)).toEqual(["alpha"]);
      appendFileSync(transcriptPath, `${peer}\n`);
      const second = (await options.payload()) as any;
      expect(second.append).toBe(true);
      expect(second.appended.map((e: any) => [e.text, e.sender, e.sendId])).toEqual([["hi", { kind: "human" }, ID]]);
      // A replay in a later push is a duplicate: not shown, never as the user's.
      appendFileSync(transcriptPath, `${peer}\n`);
      const third = (await options.payload()) as any;
      expect(third.appended).toEqual([]);
    });
  });

  it("an image note that lands after its message gives that message its picture", async () => {
    const uploads = mkdtempSync(join(tmpdir(), "route-uploads-"));
    const saved = process.env.USE_CODE_CLI_UPLOADS_DIR;
    process.env.USE_CODE_CLI_UPLOADS_DIR = uploads;
    try {
      writeFileSync(join(uploads, "shot.png"), "x");
      writeFileSync(transcriptPath, `${line("alpha")}\n`);
      await GET(new Request("http://localhost/api/session/events?name=demo"));
      await captured!.payload();
      appendFileSync(transcriptPath, JSON.stringify({ type: "user", origin: { kind: "human" }, message: { content: "[Image #1]look" } }) + "\n");
      expect(((await captured!.payload()) as any).appended.map((e: any) => e.text)).toEqual(["[Image #1]look"]);
      appendFileSync(transcriptPath, JSON.stringify({ type: "user", isMeta: true, message: { content: `[Image: source: ${join(uploads, "shot.png")}]` } }) + "\n");
      const third = (await captured!.payload()) as any;
      expect(third.data.entries.at(-1)).toMatchObject({ id: 1, text: "look", image: "shot.png" });
    } finally {
      if (saved === undefined) delete process.env.USE_CODE_CLI_UPLOADS_DIR;
      else process.env.USE_CODE_CLI_UPLOADS_DIR = saved;
    }
  });

  it("forces a full resync when appended raw text closes a think block", async () => {
    writeFileSync(transcriptPath, `${line("alpha")}\n`);
    await GET(new Request("http://localhost/api/session/events?name=demo"));
    const options = captured!;
    expect(((await options.payload()) as any).append).toBe(false);

    const thinkLine = (text: string) =>
      JSON.stringify({
        type: "assistant",
        message: { id: "m1", content: [{ type: "text", text }] },
      });

    appendFileSync(transcriptPath, `${thinkLine("before<think>first half")}\n`);
    const partial = (await options.payload()) as any;
    expect(partial.append).toBe(true);
    // html carries the body; the duplicate text is stripped from the payload.
    expect(partial.appended[0].html).toContain("before");
    expect("text" in partial.appended[0]).toBe(false);
    expect(partial.appended[0].thinking).toBeUndefined();

    appendFileSync(transcriptPath, `${thinkLine("second half</think>after")}\n`);
    const full = (await options.payload()) as any;
    expect(full.append).toBe(false);
    expect(full.appended).toEqual([]);
    expect(full.data.entries).toHaveLength(2);
    expect(full.data.entries[1].html).toContain("beforeafter");
    expect("text" in full.data.entries[1]).toBe(false);
    expect(full.data.entries[1].thinking).toBe("first half\nsecond half");
  });

  it("uses the connect status on the first push and live status on later pushes", async () => {
    await GET(new Request("http://localhost/api/session/events?name=demo"));
    const options = captured!;
    const before = liveStatusCalls;

    const first = (await options.payload()) as any;
    expect(first.data.status).toBe(`status-${statusStage}`);
    expect(liveStatusCalls).toBe(before);

    liveStatusStage = 5;
    const second = (await options.payload()) as any;
    expect(second.data.status).toBe("live-status-5");
    expect(second.data.waitingFor).toBe("wait-5");
    expect(second.data.name).toBe(`resolved-${statusStage}`);
    expect(liveStatusCalls).toBe(before + 1);
  });

  it("keeps last known status when a live refresh throws", async () => {
    await GET(new Request("http://localhost/api/session/events?name=demo"));
    const options = captured!;
    const first = (await options.payload()) as any;
    const before = liveStatusCalls;

    throwLiveStatus = true;
    try {
      liveStatusStage = 9;
      const second = (await options.payload()) as any;
      expect(second.data.status).toBe(first.data.status);
      expect(second.data.online).toBe(first.data.online);
      expect(liveStatusCalls).toBe(before + 1);
    } finally {
      throwLiveStatus = false;
    }
  });

  it("lets a poll through for a status-only change and omits the full entries array", async () => {
    await GET(new Request("http://localhost/api/session/events?name=demo"));
    const options = captured!;
    const first = (await options.payload()) as any;
    expect(first.append).toBe(false);
    expect(Array.isArray(first.data.entries)).toBe(true);

    // No transcript write: watch would suppress, poll must not.
    expect(options.unchanged!("watch")).toBe(true);
    expect(options.unchanged!("poll")).toBe(false);

    liveStatusStage = 7;
    const second = (await options.payload()) as any;
    expect(second.append).toBe(true);
    expect(second.appended).toEqual([]);
    expect(second.data.status).toBe("live-status-7");
    expect("entries" in second.data).toBe(false);
  });

  it("skips hero metadata scan on status-only polls and refreshes it after a transcript write", async () => {
    writeFileSync(transcriptPath, `${line("alpha")}\n`);
    await GET(new Request("http://localhost/api/session/events?name=demo"));
    const options = captured!;
    const boot = (await options.payload()) as any;
    expect(boot.data.hero).toBe("BOOT-HERO");

    const before = statusOptions.length;
    liveStatusStage = 10;
    const poll = (await options.payload()) as any;
    expect(statusOptions[before]).toEqual({ includeHero: false });
    expect(poll.data.hero).toBe("BOOT-HERO");

    appendFileSync(transcriptPath, `${line("beta")}\n`);
    const changed = (await options.payload()) as any;
    expect(statusOptions[before + 1]).toEqual({ includeHero: true });
    expect(changed.data.hero).toBe("hero-10");
  });

  it("aliases POST to GET with the same SSE response and payload shape", async () => {
    writeFileSync(transcriptPath, `${line("post-alpha")}\n`);
    const response = await POST(
      new Request("http://localhost/api/session/events?name=demo", { method: "POST" })
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("text/event-stream");
    const snapshot = (await captured!.payload()) as any;
    expect(snapshot.append).toBe(false);
    expect(snapshot.data.entries.map((e: any) => e.text)).toEqual(["post-alpha"]);
  });

});

describe("connect resolution is shared", () => {
  it("resolves the target once and reuses it for the status snapshot", async () => {
    const beforeTarget = resolveTargetCalls;
    const beforeTool = aiToolCalls;
    await GET(new Request("http://localhost/api/session/events?name=demo"));
    expect(resolveTargetCalls).toBe(beforeTarget + 1);
    expect(aiToolCalls).toBe(beforeTool + 1);
  });
});

describe("projectPeers", () => {
  it("filters by exact cwd and sends summaries only", async () => {
    const { projectPeers } = await import("../../../../session/[name]/project-peers");
    const peers = await projectPeers("/repo/a");
    expect(Array.isArray(peers)).toBe(true);
    for (const p of peers) {
      expect(p.cwd).toBe("/repo/a");
      expect(Object.keys(p).sort()).toEqual(
        ["branch", "cwd", "hero", "lastPrompt", "launchedBy", "name", "sessionId", "status", "updatedAt", "waitingFor"],
      );
      expect("entries" in p).toBe(false);
      expect("transcriptPath" in p).toBe(false);
    }
  });

  it("carries launchedBy through for every peer, not only the current session", async () => {
    const { projectPeers } = await import("../../../../session/[name]/project-peers");
    const { clearSessionsCache } = await import("../../../../../../lib/live");
    sessionsListing = [
      { sessionId: "id-a", name: "alpha", cwd: "/repo/a", status: "busy", hero: "JAMES", launchedBy: "pty" },
      { sessionId: "id-b", name: "beta", cwd: "/repo/a", status: "idle", hero: "PETER", launchedBy: "pty" },
      { sessionId: "id-c", name: "gamma", cwd: "/repo/a", status: "idle", hero: "SARAH" },
      { sessionId: "id-d", name: "other", cwd: "/repo/b", status: "idle", hero: "VIPER", launchedBy: "pty" },
    ];
    clearSessionsCache();
    const peers = await projectPeers("/repo/a");
    expect(peers.map((p) => p.name).sort()).toEqual(["alpha", "beta", "gamma"]);
    // Every same-project peer carries the field, not only the current session.
    expect(peers.map((p) => [p.name, p.launchedBy])).toEqual(
      expect.arrayContaining([["alpha", "pty"], ["beta", "pty"], ["gamma", undefined]]),
    );
    sessionsListing = [];
    clearSessionsCache();
  });

  it("returns nothing without a cwd", async () => {
    const { projectPeers } = await import("../../../../session/[name]/project-peers");
    expect(await projectPeers(null)).toEqual([]);
    expect(await projectPeers(undefined)).toEqual([]);
  });
});

describe("peers opt-in", () => {
  const payloadFor = async (query: string) => {
    captured = null;
    await GET(new Request(`http://localhost/api/session/events?${query}`));
    return (await captured!.payload()) as any;
  };

  it("omits peers unless ?peers=1", async () => {
    const without = await payloadFor("name=demo");
    expect("peers" in (without?.data ?? {})).toBe(false);
  });

  it("includes a peers array when ?peers=1", async () => {
    const withPeers = await payloadFor("peers=1&name=demo");
    expect(Array.isArray(withPeers?.data?.peers)).toBe(true);
  });

  it("never suppresses pushes when peers are requested", async () => {
    captured = null;
    await GET(new Request("http://localhost/api/session/events?peers=1&name=demo"));
    expect(captured!.unchanged?.("watch")).toBe(false);
  });
});

describe("peers throttling", () => {
  it("reuses peers across 1.5s polls and refreshes after the TTL", async () => {
    const { SESSION_PEERS_TTL_MS } = await import("../../../../../../config/constants");
    const { spyOn } = await import("bun:test");
    let now = 1_000_000;
    const spy = spyOn(Date, "now").mockImplementation(() => now);
    try {
      captured = null;
      const req = new Request("http://localhost/api/session/events?peers=1&name=demo");
      await GET(req);
      const payload = captured!.payload as () => Promise<any>;

      const first = await payload();
      expect(Array.isArray(first.data.peers)).toBe(true);

      // Two polls inside the TTL: peers ride along, same list, no rescan.
      now += 1500;
      const second = await payload();
      expect(second.data.peers).toBe(first.data.peers);

      // A poll past the TTL recomputes (a new array is produced).
      now += SESSION_PEERS_TTL_MS;
      const third = await payload();
      expect(Array.isArray(third.data.peers)).toBe(true);
      expect(third.data.peers).not.toBe(first.data.peers);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("peers watch", () => {
  const connect = async (query: string) => {
    captured = null;
    await GET(new Request(`http://localhost/api/session/events?${query}`));
    return captured!;
  };

  it("watches the session files only when peers are requested", async () => {
    const { sessionsDir } = await import("../../../../../../lib/sessions");
    const withPeers = await connect("peers=1&name=demo");
    expect(withPeers.watchDirs).toContain(sessionsDir());
    const without = await connect("name=demo");
    expect(without.watchDirs).not.toContain(sessionsDir());
  });

  it("still filters transcript events down to this session's file", async () => {
    const opts = await connect("peers=1&name=demo");
    expect(opts.watchFilter?.("transcript.jsonl", dir)).toBe(true);
    expect(opts.watchFilter?.("another.jsonl", dir)).toBe(false);
    // Unreported filenames (platform-dependent) must still push.
    expect(opts.watchFilter?.(null, dir)).toBe(true);
  });

  it("re-reads peers on a session file change, without waiting for the TTL", async () => {
    const { sessionsDir } = await import("../../../../../../lib/sessions");
    const { spyOn } = await import("bun:test");
    let now = 2_000_000;
    const spy = spyOn(Date, "now").mockImplementation(() => now);
    try {
      const opts = await connect("peers=1&name=demo");
      const payload = opts.payload as () => Promise<any>;
      const first = await payload();

      // Inside the TTL and with no session file touched: nothing to push.
      now += 100;
      expect(opts.unchanged?.("watch")).toBe(true);

      // A session file changed: push now, with a freshly read list.
      expect(opts.watchFilter?.("4242.json", sessionsDir())).toBe(true);
      expect(opts.unchanged?.("watch")).toBe(false);
      const second = await payload();
      expect(second.data.peers).not.toBe(first.data.peers);

      // The flag clears with the read: the next event decides on its own.
      expect(opts.unchanged?.("watch")).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("transcript-less session", () => {
  const connect = async (query: string) => {
    captured = null;
    return GET(new Request(`http://localhost/api/session/events?${query}`));
  };

  it("still answers 204 without ?peers=1 (nothing to stream)", async () => {
    sessionTranscript = null;
    try {
      const res = await connect("name=demo");
      expect(res.status).toBe(204);
      expect(captured).toBeNull();
    } finally {
      sessionTranscript = transcriptPath;
    }
  });

  it("with ?peers=1 streams an empty snapshot carrying status and peers", async () => {
    sessionTranscript = null;
    try {
      const res = await connect("peers=1&name=demo");
      expect(res.status).toBe(200);
      expect(captured!.pollIntervalMs).toBe(SESSION_EVENTS_POLL_INTERVAL_MS);
      const p = (await captured!.payload()) as any;
      expect(p.success).toBe(true);
      expect(p.append).toBe(false);
      expect(p.data.entries).toEqual([]);
      expect(p.data.transcriptPath).toBeNull();
      expect(p.data.status).toBe("idle");
      expect(Array.isArray(p.data.peers)).toBe(true);
      expect(captured!.ended?.()).toBe(false);
    } finally {
      sessionTranscript = transcriptPath;
    }
  });

  it("every push says what the queue holds, with and without a transcript", async () => {
    const { id } = await enqueueHold({ targetPid: process.pid, body: "held" });
    await connect("peers=1&name=demo");
    const stream = captured!;
    expect(((await stream.payload()) as any).data.sends).toEqual({ [id]: "queued" });
    // Discarded elsewhere: the next poll knows.
    await discardPending(process.pid);
    expect(((await stream.payload()) as any).data.sends).toEqual({ [id]: "discarded" });
    sessionTranscript = null;
    try {
      await connect("peers=1&name=demo");
      expect(((await captured!.payload()) as any).data.sends).toEqual({ [id]: "discarded" });
    } finally {
      sessionTranscript = transcriptPath;
    }
  });

  it("ends the stream once the transcript exists, so the client reconnects to the full stream", async () => {
    sessionTranscript = null;
    try {
      await connect("peers=1&name=demo");
      await captured!.payload();
      expect(captured!.ended?.()).toBe(false);
      sessionTranscript = transcriptPath;
      await captured!.payload();
      expect(captured!.ended?.()).toBe(true);
    } finally {
      sessionTranscript = transcriptPath;
    }
  });
});
