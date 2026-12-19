import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findPtyLaunchForSession } from "../pty-session";
import type { SessionInfo } from "../sessions";

const PO = {
  name: "po-use-code-cli",
  sessionId: "7ccee908-e80a-4a33-81b6-89cefe3eba84",
  pid: 15920,
  cwd: "/w/use-code-cli",
  online: true,
} as SessionInfo;
const TWIN = { ...PO, sessionId: "11111111-2222-4333-8444-555555555555", pid: 15999 } as SessionInfo;
const OFFLINE = { name: "old-one", sessionId: "22222222-3333-4444-8555-666666666666", pid: 4242, cwd: "/w/old", online: false } as SessionInfo;

const JOB = { pid: 15736, jobId: "pty-1-15736" };

function deps(sessions: SessionInfo[], findPtyLaunch = async (pid: number | null | undefined) => (pid === PO.pid ? JOB : undefined)) {
  return {
    readSessions: async (all: boolean) => sessions.filter((s) => all || s.online),
    resolveOffline: async () => undefined,
    findPtyLaunch,
  };
}

describe("findPtyLaunchForSession", () => {
  let home: string;
  const savedHome = process.env.HOME;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "pty-session-"));
    process.env.HOME = home;
  });
  afterEach(() => {
    process.env.HOME = savedHome;
    rmSync(home, { recursive: true, force: true });
  });

  it("resolves a session name to its pty job", async () => {
    const result = await findPtyLaunchForSession("po-use-code-cli", deps([PO, OFFLINE]));
    expect(result).toEqual({ session: PO, pty: JOB });
  });

  it("resolves a sessionId", async () => {
    expect(await findPtyLaunchForSession(PO.sessionId, deps([PO, OFFLINE]))).toEqual({ session: PO, pty: JOB });
  });

  it("returns the standard ambiguity error for a shared name", async () => {
    const result = await findPtyLaunchForSession("po-use-code-cli", deps([PO, TWIN]));
    expect("error" in result && result.error).toContain('"po-use-code-cli" is ambiguous');
  });

  it("omits pty for an offline session without looking it up", async () => {
    let looked = false;
    const result = await findPtyLaunchForSession("old-one", deps([PO, OFFLINE], async () => {
      looked = true;
      return JOB;
    }));
    expect(result).toEqual({ session: OFFLINE });
    expect(looked).toBe(false);
  });

  it("still returns the session when the pty lookup throws", async () => {
    const result = await findPtyLaunchForSession("po-use-code-cli", deps([PO], async () => {
      throw new Error("pty state unreadable");
    }));
    expect(result).toEqual({ session: PO });
  });

  it("returns the standard no-match error for an unknown target", async () => {
    const result = await findPtyLaunchForSession("nope", deps([PO, OFFLINE]));
    expect(result).toEqual({ error: 'No session matches "nope". Try: use-code-cli sessions --all' });
  });
});
