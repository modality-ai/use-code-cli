import { describe, expect, it } from "bun:test";
import {
  classifyWaiting,
  isWaitStale,
  needsYou,
  shortReason,
  STALE_MARKER,
  waitingFull,
  waitingSummary,
  WAITING_STALE_MS,
} from "../waiting-text";
import { inTurn } from "../../__tests__/named-cases";

/** reason -> [label, kind], the table every surface renders. */
const TABLE: [string, string, string][] = [
  ["permission prompt", "Waiting for approval in the terminal", "permission"],
  ["Permission requested", "Waiting for approval in the terminal", "permission"],
  ["input needed", "Waiting for your input in the terminal", "input"],
  ["dialog open", "Waiting on an open dialog in the terminal", "dialog"],
  ["worker request", "Waiting on a worker request", "worker"],
  ["sandbox request", "Waiting on a sandbox request", "sandbox"],
  ["goal proposal", "Waiting for you to approve a goal", "goal"],
];

describe("classifyWaiting", () => {
  it("a known reason has its kind and wording, and keeps its own details", () => inTurn({
    "maps every known reason to its wording and kind": () => {
      for (const [reason, label, kind] of TABLE) {
        const w = classifyWaiting({ status: "waiting", waitingFor: reason });
        expect([reason, w.label, w.kind]).toEqual([reason, label, kind]);
        expect(w.raw).toBe(reason);
      }
    },
    "keeps the words a known phrase does not already carry (the command, the question)": () => {
      const prompt = classifyWaiting({ status: "waiting", waitingFor: "permission prompt for Bash to run: rm -rf /tmp/x" });
      expect(prompt.kind).toBe("permission");
      expect(waitingSummary(prompt)).toBe("Waiting for approval in the terminal · permission prompt for Bash to run: rm -rf /tmp/x");
      const input = classifyWaiting({ status: "waiting", waitingFor: "input needed: pick a branch" });
      expect(input.kind).toBe("input");
      expect(waitingSummary(input)).toBe("Waiting for your input in the terminal · input needed: pick a branch");
      // A bare known phrase adds nothing, so the label stands alone.
      expect(classifyWaiting({ status: "waiting", waitingFor: "input needed" }).detail).toBe("");
      expect(classifyWaiting({ status: "waiting", waitingFor: "permission prompt" }).detail).toBe("");
    },
    "reads a goal proposal, bare or with detail, as its own kind": () => {
      const bare = classifyWaiting({ status: "waiting", waitingFor: "goal proposal" });
      expect([bare.kind, bare.label, bare.detail]).toEqual(["goal", "Waiting for you to approve a goal", ""]);
      expect(waitingSummary(bare)).toBe("Waiting for you to approve a goal");
      const detailed = classifyWaiting({ status: "waiting", waitingFor: "goal proposal: ship the release notes" });
      expect(detailed.kind).toBe("goal");
      expect(waitingSummary(detailed)).toBe("Waiting for you to approve a goal · goal proposal: ship the release notes");
    },
    "ignores case, padding and trailing punctuation in the session file's wording": () => {
      for (const written of ["Input needed", "  input   needed  ", "input needed."]) {
        expect(classifyWaiting({ status: "waiting", waitingFor: written }).kind).toBe("input");
      }
    },
    "still labels a reason whose session has moved on": () => {
      const w = classifyWaiting({ status: "busy", waitingFor: "permission prompt" });
      expect([w.kind, w.label]).toEqual(["permission", "Waiting for approval in the terminal"]);
    },
  }));

  it("anything else is generic and keeps its own words", () => inTurn({
    "does not read a string that only starts with the goal words as a goal proposal": () => {
      for (const reason of ["goal proposals", "goal proposalist", "goal"]) {
        expect(classifyWaiting({ status: "waiting", waitingFor: reason }).kind).toBe("other");
      }
    },
    "does not match a reason that merely starts like a known phrase": () => {
      expect(classifyWaiting({ status: "waiting", waitingFor: "input neededness" }).kind).toBe("other");
    },
    "falls back to the generic label and keeps an unknown reason's own words": () => {
      const w = classifyWaiting({ status: "waiting", waitingFor: "AskUserQuestion" });
      expect([w.kind, w.label, w.raw]).toEqual(["other", "Waiting for you", "AskUserQuestion"]);
      expect(waitingSummary(w)).toBe("Waiting for you · AskUserQuestion");
      expect(waitingFull(w)).toBe("Waiting for you · AskUserQuestion");
    },
    "reads a waiting session with no reason at all as generic": () => {
      const w = classifyWaiting({ status: "waiting", waitingFor: null });
      expect([w.kind, w.raw]).toEqual(["other", ""]);
      expect(waitingSummary(w)).toBe("Waiting for you");
    },
  }));
});

