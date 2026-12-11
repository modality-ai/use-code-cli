import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach } from "bun:test";
import { encodeProjectDir } from "../sessions";
import type { SessionInfo } from "../sessions";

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
 * returned getter reads the home of the running test.
 */
export function useTempHome(prefix: string): () => string {
  const original = process.env.HOME;
  let home = "";
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), prefix));
    process.env.HOME = home;
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
    if (original === undefined) delete process.env.HOME;
    else process.env.HOME = original;
  });
  return () => home;
}
