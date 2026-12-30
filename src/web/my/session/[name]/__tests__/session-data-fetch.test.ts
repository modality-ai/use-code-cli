import { afterAll, afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { bunMockModule } from "modality-bun-kit";
import { writeFileSync, unlinkSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { inTurn } from "../../../../../lib/__tests__/named-cases";

const actual = await import("../../../../../lib/sessions");

const mockedSessions = [
  { name: "alpha", sessionId: "sid-1", cwd: "/work/alpha", online: true, status: "waiting", waitingFor: "permission prompt", stopped: true, updatedAt: 1 },
];

const resetSessions = await bunMockModule("../../../../../lib/sessions", () => ({
  ...actual,
  readSessions: async () => mockedSessions,
  findSessionsFuzzy: () => mockedSessions,
}), import.meta.dir);

afterAll(() => resetSessions());

const { fetchSessionData, fetchThinking, fetchToolResult } = await import("../session-data");
// After the lib/sessions mock, like session-data itself: a static import can be a
// stale copy of scripts/index (see session-data.test.ts), out of reach of the spies.
const scripts = await import("../../../../../scripts/index");

// Every spy here is on aiTool.execute; never let a stub outlive its test.
const tearDown = () => {
  (scripts.aiTool.execute as { mockRestore?: () => void }).mockRestore?.();
};
afterEach(tearDown);

describe("fetchSessionData", () => {
  it("status-only read passes on what the session waits for and its identity", () => inTurn({
    "passes waitingFor through the status-only path": async () => {
      const res = await fetchSessionData("alpha", { includeEntries: false });
      expect(res.success).toBe(true);
      expect(res.data?.status).toBe("waiting");
      expect(res.data?.waitingFor).toBe("permission prompt");
      expect(res.data?.stopped).toBe(true);
    },
    "passes session identity through for reopen recovery": async () => {
      const res = await fetchSessionData("alpha", { includeEntries: false });
      expect({ sessionId: res.data?.sessionId, cwd: res.data?.cwd }).toEqual({ sessionId: "sid-1", cwd: "/work/alpha" });
    },
  }));

});

describe("fetchThinking", () => {
  let tmpFile: string;
  let tmpDir: string;

  const setUpFile = () => {
    tmpDir = mkdtempSync(join(tmpdir(), "ft-"));
    tmpFile = join(tmpDir, "t.jsonl");
  };
  beforeEach(setUpFile);

  const dropFile = () => {
    try { unlinkSync(tmpFile); } catch {}
  };
  afterEach(dropFile);

  it("a valid entry's thinking, or the reason there is none", () => inTurn({
    "returns no transcript when session has none": async () => {
      spyOn(scripts.aiTool, "execute").mockResolvedValue({ success: true, data: { transcriptPath: null } } as any);
      const r = await fetchThinking("alpha", 0);
      expect(r.success).toBe(false);
      expect(r.error).toBe("no transcript");
    },
    "returns session not found when aiTool fails": async () => {
      spyOn(scripts.aiTool, "execute").mockResolvedValue({ success: false, message: "boom" } as any);
      const r = await fetchThinking("alpha", 0);
      expect(r.success).toBe(false);
      expect(r.error).toBe("boom");
    },
    "returns entry not found for out-of-range index": async () => {
      const line = JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "hi" }] } });
      writeFileSync(tmpFile, line + "\n");
      spyOn(scripts.aiTool, "execute").mockResolvedValue({ success: true, data: { transcriptPath: tmpFile } } as any);
      const r = await fetchThinking("alpha", 5);
      expect(r.success).toBe(false);
      expect(r.error).toBe("entry not found");
    },
    "returns thinking for a valid entry": async () => {
      const line = JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "<think>deep thought" + "</think>answer" }] } });
      writeFileSync(tmpFile, line + "\n");
      spyOn(scripts.aiTool, "execute").mockResolvedValue({ success: true, data: { transcriptPath: tmpFile } } as any);
      const r = await fetchThinking("alpha", 0);
      expect(r.success).toBe(true);
      expect(r.thinking).toBe("deep thought");
    },
    "returns cannot read transcript on read failure": async () => {
      spyOn(scripts.aiTool, "execute").mockResolvedValue({ success: true, data: { transcriptPath: "/no/such/file.jsonl" } } as any);
      const r = await fetchThinking("alpha", 0);
      expect(r.success).toBe(false);
      expect(r.error).toBe("cannot read transcript");
    },
  }, () => { dropFile(); tearDown(); setUpFile(); }));

});

describe("fetchToolResult", () => {
  let tmpFile: string;
  let tmpDir: string;

  const setUpFile = () => {
    tmpDir = mkdtempSync(join(tmpdir(), "ft-"));
    tmpFile = join(tmpDir, "t.jsonl");
  };
  beforeEach(setUpFile);

  const dropFile = () => {
    try { unlinkSync(tmpFile); } catch {}
  };
  afterEach(dropFile);

  it("a known tool's data, or the reason there is none", () => inTurn({
    "returns missing name or toolId when name is empty": async () => {
      const r = await fetchToolResult("", "t1");
      expect(r.success).toBe(false);
      expect(r.error).toBe("missing name or toolId");
    },
    "returns tool data for a matching tool id": async () => {
      const line = JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "bash", input: { cmd: "ls" } }] } });
      writeFileSync(tmpFile, line + "\n");
      spyOn(scripts.aiTool, "execute").mockResolvedValue({ success: true, data: { transcriptPath: tmpFile } } as any);
      const r = await fetchToolResult("alpha", "t1");
      expect(r.success).toBe(true);
      expect(r.input).toEqual({ cmd: "ls" });
    },
    "returns tool not found for unknown id": async () => {
      const line = JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "bash", input: {} }] } });
      writeFileSync(tmpFile, line + "\n");
      spyOn(scripts.aiTool, "execute").mockResolvedValue({ success: true, data: { transcriptPath: tmpFile } } as any);
      const r = await fetchToolResult("alpha", "nope");
      expect(r.success).toBe(false);
      expect(r.error).toBe("tool not found");
    },
    "returns cannot read transcript on read failure": async () => {
      spyOn(scripts.aiTool, "execute").mockResolvedValue({ success: true, data: { transcriptPath: "/no/such/file.jsonl" } } as any);
      const r = await fetchToolResult("alpha", "t1");
      expect(r.success).toBe(false);
      expect(r.error).toBe("cannot read transcript");
    },
  }, () => { dropFile(); tearDown(); setUpFile(); }));

});
