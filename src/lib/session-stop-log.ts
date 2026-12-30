import { AsyncLocalStorage } from "node:async_hooks";
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { useCodeCliDir } from "./state-paths";

/**
 * REASON: Every stop is written to ~/.use-code-cli/session-stop.log as a JSON line, so that a stopped
 * session can be traced to its request. A file is needed because nobody keeps the output of the dev
 * server.
 */
const STOP_ROUTE = "POST /my/api/session/stop";
const SHELL_STOP_ROUTE = "POST /my/api/session/shell/stop";

interface StopLogEntry {
  /** INFO: The name or session id that the request asked for. */
  asked: string;
  /** INFO: The label of the session that was found; missing when none was. */
  session?: string;
  /** REASON: The id and the folder are all that is left of a session that ended without a message. */
  sessionId?: string;
  cwd?: string;
  pid?: number;
  /** INFO: For a session: "stopping" before the signal, else "not-found", "offline", "failed: …" or "threw: …". */
  outcome: string;
  /** INFO: True when the page says that the user confirmed the Stop dialog; false for any other caller, such as curl. */
  confirmed: boolean;
  /** REASON: Only the tool call id of a stopped command is logged, because its text can hold a password. */
  shell?: string;
}

export function stopLogPath(): string {
  return join(useCodeCliDir(), "session-stop.log");
}

/** INFO: The tunnel sends the IP address of the client in `cf-connecting-ip`. */
function caller(request: Request) {
  const h = request.headers;
  return {
    ip: h.get("cf-connecting-ip") ?? h.get("x-forwarded-for") ?? null,
    referer: h.get("referer"),
    ua: h.get("user-agent"),
  };
}

/** REASON: This never throws, because a failed log must not change whether a stop happens. */
export function logSessionStop(request: Request, entry: StopLogEntry): void {
  write({ at: new Date().toISOString(), route: STOP_ROUTE, ...entry, ...caller(request) }, true);
}

interface PageStop {
  request: Request;
  asked: string;
  confirmed: boolean;
}

/**
 * REASON: The route runs `session --shell-stop` inside this store, so the log names the page and a
 * terminal cannot claim to be one. It is on globalThis because the build gives the route and the
 * command a copy of this module each.
 */
const PAGE_STOP = Symbol.for("use-code-cli.page-stop");
const pageStop = ((globalThis as Record<symbol, unknown>)[PAGE_STOP] ??= new AsyncLocalStorage<PageStop>()) as AsyncLocalStorage<PageStop>;
export const stopForPage = <T>(page: PageStop, run: () => Promise<T>): Promise<T> => pageStop.run(page, run);

/** INFO: `route` names the caller outside a page; inside stopForPage the page's own route is logged. */
export function logShellStop({ route = "session --shell-stop", ...entry }: Omit<StopLogEntry, "confirmed"> & { shell: string; route?: string }): void {
  const page = pageStop.getStore();
  const from = page
    ? { route: SHELL_STOP_ROUTE, ...entry, asked: page.asked, confirmed: page.confirmed, ...caller(page.request) }
    : { route, ...entry, confirmed: false };
  // REASON: Only a page's stop is echoed, because in a terminal the console holds the command's own
  // answer, which can be JSON.
  write({ at: new Date().toISOString(), ...from }, page !== undefined);
}

function write(line: object, echo: boolean): void {
  // REASON: Tests read the line from the file in their temp HOME, so the console stays quiet there.
  if (echo && process.env.NODE_ENV !== "test") {
    try {
      console.log("[session-stop] %s", JSON.stringify(line));
    } catch {}
  }
  try {
    mkdirSync(useCodeCliDir(), { recursive: true });
    appendFileSync(stopLogPath(), JSON.stringify(line) + "\n");
  } catch {}
}
