/** The CLI invocation a peer can use to answer back. */
export const REPLY_COMMAND = "!use-code-cli talk";

/**
 * How many automatic reply hops are allowed.
 *
 * One is enough: the annotated message already asks for an answer, and asking
 * the answer for another answer is what turns two cooperative sessions into an
 * infinite ping-pong. The counter stops at the first hop.
 */
export const MAX_REPLY_HOP = 1;

/** Tag name of the invisible marker: `<!-- use-code-cli:auto-reply hop=1 ... -->`. */
export const REPLY_MARKER_TAG = "use-code-cli:auto-reply";

/** Application / relying-party name used for WebAuthn registration. */
export const APP_NAME = "use-code-cli";

/** INFO: Bundle id of the Mac app; a test build has another one. */
export const MAC_APP_ID = "dev.use-code-cli.app";

/** Maximum size (in bytes) accepted by the upload endpoint. */
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024; // 10 MB

/** How often the session SSE stream polls for live status changes. */
export const SESSION_EVENTS_POLL_INTERVAL_MS = 1500;

/**
 * How long the chat stream reuses one same-project peers list. The stream
 * polls every 1.5s but peers only feed the switcher chips, so recomputing the
 * session list on every poll would cost a full scan per poll (the 1s
 * fetchSessions cache always misses at 1.5s).
 *
 * This is only the backstop for changes no watcher reports: the stream also
 * watches the session files and re-reads the list at once when one of them
 * changes, which is what every status transition writes. So the TTL can stay
 * short enough that a missed event is not visible, without the scan-per-poll
 * cost (the fetchSessions cache still shares one listing across streams).
 */
export const SESSION_PEERS_TTL_MS = 3_000;

/**
 * How long one SSE stream is served before the server ends it and the client
 * reconnects.
 *
 * A stream normally ends when the browser goes away: the request's abort
 * signal fires and the watchers, timers and parsed transcript it holds are
 * released. Behind a Cloudflare quick tunnel that abort never reaches the
 * origin — cloudflared keeps the connection, writes keep succeeding, and the
 * stream polls forever for a reader that left. Every reload through the
 * tunnel would strand one more. Ending the stream on a timer bounds how many
 * can pile up (and how long each lives) without needing to know who left.
 */
export const SSE_MAX_STREAM_MS = 10 * 60_000;

/**
 * Sent as the last frame of a stream the server ends on purpose (see
 * SSE_MAX_STREAM_MS). An SSE comment: consumers that do not know it skip it
 * as they skip any comment, and the reader that does treats the end as
 * planned — reconnect at once, no "reconnecting" state for a hand-off the
 * user never needed to see.
 */
export const SSE_ROTATE_COMMENT = ": rotate";

/**
 * Safety-net poll for the sessions-list SSE stream. fs watchers push changes
 * within the debounce window, so this only covers missed events.
 */
export const SESSIONS_EVENTS_POLL_INTERVAL_MS = 15_000;

/**
 * How long a tunnel URL stays trusted after its last confirmed-alive probe.
 *
 * A failed probe inside this window is treated as transient (DNS propagation,
 * a negative resolver cache, or a brief edge hiccup), so the tunnel is not
 * marked stale immediately. Outside the window, repeated failures mark it
 * stale. Applies to both the periodic probe and persisted-state recovery.
 */
export const TUNNEL_ALIVE_GRACE_MS = 300_000; // 300 seconds

/** Route-to-route redirects served by the runner. */
export const REDIRECTS: Record<string, string> = {
  "/": "/help",
  "/my": "/help",
  "/login": "/passkey",
  "/my/schedule/trash": "/my/trash",
};
