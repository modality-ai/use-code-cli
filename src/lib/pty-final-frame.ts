import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";

// The retained final frame lives in the owning process's memory (finalScreens
// in pty.ts). A detached pty-host exits right after the job finishes, so its
// frame would die with it; it writes this sidecar next to the job log instead
// and the web screen route falls back to it. This module is dependency-free so
// both sides (and tests) can share the exact format and TTL.

/** Same retention as the in-process final frame. */
export const FINAL_SCREEN_TTL_MS = 30_000;

export interface FinalScreenSidecar {
  screen: string;
  at: number;
  exitCode?: number | null;
}

/** `<logPath>.final-screen.json`, beside a job log. */
export function finalScreenPath(logPath: string): string {
  return `${logPath}.final-screen.json`;
}

export function writeFinalScreenSidecar(
  logPath: string,
  entry: FinalScreenSidecar
): void {
  try {
    writeFileSync(finalScreenPath(logPath), JSON.stringify(entry));
  } catch {
    // Retention is best-effort; a missing sidecar only costs a 404.
  }
}

/** The frame if it exists and is still inside the TTL, else null (cleaning up an expired file). */
export function readFinalScreenSidecar(
  logPath: string,
  now = Date.now()
): FinalScreenSidecar | null {
  const path = finalScreenPath(logPath);
  try {
    if (!existsSync(path)) return null;
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<FinalScreenSidecar>;
    if (typeof parsed?.screen !== "string" || typeof parsed?.at !== "number") return null;
    if (now - parsed.at > FINAL_SCREEN_TTL_MS) {
      try {
        unlinkSync(path);
      } catch {}
      return null;
    }
    return {
      screen: parsed.screen,
      at: parsed.at,
      exitCode: parsed.exitCode ?? null,
    };
  } catch {
    return null;
  }
}

/** Remove an expired sidecar when its log is cleaned up. */
export function removeFinalScreenSidecar(logPath: string): void {
  try {
    unlinkSync(finalScreenPath(logPath));
  } catch {}
}
