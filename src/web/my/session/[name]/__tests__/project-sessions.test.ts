import { describe, expect, it } from "bun:test";
import { classifyWaiting, needsYou, waitingSummary, WAITING_STALE_MS } from "../../../../../lib/needs-you/waiting-text";
import {
  filterSessions,
  hydrateCurrentPeer,
  formatAgo,
  hasOthers,
  isSameSession,
  needsOwnTerminal,
  neighbors,
  needsYouCount,
  NO_TERMINAL_TITLE,
  openTerminalHref,
  sameProject,
  sessionHref,
  sessionLabel,
  sortStable,
  statusDetail,
  statusReason,
  statusWord,
  waitingState,
  type PeerSummary,
  type ProjectSession,
} from "../project-sessions";
import { middleTruncate } from "../../../../../lib/web/middle-truncate";
import { inTurn } from "../../../../../lib/__tests__/named-cases";

const CWD = "/repo/use-code-cli";
const s = (name: string, extra: Partial<ProjectSession> = {}): ProjectSession => ({
  name,
  sessionId: `id-${name}`,
  cwd: CWD,
  status: "idle",
  ...extra,
});

describe("sameProject", () => {
  it("exact cwd matches only, and nothing without a path or a list", () => inTurn({
    "keeps only exact cwd matches and drops sessions without a cwd": () => {
      const list = [
        s("a"),
        s("b", { cwd: CWD + "/sub" }),
        s("c", { cwd: "/repo/other" }),
        s("d", { cwd: undefined }),
        s("e"),
      ];
      expect(sameProject(list, CWD).map((x) => x.name)).toEqual(["a", "e"]);
    },
    "returns nothing without a project path or list": () => {
      expect(sameProject([s("a")], null)).toEqual([]);
      expect(sameProject(null, CWD)).toEqual([]);
    },
  }));

});

describe("sortStable", () => {
  it("sorts by name (then id), whatever the status, without touching its input", () => inTurn({
    "sorts by name and falls back to sessionId": () => {
      const list = [
        s("charlie"),
        { sessionId: "zz", cwd: CWD },
        s("alpha"),
        { sessionId: "bravo-id", cwd: CWD },
      ];
      expect(sortStable(list).map((x) => x.name || x.sessionId)).toEqual([
        "alpha",
        "bravo-id",
        "charlie",
        "zz",
      ]);
    },
    "keeps the order when updatedAt / status change": () => {
      const before = sortStable([s("b"), s("a"), s("c")]).map((x) => x.name);
      const after = sortStable([
        s("c", { status: "busy", updatedAt: new Date().toISOString() }),
        s("a", { status: "waiting", updatedAt: "2020-01-01T00:00:00Z" }),
        s("b", { status: "idle" }),
      ]).map((x) => x.name);
      expect(after).toEqual(before);
      expect(after).toEqual(["a", "b", "c"]);
    },
    "does not mutate its input": () => {
      const list = [s("b"), s("a")];
      sortStable(list);
      expect(list.map((x) => x.name)).toEqual(["b", "a"]);
    },
  }));

});

describe("neighbors", () => {
  const list = [s("a"), s("b"), s("c")];

  it("wraps at both ends, by id or route name, also from outside the list", () => inTurn({
    "wraps around at both ends": () => {
      expect(neighbors(list, { sessionId: "id-a" })).toMatchObject({ index: 0 });
      expect(neighbors(list, { sessionId: "id-a" }).prev?.name).toBe("c");
      expect(neighbors(list, { sessionId: "id-a" }).next?.name).toBe("b");
      expect(neighbors(list, { sessionId: "id-c" }).next?.name).toBe("a");
      expect(neighbors(list, { sessionId: "id-b" }).prev?.name).toBe("a");
    },
    "returns a null pair when there is nothing to switch to": () => {
      const one = [s("a")];
      expect(neighbors(one, { sessionId: "id-a" })).toEqual({ index: 0, prev: null, next: null });
      expect(neighbors([], { sessionId: "id-a" })).toEqual({ index: -1, prev: null, next: null });
      expect(hasOthers(one, { sessionId: "id-a" })).toBe(false);
    },
    "handles a current session that is not in the list": () => {
      const n = neighbors(list, { sessionId: "gone" });
      expect(n.index).toBe(-1);
      expect(n.prev?.name).toBe("c");
      expect(n.next?.name).toBe("a");
      expect(hasOthers([s("a")], { sessionId: "gone" })).toBe(true);
    },
    "matches by route name when the session id is unknown": () => {
      expect(neighbors(list, { sessionId: null, name: "b" }).index).toBe(1);
      expect(neighbors(list, { sessionId: null, name: "id-c" }).index).toBe(2);
    },
  }));

});

