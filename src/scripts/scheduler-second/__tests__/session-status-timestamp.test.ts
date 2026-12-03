import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";

const originalHome = process.env.HOME;
const tmpHome = mkdtempSync(join(tmpdir(), "ss-ts-"));

import { resetSessionStatusState, run } from "../session-status";

let logged: string[] = [];
const originalLog = console.log;

beforeEach(() => {
  process.env.HOME = tmpHome;
  resetSessionStatusState();
  try { rmSync(join(tmpHome, ".use-code-cli", "last-statuses.json"), { force: true }); } catch {}
  logged = [];
  console.log = (...args: unknown[]) => { logged.push(args.join(" ")); };
});

afterEach(() => {
  console.log = originalLog;
});

afterAll(() => {
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  rmSync(tmpHome, { recursive: true, force: true });
});

describe("session-status tracked log", () => {
  it("prefixes tracked line with ISO-8601 timestamp", async () => {
    const aiTool = { execute: async () => ({ data: [{ sessionId: "s1", status: "idle", name: "agent", cwd: "/x/proj" }] }) };
    await run({
      aiTool,
      liveSessions: async () => [],
      deliver: async () => "ok",
      findRepliesForTarget: async () => [],
      removeReply: async () => 0,
    });

    const line = logged.find((l) => l.includes("session(s) tracked"));
    expect(line).toMatch(/^\[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\] \[session-status\] 1 session\(s\) tracked/);
  });
});
