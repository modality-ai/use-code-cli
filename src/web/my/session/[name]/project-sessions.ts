import { useEffect, useMemo, useState } from "react";
import { classifyWaiting, needsYou, waitingFull, waitingSummary } from "../../../../lib/needs-you/waiting-text";
import type { LiveSession } from "../../../../lib/live";
import { terminalHref } from "../../../../lib/web/terminal-href";

/**
 * Same-project session list for the chat page switcher.
 *
 * Membership = exact `cwd` equality with the current session, order = stable
 * by name so chips never jump on SSE updates. The list arrives as peers
 * multiplexed on the page's session stream (usePeerSessions).
 */

export type ProjectSession = LiveSession;
export type LoadState = "loading" | "ready";
export type SwitcherTab = "all" | "needs";

/**
 * What the open switcher shows: snapshotted when the session page is left
 * with it open, and handed back on a return.
 */
export interface SwitcherState {
  query: string;
  selectedKey: string | null;
  tab: SwitcherTab;
}

/** Who "current" is: the page's session id when known, else its route name. */
export interface CurrentRef {
  sessionId?: string | null;
  name?: string | null;
}

export const displayName = (s: ProjectSession): string =>
  String(s?.name || s?.sessionId || "");

/** Same link target as the sessions list (id first, name fallback). */
export const sessionHref = (s: ProjectSession): string =>
  "/my/session/" + encodeURIComponent(String(s?.sessionId || s?.name || ""));

/**
 * Whether a link to session `s` would re-enter the page already shown.
 *
 * The app shell only compares href strings with the current location, and the
 * page can be reached by pid or fuzzy name while a chip links to the
 * sessionId, so a string compare is not identity. Here identity is: the
 * target's id/name matches the current session id/name, or the target is the
 * segment the page is already displayed at. Callers then skip navigation
 * entirely, so the shell neither refetches nor remounts (which scrolled the
 * transcript to the top).
 */
export function isSameSession(s: ProjectSession, cur: CurrentRef, here?: string | null): boolean {
  if (!s) return false;
  const target = String(s.sessionId || s.name || "");
  const at = String(here ?? "").trim();
  if (at && target) {
    let segment = at;
    try {
      segment = decodeURIComponent(at);
    } catch {
      // A malformed escape is not a match; fall through to the identity check.
    }
    if (segment === target) return true;
  }
  return isCurrent(s, cur);
}

export const sessionKey = (s: ProjectSession, i = 0): string =>
  String(s?.sessionId || s?.name || `#${i}`);

/** The name POSTed to /my/api/session/stop; same rule as the sessions page. */
export const stopTarget = (s: ProjectSession): string => String(s?.sessionId || s?.name || "").trim();

/**
 * Whether a card offers Stop. Peers come from the same live list the sessions
 * page shows (with a Stop button on every row), so this only rules out an
 * explicitly offline/stopped status and sessions with no addressable name.
 */
export const canStop = (s: ProjectSession): boolean =>
  !!stopTarget(s) && s?.status !== "offline" && s?.status !== "stopped";

/**
 * PO top stripe: an inset shadow follows rounded corners at zero layout cost,
 * and Tailwind composes it with ring-* (selection/focus) into one box-shadow.
 */
export const PO_STRIPE = "shadow-[inset_0_3px_0_0_var(--color-accent-po)]";

/** Keep only sessions whose cwd is exactly the given project path. */
export function sameProject(
  list: ProjectSession[] | null | undefined,
  cwd: string | null | undefined,
): ProjectSession[] {
  if (!cwd || !Array.isArray(list)) return [];
  return list.filter((s) => !!s && typeof s.cwd === "string" && s.cwd === cwd);
}

/** Stable order: by name (locale), then by sessionId. Never by activity. */
export function sortStable(list: ProjectSession[]): ProjectSession[] {
  return [...list].sort((a, b) => {
    const byName = displayName(a).localeCompare(displayName(b));
    if (byName !== 0) return byName;
    return String(a.sessionId || "").localeCompare(String(b.sessionId || ""));
  });
}

export function isCurrent(s: ProjectSession, cur: CurrentRef): boolean {
  if (!s) return false;
  if (cur.sessionId) return s.sessionId === cur.sessionId;
  const name = cur.name || "";
  return !!name && (s.name === name || s.sessionId === name);
}

export function indexOfCurrent(list: ProjectSession[], cur: CurrentRef): number {
  return list.findIndex((s) => isCurrent(s, cur));
}

/** True when there is at least one *other* session to switch to. */
export function hasOthers(list: ProjectSession[], cur: CurrentRef): boolean {
  const index = indexOfCurrent(list, cur);
  return list.length - (index >= 0 ? 1 : 0) >= 1;
}

/**
 * Prev/next targets, wrapping around the ends. Null pair when there is
 * nothing else to switch to; when the current session is not in the list
 * (ended/offline), prev = last and next = first.
 */
