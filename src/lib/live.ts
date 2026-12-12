import { statSync, watch, type FSWatcher } from "node:fs";
import { projectsDir, sessionsDir } from "./sessions";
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
 *  not cached. */
export async function fetchSessions(): Promise<LiveSession[]> {
  const now = Date.now();
  if (sessionsCache && now - sessionsCache.at < FETCH_SESSIONS_TTL_MS) {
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

export type SessionsListener = (sessions: LiveSession[]) => void;

const listeners = new Set<SessionsListener>();
const watchers: FSWatcher[] = [];
let debounce: ReturnType<typeof setTimeout> | null = null;

function notify() {
  if (debounce) clearTimeout(debounce);
  // Small debounce: bursts of transcript writes should trigger one refresh.
  debounce = setTimeout(async () => {
    if (listeners.size === 0) return;
    const sessions = await fetchSessions();
    for (const l of listeners) {
      try { l(sessions); } catch { /* client gone */ }
    }
  }, 400);
}

function ensureWatchers() {
  if (watchers.length) return;
  for (const dir of [projectsDir(), sessionsDir()]) {
    try {
      if (statSync(dir).isDirectory()) {
        const w = watch(dir, { recursive: true } as any, notify);
        watchers.push(w);
      }
    } catch {
      // Watcher unavailable on this platform: SSE clients still get the
      // initial snapshot and can use the manual Refresh button.
    }
  }
}

export function subscribeSessions(listener: SessionsListener): () => void {
  ensureWatchers();
  listeners.add(listener);
  // immediate initial snapshot for this subscriber
  fetchSessions().then(list => {
    if (listeners.has(listener)) listener(list);
  }).catch(() => {});
  return () => { listeners.delete(listener); };
}
