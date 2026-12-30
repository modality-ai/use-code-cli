import { afterEach, beforeEach, describe, expect, it, jest } from "bun:test";
import { act, render, cleanIt } from "reshow-unit";
import React from "react";
import type { ShellInfo } from "../../../../../lib/shells";
import { named } from "../../../../../lib/__tests__/named-cases";
import { classifyWaiting } from "../../../../../lib/needs-you/waiting-text";
import ShellStatus from "../ShellStatus.client";

/** When the status becomes a button, and what it says. The clock is ours. */
const START = 1_800_000_000_000;
let shells: ShellInfo[] | null = null;
let props: Partial<React.ComponentProps<typeof ShellStatus>> = {};
let root: ReturnType<typeof render>;

const shell = (id: string, over: Partial<ShellInfo> = {}): ShellInfo => ({
  id, command: `run ${id}`, background: false, startedAt: START, state: "running", readable: true, ...over,
});
const view = () => (
  <ShellStatus text="💻 busy · 🟢 online" status="busy" waiting={null} live shells={shells} ask={() => ({ name: "s" })} cwd="/repo" open={false} onOpenChange={() => {}} {...props} />
);
const push = (next: ShellInfo[] | null, more: typeof props = props) => {
  shells = next;
  props = more;
  return act(() => root.rerender(view()));
};
/** In steps, as the browser does: a timer may start the next one. */
const pass = async (ms: number) => {
  for (let left = ms; left > 0; left -= 100) await act(() => { jest.advanceTimersByTime(Math.min(100, left)); });
};
const button = () => document.querySelector<HTMLButtonElement>("#session-shells");
const said = () => button()?.getAttribute("aria-label") ?? null;
const text = () => button()?.textContent ?? null;
const open = async (first: ShellInfo[] | null, more: typeof props = {}) => {
  shells = first;
  props = more;
  root = render(view());
  await act();
};

beforeEach(() => {
  // Not called by its name: the client build takes that for a React hook.
  jest["useFakeTimers"]();
  jest.setSystemTime(START);
});
afterEach(() => {
  cleanIt({ withoutJsdom: true });
  jest["useRealTimers"]();
});

describe("the status button", () => {
  it("shows a shell that has run for a second, and never a shorter one", async () => {
    await open([]);
    await push([shell("a")]);
    await pass(900);
    expect(button()).toBeNull();
    await pass(200);
    expect([said(), text()]).toEqual(["1 shell running. Show details", "💻1 shell1s· 🟢 online▴"]);
    await pass(64_000);
    expect(text()).toContain("1m 5s");
    cleanIt({ withoutJsdom: true });

    jest.setSystemTime(START);
    await open([]);
    await push([shell("short")]);
    await pass(600);
    await push([shell("short", { state: "finished", endedAt: START + 600 })]);
    await pass(1_000);
    expect(button()).toBeNull();
  });

  it("a page clock behind the server's does not hide a shell for longer", async () => {
    await open([]);
    await push([shell("a", { startedAt: START + 60_000 })]);
    await pass(1_100);
    expect(said()).toBe("1 shell running. Show details");
  });

  it("names the count and the news, and a time only for one", async () => {
    const old = { startedAt: START - 250_000 };
    const waiting = classifyWaiting({ status: "waiting", waitingFor: "permission prompt", now: START });
    const cases: Record<string, [ShellInfo[], typeof props, string, RegExp]> = {
      one: [[shell("a", old)], {}, "1 shell running. Show details", /^💻1 shell4m 10s· 🟢 online▴$/],
      several: [[shell("a", old), shell("b", { ...old, background: true })], {}, "2 shells running. Show details", /^💻2 shells· 🟢 online▴$/],
      idle: [[shell("a", { ...old, background: true })], { status: "idle" }, "Session idle. 1 shell running. Show details", /^💤idle ·1 shell4m 10s/],
      waiting: [[shell("a", { ...old, background: true })], { status: "waiting", waiting }, "Session waiting: ", /^✋waiting — .+ ·1 shell· 🟢/],
    };
    for (const [name, [list, more, label, words]] of Object.entries(cases)) await named(name, async () => {
      await open(list, more);
      expect(said()).toStartWith(label);
      expect(text()).toMatch(words);
      // The live region keeps today's words, and no ticking time.
      expect(document.querySelector("#session-state")!.textContent).toBe("💻 busy · 🟢 online");
      expect(document.querySelector("#session-state")!.contains(button())).toBe(false);
      cleanIt({ withoutJsdom: true });
    });
  });

  it("says for five seconds how the last one ended", async () => {
    const cases: Record<string, [ShellInfo["state"], string, string]> = {
      finished: ["finished", "Shell finished. Show details", "✓ done"],
      failed: ["failed", "Shell failed. Show details", "✕ failed"],
      stopped: ["stopped", "Shell stopped. Show details", "stopped"],
    };
    for (const [name, [state, label, sign]] of Object.entries(cases)) await named(name, async () => {
      jest.setSystemTime(START + 9_000);
      const both = [shell("a"), shell("b")];
      await open(both);
      await push([{ ...both[0]!, state: "finished", endedAt: START + 9_000 }, both[1]!]);
      expect(said()).toBe("1 shell running. Show details");
      await push([{ ...both[1]!, state, endedAt: START + 9_000 }]);
      expect(said()).toBe(label);
      expect(text()).toContain(sign);
      await pass(4_800);
      // The server drops it from its list in the meantime.
      await push([]);
      expect(said()).toBe(label);
      await pass(300);
      expect(button()).toBeNull();
      cleanIt({ withoutJsdom: true });
    });
  });

  it("a new shell replaces the ended one; one that ended before the page opened is no news", async () => {
    const done = shell("a", { startedAt: START - 9_000, state: "finished", endedAt: START });
    await open([{ ...done, state: "running" }]);
    await push([done]);
    await push([done, shell("b", { startedAt: START - 2_000 })]);
    expect(said()).toBe("1 shell running. Show details");
    cleanIt({ withoutJsdom: true });
    await open([{ ...done, endedAt: START - 7_000 }]);
    expect(button()).toBeNull();
  });

  it("the five seconds wait for the focus and for the overlay", async () => {
    const run = shell("a", { startedAt: START - 9_000 });
    const over = { ...run, state: "finished" as const, endedAt: START };
    await open([run]);
    await act(() => button()!.focus());
    await push([over]);
    await pass(9_000);
    expect(said()).toBe("Shell finished. Show details");
    await act(() => button()!.blur());
    await pass(4_900);
    expect(button()).not.toBeNull();
    await pass(200);
    expect(button()).toBeNull();
  });

  it("no data, offline or reconnecting: just the text, and a focus on the button is not lost", async () => {
    const run = [shell("a", { startedAt: START - 9_000 })];
    await open(null);
    expect(button()).toBeNull();
    expect(document.querySelector("#session-state")!.className).not.toContain("sr-only");
    await push(run);
    await act(() => button()!.focus());
    await push(run, { live: false });
    expect(button()).toBeNull();
    expect(document.activeElement?.id).toBe("session-state");
  });
});
