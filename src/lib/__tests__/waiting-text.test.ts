import { describe, expect, it } from "bun:test";
import {
  classifyWaiting,
  isWaitStale,
  shortReason,
  STALE_MARKER,
  waitingFull,
  waitingSummary,
  WAITING_STALE_MS,
} from "../waiting-text";

/** reason -> [label, kind, approvable], the table every surface renders. */
const TABLE: [string, string, string, boolean][] = [
  ["permission prompt", "Waiting for approval in the terminal", "permission", true],
  ["Permission requested", "Waiting for approval in the terminal", "permission", true],
  ["input needed", "Waiting for your input in the terminal", "input", false],
  ["dialog open", "Waiting on an open dialog in the terminal", "dialog", false],
  ["worker request", "Waiting on a worker request", "worker", false],
  ["sandbox request", "Waiting on a sandbox request", "sandbox", false],
  ["goal proposal", "Waiting for you to approve a goal", "goal", false],
];

describe("classifyWaiting", () => {
  it("maps every known reason to its wording, kind and approvability", () => {
    for (const [reason, label, kind, approvable] of TABLE) {
      const w = classifyWaiting({ status: "waiting", waitingFor: reason });
      expect([reason, w.label, w.kind, w.approvable]).toEqual([reason, label, kind, approvable]);
      expect(w.raw).toBe(reason);
    }
  });

  it("keeps the words a known phrase does not already carry (the command, the question)", () => {
    const prompt = classifyWaiting({ status: "waiting", waitingFor: "permission prompt for Bash to run: rm -rf /tmp/x" });
    expect([prompt.kind, prompt.approvable]).toEqual(["permission", true]);
    expect(waitingSummary(prompt)).toBe("Waiting for approval in the terminal · permission prompt for Bash to run: rm -rf /tmp/x");
    const input = classifyWaiting({ status: "waiting", waitingFor: "input needed: pick a branch" });
    expect(input.kind).toBe("input");
    expect(waitingSummary(input)).toBe("Waiting for your input in the terminal · input needed: pick a branch");
    // A bare known phrase adds nothing, so the label stands alone.
    expect(classifyWaiting({ status: "waiting", waitingFor: "input needed" }).detail).toBe("");
    expect(classifyWaiting({ status: "waiting", waitingFor: "permission prompt" }).detail).toBe("");
  });

  it("reads a goal proposal, bare or with detail, as its own never-approvable kind", () => {
    const bare = classifyWaiting({ status: "waiting", waitingFor: "goal proposal" });
    expect([bare.kind, bare.label, bare.detail, bare.approvable]).toEqual(["goal", "Waiting for you to approve a goal", "", false]);
    expect(waitingSummary(bare)).toBe("Waiting for you to approve a goal");
    const detailed = classifyWaiting({ status: "waiting", waitingFor: "goal proposal: ship the release notes" });
    expect([detailed.kind, detailed.approvable]).toEqual(["goal", false]);
    expect(waitingSummary(detailed)).toBe("Waiting for you to approve a goal · goal proposal: ship the release notes");
  });

  it("does not read a string that only starts with the goal words as a goal proposal", () => {
    for (const reason of ["goal proposals", "goal proposalist", "goal"]) {
      expect(classifyWaiting({ status: "waiting", waitingFor: reason }).kind).toBe("other");
    }
  });

  it("does not match a reason that merely starts like a known phrase", () => {
    expect(classifyWaiting({ status: "waiting", waitingFor: "input neededness" }).kind).toBe("other");
  });

  it("falls back to the generic label and keeps an unknown reason's own words", () => {
    const w = classifyWaiting({ status: "waiting", waitingFor: "AskUserQuestion" });
    expect([w.kind, w.label, w.raw, w.approvable]).toEqual(["other", "Waiting for you", "AskUserQuestion", false]);
    expect(waitingSummary(w)).toBe("Waiting for you · AskUserQuestion");
    expect(waitingFull(w)).toBe("Waiting for you · AskUserQuestion");
  });

  it("reads a waiting session with no reason at all as generic", () => {
    const w = classifyWaiting({ status: "waiting", waitingFor: null });
    expect([w.kind, w.raw, w.approvable]).toEqual(["other", "", false]);
    expect(waitingSummary(w)).toBe("Waiting for you");
  });

  it("ignores case, padding and trailing punctuation in the session file's wording", () => {
    for (const written of ["Input needed", "  input   needed  ", "input needed."]) {
      expect(classifyWaiting({ status: "waiting", waitingFor: written }).kind).toBe("input");
    }
  });

  it("fails closed: only a waiting permission prompt is approvable", () => {
    const approvable = (s: { status?: string | null; waitingFor?: string | null }) => classifyWaiting(s).approvable;
    expect([
      approvable({ status: "waiting", waitingFor: "permission prompt" }),
      approvable({ status: "waiting", waitingFor: "dialog open" }),
      approvable({ status: "waiting", waitingFor: "input needed" }),
      approvable({ status: "waiting", waitingFor: "sandbox request" }),
      approvable({ status: "waiting", waitingFor: "worker request" }),
      approvable({ status: "waiting", waitingFor: "goal proposal" }),
      approvable({ status: "waiting", waitingFor: "something brand new" }),
      // Not waiting any more: the reason may be left over from an earlier state.
      approvable({ status: "busy", waitingFor: "permission prompt" }),
      approvable({ status: "idle", waitingFor: "permission prompt" }),
    ]).toEqual([true, false, false, false, false, false, false, false, false]);
  });

  it("still labels a reason whose session has moved on, without making it approvable", () => {
    const w = classifyWaiting({ status: "busy", waitingFor: "permission prompt" });
    expect([w.kind, w.label, w.approvable]).toEqual(["permission", "Waiting for approval in the terminal", false]);
  });
});

