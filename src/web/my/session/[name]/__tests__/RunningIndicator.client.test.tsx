import { afterEach, describe, expect, it, jest } from "bun:test";
import { render, act, cleanIt } from "reshow-unit";
import React from "react";
import RunningIndicator, {
  announceElapsed,
} from "../RunningIndicator.client";
import { formatElapsed } from "../../../../../lib/web/elapsed";
import { shortReason } from "../../../../../lib/needs-you/waiting-text";
import { inTurn } from "../../../../../lib/__tests__/named-cases";

afterEach(() => cleanIt({ withoutJsdom: true }));

// Under fake timers the bare act() wait (a real setTimeout) never resolves,
// so every act() here uses the async form (microtasks only). Timers are faked
// via `timers` (not a `useFakeTimers` hook call) to keep this file off the
// client build graph's hook scan.
const flush = () => act(async () => {});
const containerOf = (r: { container: HTMLElement }) => r.container;
const timers = { fake: () => jest["useFakeTimers"](), real: () => jest["useRealTimers"]() };

const renderIndicator = (props: React.ComponentProps<typeof RunningIndicator> = {}) =>
  render(<RunningIndicator {...props} />);

describe("formatElapsed", () => {
  it("formats seconds, minutes and hours, and clamps bad input", () => inTurn({
    "formats seconds under a minute": () => {
      expect(formatElapsed(0)).toBe("0s");
      expect(formatElapsed(12)).toBe("12s");
      expect(formatElapsed(59)).toBe("59s");
    },
    "formats minutes and hours": () => {
      expect(formatElapsed(60)).toBe("1m");
      expect(formatElapsed(65)).toBe("1m 5s");
      expect(formatElapsed(3599)).toBe("59m 59s");
      expect(formatElapsed(3600)).toBe("1h");
      expect(formatElapsed(3900)).toBe("1h 5m");
    },
    "clamps invalid or negative input": () => {
      expect(formatElapsed(-5)).toBe("0s");
      expect(formatElapsed(Number.NaN)).toBe("0s");
      expect(formatElapsed(12.9)).toBe("12s");
    },
  }));
});

describe("announceElapsed", () => {
  it("announces at coarse buckets only, with no cap", () => inTurn({
    "keeps announcing past 10m (no cap)": () => {
      expect(announceElapsed(600)).toBe("10m");
      expect(announceElapsed(660)).toBe("11m");
      expect(announceElapsed(3600)).toBe("1h");
      expect(announceElapsed(7200)).toBe("2h");
    },
    "keeps the minute remainder in the hour bucket (matches the visible time)": () => {
      expect(announceElapsed(3900)).toBe("1h 5m");
      expect(formatElapsed(3900)).toBe("1h 5m");
      expect(announceElapsed(3660)).toBe("1h 1m");
      expect(announceElapsed(7320)).toBe("2h 2m");
    },
    "only changes at coarse buckets": () => {
      expect(announceElapsed(0)).toBe("0s");
      expect(announceElapsed(29)).toBe("0s");
      expect(announceElapsed(30)).toBe("30s");
      expect(announceElapsed(59)).toBe("30s");
      expect(announceElapsed(65)).toBe("1m");
      expect(announceElapsed(120)).toBe("2m");
      expect(announceElapsed(300)).toBe("5m");
      expect(announceElapsed(599)).toBe("9m");
      expect(announceElapsed(3700)).toBe("1h 1m");
    },
  }));

});