describe("needs-you + status vocabulary", () => {
  it("counts waiting sessions only", () => {
    expect(
      needsYouCount([
        s("a", { status: "waiting" }),
        s("b", { status: "busy" }),
        s("c", { status: "waiting" }),
        s("d", { status: "idle" }),
      ]),
    ).toBe(2);
    expect(needsYouCount([])).toBe(0);
  });

  it("status words, details and the reason to wait", () => inTurn({
    "maps every status to a word": () => {
      // Same wording as the sessions list: hourglass plus the raw state.
      expect(statusWord(s("a", { status: "busy" }))).toBe("⏳ busy");
      expect(statusWord(s("a", { status: "waiting" }))).toBe("Needs you");
      expect(statusWord(s("a", { status: "idle" }))).toBe("Idle");
      expect(statusWord(s("a", { status: "shell" }))).toBe("Shell");
      expect(statusWord(s("a", { status: "weird" }))).toBe("weird");
      expect(statusWord(s("a", { status: undefined }))).toBe("-");
    },
    "uses the shared waiting text for the full detail": () => {
      expect(statusDetail(s("a", { status: "waiting", waitingFor: "permission prompt" }))).toBe(
        "Needs you: Waiting for approval in the terminal · permission prompt",
      );
    },
    "says why a session waits, in the same words the session page uses": () => {
      // The switcher and the SessionView header both render waitingSummary() of
      // the same classification: one helper, so the two can never drift.
      for (const reason of ["permission prompt", "input needed", "dialog open", "worker request", "sandbox request", "AskUserQuestion"]) {
        const session = s("a", { status: "waiting", waitingFor: reason });
        expect(statusReason(session)).toBe(waitingSummary(classifyWaiting({ status: "waiting", waitingFor: reason })));
      }
      expect(statusReason(s("a", { status: "waiting", waitingFor: "input needed" }))).toBe("Waiting for your input in the terminal");
      expect(statusReason(s("a", { status: "waiting", waitingFor: "sandbox request" }))).toBe("Waiting on a sandbox request");
      expect(statusReason(s("a", { status: "idle" }))).toBe("");
    },
  }));

  it("marks a waiting reason older than the threshold, and not a fresh one", () => {
    const now = Date.parse("2020-01-01T01:00:00Z");
    const at = (ms: number) => s("a", { status: "waiting", waitingFor: "input needed", updatedAt: new Date(now - ms).toISOString() });
    expect(waitingState(at(WAITING_STALE_MS + 1000), now).stale).toBe(true);
    expect(statusReason(at(WAITING_STALE_MS + 1000), now)).toBe("Waiting for your input in the terminal (maybe stale)");
    expect(statusReason(at(WAITING_STALE_MS - 1000), now)).toBe("Waiting for your input in the terminal");
    // No clock yet (server render): never marked.
    expect(statusReason(at(WAITING_STALE_MS + 1000))).toBe("Waiting for your input in the terminal");
  });
});

describe("filterSessions", () => {
  const list = [
    s("arch-review", { hero: "WANDA", branch: "main", lastPrompt: "grid spacing" }),
    s("james-tunnel", { hero: "JAMES", branch: "tunnel-fix", status: "waiting" }),
    s("viper", { hero: "VIPER", branch: "sec/audit", lastPrompt: "Audit reopen route" }),
  ];
  it("filters by tab and by name, hero, branch or prompt", () => inTurn({
    "filters the needs-you tab to waiting sessions": () => {
      expect(filterSessions(list, "needs", "").map((x) => x.name)).toEqual(["james-tunnel"]);
    },
    "searches name, hero, branch and prompt case-insensitively": () => {
      expect(filterSessions(list, "all", "ARCH").map((x) => x.name)).toEqual(["arch-review"]);
      expect(filterSessions(list, "all", "james").map((x) => x.name)).toEqual(["james-tunnel"]);
      expect(filterSessions(list, "all", "sec/").map((x) => x.name)).toEqual(["viper"]);
      expect(filterSessions(list, "all", "reopen").map((x) => x.name)).toEqual(["viper"]);
      expect(filterSessions(list, "all", "nope")).toEqual([]);
    },
  }));
});

describe("formatAgo / sessionHref", () => {
  const now = Date.parse("2026-12-09T12:00:00Z");
  it("formatAgo: compact buckets, empty until the clock is known", () => inTurn({
    "is empty until the clock is known (hydration)": () => {
      expect(formatAgo("2026-12-09T11:58:00Z", null)).toBe("");
      expect(formatAgo(undefined, now)).toBe("");
      expect(formatAgo("garbage", now)).toBe("");
    },
    "formats compact buckets": () => {
      expect(formatAgo("2026-12-09T11:59:50Z", now)).toBe("now");
      expect(formatAgo("2026-12-09T11:58:00Z", now)).toBe("2m");
      expect(formatAgo("2026-12-09T09:00:00Z", now)).toBe("3h");
      expect(formatAgo("2026-12-07T12:00:00Z", now)).toBe("2d");
    },
  }));
  it("links by encoded session id, falling back to name", () => {
    expect(sessionHref({ sessionId: "a b/c", name: "x" })).toBe("/my/session/a%20b%2Fc");
    expect(sessionHref({ name: "only name" })).toBe("/my/session/only%20name");
  });
});

