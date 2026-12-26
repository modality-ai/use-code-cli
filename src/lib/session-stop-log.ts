import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { useCodeCliDir } from "./state-paths";

/**
 * S4: one line per POST /my/api/session/stop, so a stopped session can be
 * traced to its request. Sessions were being stopped by synthetic clicks
 * landing on the Stop button, and nothing recorded that a stop request had
 * come in. Kept as a file in the state dir (~/.use-code-cli/session-stop.log,
 * JSON lines), not only on stdout: the dev server's stdout is a terminal
 * nobody keeps. Also echoed to the console like the interrupt route.
 */
const STOP_ROUTE = "POST /my/api/session/stop";

interface StopLogEntry {
  /** The name or sessionId the request asked for. */
  asked: string;
  /** The session it resolved to, when it did. */
  session?: string;
  pid?: number;
  /** "stopping" before the signal; "not-found" / "offline" / "failed: …" / "threw: …" otherwise. */
  outcome: string;
  /** The client says the user confirmed it in the Stop dialog (S5); false for any other caller (curl, a script, an old page). */
  confirmed: boolean;
}

export function stopLogPath(): string {
  return join(useCodeCliDir(), "session-stop.log");
}

/** Who sent it: the tunnel's client IP header when present, the page it came from, the browser. */
function caller(request: Request) {
  const h = request.headers;
  return {
    ip: h.get("cf-connecting-ip") ?? h.get("x-forwarded-for") ?? null,
    referer: h.get("referer"),
    ua: h.get("user-agent"),
  };
}

/** Never throws: logging must not change whether a stop happens. */
export function logSessionStop(request: Request, entry: StopLogEntry): void {
  const line = { at: new Date().toISOString(), route: STOP_ROUTE, ...entry, ...caller(request) };
  // Quiet under bun test (NODE_ENV=test): the file still gets the line, in the
  // test's temp HOME, where the tests read it.
  if (process.env.NODE_ENV !== "test") {
    try {
      console.log("[session-stop] %s", JSON.stringify(line));
    } catch {}
  }
  try {
    mkdirSync(useCodeCliDir(), { recursive: true });
    appendFileSync(stopLogPath(), JSON.stringify(line) + "\n");
  } catch {}
}
