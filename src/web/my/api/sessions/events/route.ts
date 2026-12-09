import { sseResponse } from "../../../../../lib/sse";
import { fetchSessions } from "../../../../../lib/live";
import { projectsDir, sessionsDir } from "../../../../../lib/sessions";
import { SESSIONS_EVENTS_POLL_INTERVAL_MS } from "../../../../../config/constants";

/**
 * SSE stream of the live sessions list.
 * Pushes the full sessions snapshot on connect and whenever the underlying
 * session/project directories change on disk (debounced, rate-capped — see lib/sse).
 * The poll is only a safety net for missed fs events.
 */
export async function GET(request: Request): Promise<Response> {
  return sseResponse(request, {
    watchDirs: [projectsDir(), sessionsDir()],
    minIntervalMs: 1000,
    pollIntervalMs: SESSIONS_EVENTS_POLL_INTERVAL_MS,
    payload: async () => {
      const sessions = await fetchSessions();
      return { success: true, data: sessions };
    },
  });
}

/** POST alias: the browser cannot use EventSource for a tunnel-safe stream. */
export async function POST(request: Request): Promise<Response> {
  return GET(request);
}