describe("isSameSession", () => {
  const s = (sessionId: string, name: string): ProjectSession => ({ sessionId, name, cwd: "/repo" });
  it("matches by id, then name, then the decoded route segment; never throws", () => inTurn({
    "matches by identity: sessionId first, then name": () => {
      const peter = s("id-peter", "peter");
      expect(isSameSession(peter, { sessionId: "id-peter" })).toBe(true);
      expect(isSameSession(peter, { name: "peter" })).toBe(true);
      expect(isSameSession(peter, { sessionId: "id-other" })).toBe(false);
    },
    "matches the route segment the page is displayed at (pid or fuzzy name)": () => {
      const peter = s("id-peter", "peter");
      // Reached by a pid: the chip's sessionId link would look different to the shell.
      expect(isSameSession(peter, {}, "pid-1234")).toBe(false);
      expect(isSameSession(peter, {}, "id-peter")).toBe(true);
      expect(isSameSession(peter, { sessionId: "id-peter" }, "pid-1234")).toBe(true);
      // Encoded segments compare decoded.
      const spaced = s("id/with space", "spaced");
      expect(isSameSession(spaced, {}, "id%2Fwith%20space")).toBe(true);
    },
    "never throws on a malformed segment and never matches an empty one": () => {
      const peter = s("id-peter", "peter");
      expect(isSameSession(peter, {}, "%E0%A4%A")).toBe(false);
      expect(isSameSession(peter, {}, "")).toBe(false);
      expect(isSameSession(peter, {}, null)).toBe(false);
    },
  }));
});

describe("middleTruncate", () => {
  it("middleTruncate keeps the head and the distinguishing suffix", () => inTurn({
    "leaves names that fit unchanged": () => {
      expect(middleTruncate("use-code-cli-0f")).toBe("use-code-cli-0f");
      expect(middleTruncate("")).toBe("");
    },
    "keeps the exact-length boundary intact and truncates one past it": () => {
      const exact = "a".repeat(17) + "Z"; // 18 chars
      expect(middleTruncate(exact, 18)).toBe(exact);
      const over = "a".repeat(18) + "Z"; // 19 chars
      const out = middleTruncate(over, 18);
      expect(out.length).toBeLessThanOrEqual(18);
      expect(out.endsWith("Z")).toBe(true);
      expect(out).toContain("…");
    },
    "keeps the head and the distinguishing suffix of long names": () => {
      expect(middleTruncate("use-code-cli-session-abc")).toBe("use-code…ion-abc");
      const a = middleTruncate("use-code-cli-worktree-0f");
      const b = middleTruncate("use-code-cli-worktree-83");
      expect(a).not.toBe(b);
      expect(a.endsWith("-0f")).toBe(true);
      expect(b.endsWith("-83")).toBe(true);
    },
  }));
});

// PO recognition itself is covered in src/lib/__tests__/po-session.test.ts;
// what lives here is how the web surfaces speak it.
describe("PO label", () => {
  it("the label says Product Owner, then the terminal origin, only where true", () => inTurn({
    "sessionLabel says 'Product Owner' after the hero only for the marked session": () => {
      const po = s("my-po", { hero: "SARAH", status: "busy" });
      expect(sessionLabel(po, true, null, true)).toBe("my-po — SARAH (Product Owner), ⏳ busy, current session");
      expect(sessionLabel(po, true, null)).not.toContain("Product Owner");
      expect(sessionLabel(s("dev", { hero: "JAMES" }), false, null)).not.toContain("Product Owner");
    },
    "sessionLabel speaks the terminal origin after the PO note": () => {
      const pty = s("dev", { hero: "JAMES", launchedBy: "pty" });
      expect(sessionLabel(pty, false, null)).toContain("(launched from a terminal)");
      // Order: PO note first, then the terminal note.
      const both = s("my-po", { hero: "SARAH", launchedBy: "pty" });
      const label = sessionLabel(both, false, null, true);
      expect(label.indexOf("(Product Owner)")).toBeLessThan(label.indexOf("(launched from a terminal)"));
      // Only pty sessions say it.
      expect(sessionLabel(s("dev", { hero: "JAMES" }), false, null)).not.toContain("terminal");
      expect(sessionLabel(s("dev", { hero: "JAMES", launchedBy: null }), false, null)).not.toContain("terminal");
    },
  }));

});

