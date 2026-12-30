/**
 * The sidebar's collapse state (Phase 21, Q8). A leaf module with no imports,
 * safe on the server and in the browser: server.ts parses the request's
 * Cookie header with it, and AppShell parses document.cookie with the same
 * function at hydration, so both render the same `checked` and never mismatch.
 */

/** The single checkbox AppShell renders; both columns' toggles are labels for it. */
export const SIDEBAR_TOGGLE_ID = "sidebar-toggle";

/** `ucc-sidebar=collapsed` means collapsed; no cookie or any other value means open. */
export const SIDEBAR_COOKIE = "ucc-sidebar";

/**
 * T14: inline style for the hidden column checkboxes (#sidebar-toggle,
 * #addon-aside-toggle), next to their sr-only class. A label click focuses its
 * checkbox before hydration (after it, ColumnToggle clicks it programmatically
 * instead); focusing a fixed element never scrolls the page, where the
 * absolute sr-only box made the browser scroll to its in-flow spot.
 */
export const HIDDEN_TOGGLE_STYLE = { position: "fixed", top: 0, left: 0 } as const;

const COLLAPSED = "collapsed";
const ONE_YEAR_S = 31536000;

/** True only when the Cookie header carries `ucc-sidebar=collapsed`. */
export function isSidebarCollapsed(cookieHeader: string | null | undefined): boolean {
  if (!cookieHeader) return false;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== SIDEBAR_COOKIE) continue;
    return part.slice(eq + 1).trim() === COLLAPSED;
  }
  return false;
}

/**
 * Persist the choice. Written by JavaScript, so not HttpOnly; not Secure,
 * because the app serves plain http by default. A UI preference only.
 */
export function writeSidebarCookie(collapsed: boolean, doc: Pick<Document, "cookie"> | undefined = globalThis.document): void {
  if (!doc) return;
  doc.cookie = collapsed
    ? `${SIDEBAR_COOKIE}=${COLLAPSED}; Path=/; Max-Age=${ONE_YEAR_S}; SameSite=Lax`
    : `${SIDEBAR_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax`;
}

/**
 * D1/T16: the phone nav row's scrollLeft that REVEALS the current link (it
 * used to centre it, which cut "Sessions" on /my/schedule although Schedule
 * already fit). A link already fully visible, `margin` clear of either edge
 * (the 24px edge fade), keeps `current`; otherwise the row scrolls just enough
 * to show it with that margin, clamped to the scroll range (so the first link
 * leaves it at 0 and the last ends at the row end). Set on the row itself,
 * never through scrollIntoView or focus(): both also scroll the page (T10).
 *
 * @param linkLeft  the link's left edge in the row's scroll content (px)
 * @param linkWidth the link's width
 * @param rowWidth  the row's visible width (clientWidth)
 * @param scrollWidth the row's full content width
 * @param current   the row's scrollLeft now
 * @param margin    room kept clear of each edge (the fade's width)
 */
export function revealScrollLeft(
  linkLeft: number,
  linkWidth: number,
  rowWidth: number,
  scrollWidth: number,
  current: number,
  margin = 24,
): number {
  const max = Math.max(0, scrollWidth - rowWidth);
  let want = current;
  if (linkLeft - margin < current) want = linkLeft - margin;
  else if (linkLeft + linkWidth + margin > current + rowWidth) want = linkLeft + linkWidth + margin - rowWidth;
  return Math.round(Math.min(max, Math.max(0, want)));
}
