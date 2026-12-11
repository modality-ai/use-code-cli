import { describe, expect, it } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ownIntent, readTunnelIntent, tunnelIntentFile, writeTunnelIntent } from "../tunnel-intent";

const dir = () => mkdtempSync(join(tmpdir(), "tunnel-intent-"));
const writeRaw = (stateDir: string, raw: string) => {
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(tunnelIntentFile(stateDir), raw);
};

describe("durable tunnel intent (OQ-22)", () => {
  it("round-trips this process's record and trusts it only when pid matches", () => {
    const stateDir = dir();
    writeTunnelIntent(stateDir, { pid: process.pid, supervisor: "sup", connectorPid: 42, stopped: true });
    expect(readTunnelIntent(stateDir)).toEqual({ pid: process.pid, supervisor: "sup", connectorPid: 42, stopped: true });
    expect(ownIntent(stateDir)?.supervisor).toBe("sup");
    // A restarted server (different pid) keeps today's semantics: the record is not ours.
    writeTunnelIntent(stateDir, { pid: process.pid + 1, supervisor: "old", connectorPid: null, stopped: false });
    expect(readTunnelIntent(stateDir)?.supervisor).toBe("old");
    expect(ownIntent(stateDir)).toBeNull();
  });

  it("rejects a malformed record and coerces missing optional fields", () => {
    const stateDir = dir();
    writeRaw(stateDir, "{not json");
    expect(readTunnelIntent(stateDir)).toBeNull();
    writeRaw(stateDir, JSON.stringify({ pid: process.pid }));
    expect(readTunnelIntent(stateDir)).toBeNull();
    writeRaw(stateDir, JSON.stringify({ pid: process.pid, supervisor: "s", connectorPid: "9", stopped: "yes" }));
    expect(readTunnelIntent(stateDir)).toEqual({ pid: process.pid, supervisor: "s", connectorPid: null, stopped: false });
  });
});