describe("hydrateCurrentPeer", () => {
  const peer = (name: string, extra: Partial<PeerSummary> = {}): PeerSummary => ({
    name,
    sessionId: `id-${name}`,
    cwd: CWD,
    status: "idle",
    ...extra,
  });

  it("overlays the live status and wait reason onto the current entry only, and drops it once offline", () => inTurn({
    "overlays the live status onto the current entry while peers still say idle": () => {
      const peers = [peer("alpha"), peer("beta")];
      const next = hydrateCurrentPeer(peers, { sessionId: "id-alpha", name: "alpha", status: "busy", online: true });
      expect(next?.map((p) => p.status)).toEqual(["busy", "idle"]);
      // The stale peers array itself is never mutated.
      expect(peers[0]!.status).toBe("idle");
    },
    "matches by route name when the session id is not known yet": () => {
      const peers = [peer("alpha"), peer("beta")];
      const next = hydrateCurrentPeer(peers, { sessionId: null, name: "beta", status: "waiting", waitingFor: "approval", online: true });
      expect(next?.[1]).toMatchObject({ status: "waiting", waitingFor: "approval" });
    },
    "removes the current entry once it is offline; the others stay as they are": () => {
      const peers = [peer("alpha", { status: "busy" }), peer("beta", { status: "busy" })];
      const next = hydrateCurrentPeer(peers, { sessionId: "id-alpha", name: "alpha", status: "idle", online: false });
      expect(next).toEqual([peer("beta", { status: "busy" })]);
      expect(peers).toHaveLength(2);
    },
    "keeps waitingFor only while the status is waiting": () => {
      const peers = [peer("alpha", { status: "waiting", waitingFor: "approval" })];
      const busy = hydrateCurrentPeer(peers, { sessionId: "id-alpha", name: "alpha", status: "busy", waitingFor: "approval" });
      expect(busy?.[0]?.waitingFor).toBeUndefined();
    },
    "drops the peer's question once the live status has moved on": () => {
      const peers = [peer("alpha", { status: "idle", asksUser: "Which one?" })];
      const live = (status: string) => hydrateCurrentPeer(peers, { sessionId: "id-alpha", name: "alpha", status })?.[0]?.asksUser;
      expect(live("busy")).toBeUndefined();
      expect(live("idle")).toBe("Which one?");
    },
  }));

  it("keeps array identity when nothing changed", () => inTurn({
    "keeps array identity when nothing changed (no re-render churn)": () => {
      const peers = [peer("alpha", { status: "busy" })];
      expect(hydrateCurrentPeer(peers, { sessionId: "id-alpha", name: "alpha", status: "busy", online: true })).toBe(peers);
    },
    "keeps array identity when the current session is not in the list": () => {
      const peers = [peer("alpha")];
      expect(hydrateCurrentPeer(peers, { sessionId: "id-elsewhere", name: "elsewhere", status: "busy" })).toBe(peers);
      expect(hydrateCurrentPeer(null, { sessionId: "id-alpha", status: "busy" })).toBeNull();
    },
  }));

});

describe("openTerminalHref / needsOwnTerminal", () => {
  it("a terminal link only for a needs-you session with a pty job; without one it says where to answer", () => inTurn({
    "links a needs-you session that runs in a pty job to its web terminal": () => {
      expect(openTerminalHref(s("a", { status: "waiting", ptyJobId: "pty-1-42" }))).toBe("/my/terminal/pty-1-42");
    },
    "counts a question the session asked as needing you": () => {
      const asked = s("q", { status: "idle", asksUser: "Should I ship it?", ptyJobId: "pty-1-7" });
      expect(needsYou(asked)).toBe(true);
      expect(openTerminalHref(asked)).toBe("/my/terminal/pty-1-7");
    },
    "offers nothing for a session that does not need you, even with a job": () => {
      for (const status of ["idle", "busy", "offline"]) {
        expect(openTerminalHref(s("b", { status, ptyJobId: "pty-1-1" }))).toBeNull();
        expect(needsOwnTerminal(s("b", { status, ptyJobId: "pty-1-1" }))).toBe(false);
      }
    },
    "a needs-you session with no pty job gets no link, and says where to answer": () => {
      for (const ptyJobId of [null, undefined, ""]) {
        const w = s("c", { status: "waiting", ptyJobId });
        expect(openTerminalHref(w)).toBeNull();
        expect(needsOwnTerminal(w)).toBe(true);
      }
      expect(NO_TERMINAL_TITLE).toBe("Started outside use-code-cli, answer in its own terminal");
    },
  }));

});