export function neighbors(
  list: ProjectSession[],
  cur: CurrentRef,
): { index: number; prev: ProjectSession | null; next: ProjectSession | null } {
  const index = indexOfCurrent(list, cur);
  const n = list.length;
  if (!hasOthers(list, cur)) return { index, prev: null, next: null };
  if (index < 0) return { index, prev: list[n - 1] ?? null, next: list[0] ?? null };
  return {
    index,
    prev: list[(index - 1 + n) % n] ?? null,
    next: list[(index + 1) % n] ?? null,
  };
}

/** Title of a needs-you session that has no web terminal to open. */
export const NO_TERMINAL_TITLE = "Started outside use-code-cli, answer in its own terminal";

/**
 * Where "Open terminal" goes: the pty job's web terminal, only for a session
 * that needs you AND runs in a use-code-cli pty job. null = no control.
 */
export function openTerminalHref(s: ProjectSession): string | null {
  return needsYou(s) ? terminalHref(s?.ptyJobId) : null;
}

/** Needs you, but was started outside use-code-cli's pty: answer it there. */
export function needsOwnTerminal(s: ProjectSession): boolean {
  return needsYou(s) && !terminalHref(s?.ptyJobId);
}

export function needsYouCount(list: ProjectSession[]): number {
  return list.filter(needsYou).length;
}

/**
 * One status word per state; colour is never the only signal. The busy word
 * and its hourglass match the sessions list, so one session reads the same
 * everywhere.
 */
export function statusWord(s: ProjectSession): string {
  switch (s?.status) {
    case "busy":
      return "⏳ busy";
    case "waiting":
      return "Needs you";
    case "idle":
      return "Idle";
    case "shell":
      return "Shell";
    default:
      return s?.status || "-";
  }
}

/** Why a session waits, in the shared vocabulary. `now` is null until the
 *  client knows the clock, which keeps the stale marker out of SSR markup. */
export function waitingState(s: ProjectSession, now: number | null = null) {
  return classifyWaiting({ status: s?.status, waitingFor: s?.waitingFor, statusUpdatedAt: s?.statusUpdatedAt, updatedAt: s?.updatedAt, now, asksUser: s?.asksUser });
}

/** The visible waiting line on a card or chip (truncated, label-first). */
export function statusReason(s: ProjectSession, now: number | null = null): string {
  return needsYou(s) ? waitingSummary(waitingState(s, now)) : "";
}

/** Full status for titles / accessible names: never truncated, always carries the raw reason. */
export function statusDetail(s: ProjectSession, now: number | null = null): string {
  return needsYou(s) ? `Needs you: ${waitingFull(waitingState(s, now))}` : statusWord(s);
}

/**
 * Compact relative time ("now", "5m", "3h", "2d"). Returns "" until `now` is
 * known: it is only set after mount, so SSR markup never contains it.
 */
