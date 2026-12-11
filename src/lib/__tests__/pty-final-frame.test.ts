import { afterAll, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FINAL_SCREEN_TTL_MS,
  finalScreenPath,
  readFinalScreenSidecar,
  removeFinalScreenSidecar,
  writeFinalScreenSidecar,
} from "../pty-final-frame";

const home = mkdtempSync(join(tmpdir(), "final-frame-"));
const logPath = join(home, "job.log");

afterAll(() => {
  rmSync(home, { recursive: true, force: true });
});

describe("final-frame sidecar", () => {
  it("round-trips a fresh frame", () => {
    writeFinalScreenSidecar(logPath, { screen: "hello\nworld", at: Date.now(), exitCode: 0 });
    const read = readFinalScreenSidecar(logPath);
    expect(read?.screen).toBe("hello\nworld");
    expect(read?.exitCode).toBe(0);
  });

  it("returns null and deletes an expired frame", () => {
    const expired = Date.now() - FINAL_SCREEN_TTL_MS - 1;
    writeFinalScreenSidecar(logPath, { screen: "stale", at: expired });
    expect(readFinalScreenSidecar(logPath)).toBeNull();
    expect(existsSync(finalScreenPath(logPath))).toBe(false);
  });

  it("returns null for a missing or malformed file", () => {
    expect(readFinalScreenSidecar(join(home, "nope.log"))).toBeNull();
    writeFileSync(finalScreenPath(logPath), "{not json");
    expect(readFinalScreenSidecar(logPath)).toBeNull();
  });

  it("removes a sidecar on cleanup", () => {
    writeFinalScreenSidecar(logPath, { screen: "bye", at: Date.now() });
    removeFinalScreenSidecar(logPath);
    expect(existsSync(finalScreenPath(logPath))).toBe(false);
  });
});
