import { cleanPrompt } from "./prompt";
import { aiTool } from "../scripts/index";

/** Clean cross-session noise from a session's last prompt. */
export function cleanSession(s: any) {
  if (s && typeof s.lastPrompt === "string") {
    return { ...s, lastPrompt: cleanPrompt(s.lastPrompt) };
  }
  return s;
}

export interface LiveSession {
  name?: string;
  sessionId?: string;
  hero?: string;
  status?: string;
  waitingFor?: string;
  cwd?: string;
  lastPrompt?: string;
  /** Git branch of the session's cwd (present in `sessions --json`). */
  branch?: string;
  /** Last activity, ISO timestamp (present in `sessions --json`). */
  updatedAt?: string;
  /** When status/waitingFor last changed, ISO: how fresh the waiting reason is. */
  statusUpdatedAt?: string | null;
  /** "pty" when the session's process tree was launched from a terminal. */
  launchedBy?: "pty" | null;
}

/** How long a sessions listing is reused across callers (SSE pushes, pages). */
const FETCH_SESSIONS_TTL_MS = 1000;

let sessionsCache: { at: number; promise: Promise<LiveSession[]> } | null = null;

/** Drop the cached listing (tests / explicit invalidation). */
export function clearSessionsCache(): void {
  sessionsCache = null;
}

/** Fetch the current sessions list (cleaned). Concurrent callers within the
 *  TTL share one in-flight listing instead of spawning one each. Errors are
 *  not cached.
 *
 *  `fresh: true` skips the cached listing for request-time reads (a server
 *  render must not show a list up to a second old) and refreshes the shared
 *  cache with its own result, so the SSE/stream consumers that connect right
 *  after still share this one listing. */
export async function fetchSessions(options?: { fresh?: boolean }): Promise<LiveSession[]> {
  const now = Date.now();
  if (!options?.fresh && sessionsCache && now - sessionsCache.at < FETCH_SESSIONS_TTL_MS) {
    return sessionsCache.promise;
  }
  const promise = (async () => {
    const result = (await aiTool.execute({ command: "sessions", json: true })) as { success?: boolean; data?: unknown[] };
    return Array.isArray(result?.data) ? (result.data.map(cleanSession) as LiveSession[]) : [];
  })();
  sessionsCache = { at: now, promise };
  try {
    return await promise;
  } catch (error) {
    if (sessionsCache?.promise === promise) sessionsCache = null;
    throw error;
  }
}
