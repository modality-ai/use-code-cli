import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { readSessionsLive, sessionsDir } from "../sessions";
import { useTempHome } from "./session-fixture";

// procStart is the delivery marker's process-identity field, and the check
// that uses it fails open: if the read path stopped carrying the field, both
// sides would be undefined, compare equal, and a stale marker would suppress
// the interrupt that keeps a queued message from being dropped.
const home = useTempHome("sl-");

const originalConfigDir = process.env.CLAUDE_CONFIG_DIR;
beforeEach(() => {
  process.env.CLAUDE_CONFIG_DIR = join(home(), ".claude");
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
