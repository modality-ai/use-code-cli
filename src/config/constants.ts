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

/** Maximum size (in bytes) accepted by the upload endpoint. */
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024; // 10 MB

/** How often the session SSE stream polls for live status changes. */
export const SESSION_EVENTS_POLL_INTERVAL_MS = 1500;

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
