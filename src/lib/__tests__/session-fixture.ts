import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach } from "bun:test";
import { encodeProjectDir } from "../sessions";
import type { SessionInfo } from "../sessions";
import { createEnv } from "../testing/scoped-env";


export const PROJECT_CWD = "/tmp/proj";
export const PROJECT_DIR = encodeProjectDir(PROJECT_CWD);

export function makeSession(overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    pid: 0,
    sessionId: "s1",
    cwd: PROJECT_CWD,
    startedAt: 1,
    updatedAt: 10,
    online: true,
    status: "idle",
    name: "demo",
    ...overrides,
  };
}

/**
 * Point $HOME at a fresh temp dir around every test in the calling file, so
 * state under $HOME/.use-code-cli (delivery markers, reply ledger) cannot leak
 * between tests or reach the real one. Call it once at file scope; the
 * returned getter reads the home of the running test; its fresh() swaps in a new
 * one, for a test that runs several cases.
 */
export function useTempHome(prefix: string): (() => string) & { fresh: () => void } {
  const testEnv = createEnv();
  let home = "";
  const enter = () => {
    home = mkdtempSync(join(tmpdir(), prefix));
    testEnv.set("HOME", home);
  };
  const leave = () => {
    rmSync(home, { recursive: true, force: true });
    testEnv.restore();
  };
  beforeEach(enter);
  afterEach(leave);
  return Object.assign(() => home, { fresh: () => { leave(); enter(); } });
}