export function formatAgo(iso: string | undefined, now: number | null): string {
  if (!iso || now == null) return "";
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "";
  const s = Math.max(0, Math.floor((now - t) / 1000));
  if (s < 45) return "now";
  const m = Math.floor(s / 60);
  if (m < 60) return `${Math.max(1, m)}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  return `${Math.floor(h / 24)}d`;
}

function spokenAgo(ago: string): string {
  if (!ago) return "";
  return ago === "now" ? "active now" : `${ago} ago`;
}

/** Accessible name shared by chips and cards. `po` is the caller's resolved
 *  marker (see recognizePoSession) - a decision about the whole list, not about `s`. */
export function sessionLabel(s: ProjectSession, current: boolean, now: number | null, po = false): string {
  const parts = [
    // PO is announced in words; the visual chip is aria-hidden. The terminal
    // badge is aria-hidden too, so its meaning is spoken here, after the PO note.
    `${displayName(s)} — ${s.hero || "no hero"}${po ? " (Product Owner)" : ""}${
      s.launchedBy === "pty" ? " (launched from a terminal)" : ""
    }`,
    statusDetail(s, now),
  ];
  const ago = spokenAgo(formatAgo(s.updatedAt, now));
  if (ago) parts.push(ago);
  if (current) parts.push("current session");
  return parts.join(", ");
}

/** Tab + case-insensitive search over name, hero, branch, prompt. */
export function filterSessions(
  list: ProjectSession[],
  tab: SwitcherTab,
  query: string,
): ProjectSession[] {
  const q = String(query || "").trim().toLowerCase();
  return list.filter((s) => {
    if (tab === "needs" && !needsYou(s)) return false;
    if (!q) return true;
    return [s.name, s.sessionId, s.hero, s.branch, s.lastPrompt]
      .filter(Boolean)
      .join(" ")
      .toLowerCase()
      .includes(q);
  });
}

/**
 * The last peer list this tab received, kept across in-app session switches.
 * Client only and empty on a fresh page load, so SSR and hydration never see
 * it. A switch to another session of the same project mounts with these chips
 * at once (no placeholder, no reset); the new page's stream then replaces them.
 */
let lastPeers: PeerSummary[] | null = null;

export function rememberPeers(peers: PeerSummary[] | null | undefined): void {
  if (typeof window !== "undefined" && Array.isArray(peers)) lastPeers = peers;
}

/**
 * The remembered list, only when it contains `cur` (same project). The
 * current session's entry stays (the strip needs it for the current chip and
 * for neighbor/hasOthers math), but its status is cleared: that snapshot is
 * from the previous page and may be up to SESSION_PEERS_TTL_MS old. The chip
 * then takes its status from this page's meta (hydrateCurrentPeer).
 */
export function recallPeers(cur: CurrentRef): PeerSummary[] | null {
  if (typeof window === "undefined" || !lastPeers) return null;
  if (!lastPeers.some((p) => isCurrent(p, cur))) return null;
  return lastPeers.map((p) => {
    if (!isCurrent(p, cur)) return p;
    const { status: _status, waitingFor: _waitingFor, asksUser: _asksUser, ...rest } = p;
    return rest;
  });
}

/** The current session's live status, from the same snapshot as the badge. */
export interface CurrentLive {
  sessionId?: string | null;
  name?: string | null;
  status?: string | null;
  waitingFor?: string | null;
  online?: boolean;
}

/**
 * Overlay the current session's chip entry with its live status: the peers
 * list is server-cached (SESSION_PEERS_TTL_MS), while `live` comes from every
 * SSE push, so the current chip stays as fresh as the status badge.
 *
 * An offline session is no peer: the strip lists live ones, and the cached
 * list may still name a session that just ended.
 *
 * Returns the same array when nothing changed, so the caller's identity guard
 * keeps the view from re-rendering on unchanged pushes.
 */
export function hydrateCurrentPeer(
  peers: PeerSummary[] | null | undefined,
  live: CurrentLive,
): PeerSummary[] | null | undefined {
  if (!Array.isArray(peers)) return peers;
  const ref: CurrentRef = { sessionId: live.sessionId ?? null, name: live.name ?? null };
  const index = peers.findIndex((p) => isCurrent(p, ref));
  if (index < 0) return peers;
  if (live.online === false) return peers.filter((p) => !isCurrent(p, ref));
  const peer = peers[index]!;
  const status = live.status || peer.status;
  const waitingFor = status === "waiting" ? live.waitingFor ?? peer.waitingFor : undefined;
  // The question belongs to the peer snapshot's turn: once the live status
  // moves on (a new prompt made it busy), that turn is over.
  const asksUser = status === peer.status ? peer.asksUser : undefined;
  if (peer.status === status && peer.waitingFor === waitingFor && peer.asksUser === asksUser) return peers;
  const next = peers.slice();
  next[index] = { ...peer, status, waitingFor, asksUser };
  return next;
}

/** Tests: start each case from a fresh page load. */
export function forgetPeers(): void {
  lastPeers = null;
}

/**
 * Placeholder pills reserved while peers load, from the SSR project size.
 * At least one: the strip always follows, so its row is always reserved.
 * Unknown size reserves a default row.
 */
export function placeholderCount(projectSize: number | null | undefined): number {
  if (typeof projectSize !== "number") return 3;
  return Math.min(Math.max(projectSize, 1), 6);
}

interface ProjectSessions {
  list: ProjectSession[];
  state: LoadState;
}

/** The peer summaries the session stream multiplexes on the chat page. */
export type PeerSummary = Pick<
  LiveSession,
  "sessionId" | "name" | "status" | "waitingFor" | "asksUser" | "hero" | "updatedAt" | "statusUpdatedAt" | "cwd" | "branch" | "lastPrompt" | "launchedBy" | "ptyJobId"
>;

/**
 * Same-project list fed by peers multiplexed on the page's existing session
 * stream (no second connection). `peers` is undefined until the stream sends
 * them, so the strip starts empty and fills in, exactly like a late list.
 */
export function usePeerSessions(
  peers: PeerSummary[] | null | undefined,
  cwd: string | null | undefined,
): ProjectSessions {
  const all = useMemo<ProjectSession[] | null>(() => (Array.isArray(peers) ? peers : null), [peers]);
  const list = useMemo(() => sortStable(sameProject(all, cwd)), [all, cwd]);
  const state: LoadState = all ? "ready" : "loading";
  return { list, state };
}

/** Wall clock that is null during SSR/hydration, then ticks. */
export function useNow(intervalMs = 30_000): number | null {
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);
  return now;
}

/** matchMedia as state; false on the server and when unsupported. */
export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(false);
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia(query);
    const update = () => setMatches(!!mq.matches);
    update();
    mq.addEventListener?.("change", update);
    return () => mq.removeEventListener?.("change", update);
  }, [query]);
  return matches;
}

/** A session page's title, in its heading and in the browser tab: the session's
 *  name, or what the URL asked for when no name is known. */
export function sessionTitle(asked?: string, initial?: { data?: { name?: string | null } } | null): string {
  return initial?.data?.name || asked || "Session";
}