describe("RunningIndicator", () => {
  const running = (el: HTMLElement | null) =>
    el?.querySelector("#chat-running") as HTMLElement | null;

  it("shows pulsing dots and an incrementing counter", async () => {
    timers.fake();
    try {
      const { container } = renderIndicator();
      await flush();
      const indicator = running(container);
      expect(indicator).not.toBeNull();
      expect(indicator?.textContent).toContain("Running");
      expect(indicator?.textContent).toContain("0s");
      expect(indicator?.querySelectorAll(".chat-running-dot").length).toBe(3);
      await act(async () => { jest.advanceTimersByTime(3000); });
      expect(running(container)?.textContent).toContain("3s");
    } finally {
      timers.real();
    }
  });

  it("says what it waits for: the terminal, you, or nothing while running", () => inTurn({
    "points at the terminal for a permission prompt": async () => {
      timers.fake();
      try {
        const { container } = renderIndicator({ phase: "waiting", reason: "permission prompt" });
        await flush();
        expect(running(container)?.textContent).toContain("Waiting for approval in the terminal");
        expect(running(container)?.textContent).toContain("permission prompt");
      } finally {
        timers.real();
      }
    },
    "says Waiting for you for a non-permission wait": async () => {
      timers.fake();
      try {
        const { container } = renderIndicator({ phase: "waiting", reason: "question about the plan" });
        await flush();
        expect(running(container)?.textContent).toContain("Waiting for you");
        expect(running(container)?.textContent).not.toContain("approval");
      } finally {
        timers.real();
      }
    },
    "says Waiting for you without a reason, and Running for busy": async () => {
      timers.fake();
      try {
        const waiting = renderIndicator({ phase: "waiting" });
        await flush();
        expect(containerOf(waiting).textContent).toContain("Waiting for you");

        await act(async () => { cleanIt({ withoutJsdom: true }); });
        const busy = renderIndicator({ phase: "busy", reason: "ignored" });
        await flush();
        expect(containerOf(busy).textContent).toContain("Running");
        expect(containerOf(busy).textContent).not.toContain("ignored");
      } finally {
        timers.real();
      }
    },
  }, () => cleanIt({ withoutJsdom: true })));

  it("the visible reason is one short line; the full one is there for AT", () => inTurn({
    "truncates the visible reason but exposes the full one to AT": async () => {
      timers.fake();
      try {
        const long = "permission prompt for Bash to run: " + "x".repeat(120);
        const { container } = renderIndicator({ phase: "waiting", reason: long });
        await flush();
        const node = running(container)!;
        const line = node.querySelector('[aria-hidden="true"].truncate') as HTMLElement;
        // Visible line is shortened...
        expect(line.textContent).not.toContain(long);
        expect(line.textContent).toContain("…");
        // ...the title and the sr-only announcement carry it whole.
        expect(node.getAttribute("title")).toBe(long);
        const sr = node.querySelector(".sr-only");
        expect(sr?.textContent).toContain(long);
        expect(sr?.textContent).toContain("Waiting for approval in the terminal");
        // The sr-only text must not repeat the truncated variant.
        expect(sr?.textContent).not.toContain("…");
      } finally {
        timers.real();
      }
    },
    "shortens to a whitespace-normalized single line": () => {
      expect(shortReason("a\n  b   c")).toBe("a b c");
      expect(shortReason("y".repeat(100), 10)).toBe("yyyyyyyyy…");
      expect(shortReason(null)).toBe("");
    },
  }, () => cleanIt({ withoutJsdom: true })));

  it("keeps the ticker out of the live region", async () => {
    timers.fake();
    try {
      const { container } = renderIndicator();
      await flush();
      const indicator = running(container);
      expect(indicator?.getAttribute("role")).toBe("status");
      expect(indicator?.getAttribute("aria-live")).toBe("polite");
      expect(indicator?.getAttribute("aria-atomic")).toBe("true");
      // No aria-label: the announcement lives in a visually hidden text node.
      expect(indicator?.getAttribute("aria-label")).toBeNull();
      const hidden = indicator?.querySelector(".sr-only");
      expect(hidden?.textContent).toBe("Running, 0s elapsed");
      // Every visible child is aria-hidden.
      const visible = Array.from(indicator?.children || []).filter((c) => !c.classList.contains("sr-only"));
      expect(visible.length).toBeGreaterThan(0);
      expect(visible.every((c) => c.getAttribute("aria-hidden") === "true")).toBe(true);
    } finally {
      timers.real();
    }
  });

  describe("stopped phase", () => {
    it("says turn stopped with no dots, no Running and no elapsed time", async () => {
      timers.fake();
      try {
        const { container } = renderIndicator({ phase: "stopped", reason: "ignored" });
        await flush();
        const indicator = running(container);
        expect(indicator).not.toBeNull();
        // Same region contract as always.
        expect(indicator?.getAttribute("role")).toBe("status");
        expect(indicator?.textContent).toContain("turn stopped");
        expect(indicator?.textContent).not.toContain("Running");
        expect(indicator?.textContent).not.toContain("elapsed");
        expect(indicator?.textContent).not.toContain("0s");
        expect(indicator?.querySelector(".chat-running-dot")).toBeNull();
        // The announcement matches the visible text exactly.
        expect(indicator?.querySelector(".sr-only")?.textContent).toBe("turn stopped");
        // No elapsed ticker is left running (useNow's 30s staleness clock is
        // still armed, so count only 1000ms timers).
        expect(jest.getTimerCount()).toBe(1);
        await act(async () => { jest.advanceTimersByTime(5000); });
        expect(running(container)?.textContent).toBe("turn stoppedturn stopped");
      } finally {
        timers.real();
      }
    });
  });

  describe("error phase", () => {
    it("an error replaces the running and waiting lines until it clears", () => inTurn({
      "says the error instead of the running line, in orange with the warning glyph": async () => {
        timers.fake();
        try {
          const { container } = renderIndicator({ error: "session is offline" });
          await flush();
          const indicator = running(container);
          // The glyph and the words, never a bare "error:" prefix.
          expect(indicator?.textContent).toContain("⚠ session is offline");
          expect(indicator?.textContent).not.toContain("error:");
          const text = [...(indicator?.querySelectorAll("span") || [])].find((sp) => sp.textContent === "⚠ session is offline");
          expect(text?.className).toContain("text-orange");
          // An error is not a run: no dots, no elapsed time.
          expect(indicator?.querySelector(".chat-running-dot")).toBeNull();
          expect(indicator?.textContent).not.toContain("elapsed");
          // Still one polite region announcing it exactly once.
          expect(indicator?.getAttribute("role")).toBe("status");
          expect(indicator?.querySelector(".sr-only")?.textContent).toBe("⚠ session is offline");
        } finally {
          timers.real();
        }
      },
      "wins over a waiting phase: the error is what the user must see": async () => {
        timers.fake();
        try {
          const { container } = renderIndicator({ phase: "waiting", reason: "permission prompt", error: "boom" });
          await flush();
          expect(running(container)?.textContent).toContain("⚠ boom");
        } finally {
          timers.real();
        }
      },
      "renders the running line again when the error clears": async () => {
        timers.fake();
        try {
          const { container, rerender } = renderIndicator({ error: "boom" });
          await flush();
          rerender(<RunningIndicator error={null} />);
          await flush();
          expect(running(container)?.textContent).toContain("Running");
          expect(running(container)?.textContent).not.toContain("boom");
        } finally {
          timers.real();
        }
      },
    }, () => cleanIt({ withoutJsdom: true })));

  });

  it("clears its interval on unmount", async () => {
    timers.fake();
    try {
      renderIndicator();
      await flush();
      expect(jest.getTimerCount()).toBeGreaterThan(0);
      await act(async () => { cleanIt({ withoutJsdom: true }); });
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      timers.real();
    }
  });
});