describe("needsYou", () => {
  it("is any real wait, or an idle session that asked a question", () => {
    expect([
      needsYou({ status: "waiting" }),
      needsYou({ status: "waiting", asksUser: "Which one?" }),
      needsYou({ status: "idle", asksUser: "Which one?" }),
      needsYou({ status: "idle", asksUser: "   " }),
      needsYou({ status: "idle" }),
      // Busy means the question was answered; a leftover reason does not count.
      needsYou({ status: "busy", asksUser: "Which one?" }),
      needsYou({ status: null }),
    ]).toEqual([true, true, true, false, false, false, false]);
  });
});

describe("waiting freshness", () => {
  const now = 1_700_000_000_000;

  it("a reason is marked stale from the last status change, when the clock is known", () => inTurn({
    "marks a reason older than the threshold and leaves a fresh one alone": () => {
      expect(isWaitStale(now - WAITING_STALE_MS - 1, now)).toBe(true);
      expect(isWaitStale(now - WAITING_STALE_MS, now)).toBe(false);
      expect(isWaitStale(now - 1000, now)).toBe(false);
    },
    "marks nothing when the clock or the timestamp is unknown (SSR, bad data)": () => {
      expect(isWaitStale(now - WAITING_STALE_MS - 1, null)).toBe(false);
      expect(isWaitStale(undefined, now)).toBe(false);
      expect(isWaitStale("not a date", now)).toBe(false);
      expect(isWaitStale(Number.NaN, now)).toBe(false);
    },
    "prefers statusUpdatedAt, the stamp of the last status change, over updatedAt": () => {
      const old = now - WAITING_STALE_MS - 1000;
      // A session file rewritten for some other reason must not make an old reason look fresh.
      expect(classifyWaiting({ status: "waiting", waitingFor: "input needed", statusUpdatedAt: old, updatedAt: now, now }).stale).toBe(true);
      // And a fresh status change is not stale just because updatedAt lags.
      expect(classifyWaiting({ status: "waiting", waitingFor: "input needed", statusUpdatedAt: now, updatedAt: old, now }).stale).toBe(false);
      // Builds without the field fall back to updatedAt.
      expect(classifyWaiting({ status: "waiting", waitingFor: "input needed", updatedAt: old, now }).stale).toBe(true);
    },
    "accepts epoch ms and ISO timestamps alike": () => {
      const old = new Date(now - WAITING_STALE_MS - 60_000);
      expect(isWaitStale(old.getTime(), now)).toBe(true);
      expect(isWaitStale(old.toISOString(), now)).toBe(true);
    },
    "appends the marker to the reason instead of dropping it": () => {
      const stale = classifyWaiting({ status: "waiting", waitingFor: "permission prompt", updatedAt: now - WAITING_STALE_MS - 1, now });
      expect(stale.stale).toBe(true);
      expect(waitingSummary(stale)).toBe(`Waiting for approval in the terminal ${STALE_MARKER}`);
      expect(waitingFull(stale)).toBe(`Waiting for approval in the terminal · permission prompt ${STALE_MARKER}`);
      const fresh = classifyWaiting({ status: "waiting", waitingFor: "permission prompt", updatedAt: now - 1000, now });
      expect(waitingSummary(fresh)).toBe("Waiting for approval in the terminal");
    },
  }));
});

describe("wording helpers", () => {
  it("the short texts: truncated, collapsed, nothing said twice", () => inTurn({
    "summary truncates an unknown reason; full text never is": () => {
      const long = "x".repeat(200);
      const w = classifyWaiting({ status: "waiting", waitingFor: long });
      expect(waitingSummary(w).length).toBeLessThan(long.length);
      expect(waitingSummary(w).endsWith("…")).toBe(true);
      expect(waitingFull(w)).toBe(`Waiting for you · ${long}`);
    },
    "does not repeat a known reason that already reads as its label": () => {
      const w = classifyWaiting({ status: "waiting", waitingFor: "Waiting for you" });
      expect(waitingFull(w)).toBe("Waiting for you");
    },
    "shortReason collapses whitespace and ellipsises past the budget": () => {
      expect(shortReason("  a   b  ")).toBe("a b");
      expect(shortReason("abcdef", 4)).toBe("abc…");
      expect(shortReason(null)).toBe("");
    },
  }));
});