describe("waiting freshness", () => {
  const now = 1_700_000_000_000;

  it("marks a reason older than the threshold and leaves a fresh one alone", () => {
    expect(isWaitStale(now - WAITING_STALE_MS - 1, now)).toBe(true);
    expect(isWaitStale(now - WAITING_STALE_MS, now)).toBe(false);
    expect(isWaitStale(now - 1000, now)).toBe(false);
  });

  it("marks nothing when the clock or the timestamp is unknown (SSR, bad data)", () => {
    expect(isWaitStale(now - WAITING_STALE_MS - 1, null)).toBe(false);
    expect(isWaitStale(undefined, now)).toBe(false);
    expect(isWaitStale("not a date", now)).toBe(false);
    expect(isWaitStale(Number.NaN, now)).toBe(false);
  });

  it("prefers statusUpdatedAt, the stamp of the last status change, over updatedAt", () => {
    const old = now - WAITING_STALE_MS - 1000;
    // A session file rewritten for some other reason must not make an old reason look fresh.
    expect(classifyWaiting({ status: "waiting", waitingFor: "input needed", statusUpdatedAt: old, updatedAt: now, now }).stale).toBe(true);
    // And a fresh status change is not stale just because updatedAt lags.
    expect(classifyWaiting({ status: "waiting", waitingFor: "input needed", statusUpdatedAt: now, updatedAt: old, now }).stale).toBe(false);
    // Builds without the field fall back to updatedAt.
    expect(classifyWaiting({ status: "waiting", waitingFor: "input needed", updatedAt: old, now }).stale).toBe(true);
  });

  it("accepts epoch ms and ISO timestamps alike", () => {
    const old = new Date(now - WAITING_STALE_MS - 60_000);
    expect(isWaitStale(old.getTime(), now)).toBe(true);
    expect(isWaitStale(old.toISOString(), now)).toBe(true);
  });

  it("appends the marker to the reason instead of dropping it", () => {
    const stale = classifyWaiting({ status: "waiting", waitingFor: "permission prompt", updatedAt: now - WAITING_STALE_MS - 1, now });
    expect(stale.stale).toBe(true);
    expect(waitingSummary(stale)).toBe(`Waiting for approval in the terminal ${STALE_MARKER}`);
    expect(waitingFull(stale)).toBe(`Waiting for approval in the terminal · permission prompt ${STALE_MARKER}`);
    const fresh = classifyWaiting({ status: "waiting", waitingFor: "permission prompt", updatedAt: now - 1000, now });
    expect(waitingSummary(fresh)).toBe("Waiting for approval in the terminal");
  });
});

describe("wording helpers", () => {
  it("summary truncates an unknown reason; full text never is", () => {
    const long = "x".repeat(200);
    const w = classifyWaiting({ status: "waiting", waitingFor: long });
    expect(waitingSummary(w).length).toBeLessThan(long.length);
    expect(waitingSummary(w).endsWith("…")).toBe(true);
    expect(waitingFull(w)).toBe(`Waiting for you · ${long}`);
  });

  it("does not repeat a known reason that already reads as its label", () => {
    const w = classifyWaiting({ status: "waiting", waitingFor: "Waiting for you" });
    expect(waitingFull(w)).toBe("Waiting for you");
  });

  it("shortReason collapses whitespace and ellipsises past the budget", () => {
    expect(shortReason("  a   b  ")).toBe("a b");
    expect(shortReason("abcdef", 4)).toBe("abc…");
    expect(shortReason(null)).toBe("");
  });
});
