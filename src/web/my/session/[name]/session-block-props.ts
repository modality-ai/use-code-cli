import { normalizeText } from "../../../../lib/output/format";
import { classifyWaiting, waitingSummary } from "../../../../lib/waiting-text";
import { onlineEmoji, statusEmoji } from "./store";
import type { SessionData } from "./session-data";
import type { PeerSummary } from "./project-sessions";

/**
 * The session page's data as the layout blocks' props.
 *
 * The default layout's session blocks carry demo values (hero "Peter", a made
 * up branch and pinned teaser) so the static preview can draw them. This maps
 * the real snapshot onto those same block ids: the mods do not change, only
 * what they are handed. A field the snapshot cannot supply is left out on
 * purpose, so the mod's own fallback stands rather than a wrong value.
 */
export function sessionBlockProps(
  name: string,
  initial: SessionData | null | undefined,
  peers?: PeerSummary[] | null,
): Record<string, Record<string, unknown>> {
  const data = initial?.success ? initial.data : undefined;
  const hero = normalizeText(data?.hero) || undefined;
  const status = data?.status || "idle";
  const online = data?.online === true;

  // The pinned-context bar: the newest user message, the same teaser the
  // session view shows once that row scrolls past the top.
  const entries = Array.isArray(data?.entries) ? data.entries : [];
  const pinned = [...entries].reverse().find((e: any) => e?.role === "user");
  const teaser = pinned ? normalizeText(pinned.text ?? "") : "";

  const waiting =
    status === "waiting"
      ? classifyWaiting({
          status,
          waitingFor: data?.waitingFor ?? null,
          statusUpdatedAt: data?.statusUpdatedAt ?? null,
          updatedAt: data?.updatedAt ?? null,
        })
      : null;

  // The switcher's chips are the same project's live sessions; the header's
  // branch is this session's own entry in that listing (the snapshot has none).
  const listed = Array.isArray(peers) ? peers : [];
  const projectSize = typeof (data as { projectSize?: number } | undefined)?.projectSize === "number" ? (data as { projectSize: number }).projectSize : null;
  const self = listed.find((p) => p?.sessionId && p.sessionId === data?.sessionId) ?? listed.find((p) => p?.name === name);
  const chips = listed
    .filter((p) => p?.name)
    .map((p) => ({ name: p.name, status: p.status, sessionId: p.sessionId, cwd: p.cwd }));

  return {
    "session-avatar": { hero, status },
    "session-header": { hero, branch: self?.branch, cwd: data?.cwd ?? undefined },
    "context-bar": teaser ? { teaser, index: 0, open: false } : {},
    // The page renders #session-state itself (it owns the status and the
    // scroll controls beside it), so the block is told to be its slot: the
    // layout keeps deciding where the line sits, the page keeps the identity.
    statusbar: {
      slot: true,
      state: `${statusEmoji(status)} ${status} · ${onlineEmoji(online)} ${online ? "online" : "offline"}`,
      waiting: waiting ? waitingSummary(waiting) : undefined,
    },
    // The composer is pinned in the fixed controls bar (the page owns it), so
    // the layout's block stays a marker: it keeps deciding the region exists,
    // the page decides where inside the viewport it sits.
    composer: { pinned: true },
    // Always injected: `current` is which chip is the page itself (without it
    // the strip cannot tell a peer from the session it is showing), and with no
    // chips yet the mod still reserves the placeholders from projectSize.
    "session-switcher": {
      chips,
      current: name,
      currentSessionId: data?.sessionId ?? undefined,
      projectSize: projectSize ?? undefined,
    },
  };
}
