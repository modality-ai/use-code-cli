import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { act, render, cleanIt } from "reshow-unit";
import React from "react";
import type { ShellInfo, ShellOutputMessage } from "../../../../../lib/shells";
import { named } from "../../../../../lib/__tests__/named-cases";
import { until } from "../../../../../lib/__tests__/until";
import { isolateDom } from "../../../../../lib/testing/isolate-dom";
import { createSseTestSession } from "../../../__tests__/sse-test-stream";
import { forgetPeers } from "../project-sessions";
import SessionView from "../SessionView.client";
import { joinOutput, joinResult } from "../shell-output";

/** The shell overlay on the session page, over fake streams. */
const page = { success: true, data: { name: "peter", sessionId: "id-peter", process: "42@then", cwd: "/repo/app", entries: [], online: true, status: "busy", peers: [] } } as any;
const events = createSseTestSession();
const output = createSseTestSession();
const dom = isolateDom({ url: "http://localhost/" });
let restore: (() => void)[] = [];
let phone = false;
/** The next answers of the output route, before it streams again. */
let refusals: number[] = [];

const shell = (id: string, over: Partial<ShellInfo> = {}): ShellInfo => ({
  id, command: `run ${id}`, description: `Job ${id}`, background: false, startedAt: Date.now() - 65_000, state: "running", readable: true, ...over,
});
const find = (selector: string) => document.querySelector<HTMLElement>(selector);
const $ = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const box = () => $("[data-shell-output]");
const overlay = () => $("#shell-overlay");
const status = () => $<HTMLButtonElement>("#session-shells");
const said = () => $("[data-shell-announce]").textContent;
const tabs = () => Array.from(document.querySelectorAll<HTMLElement>("#shell-overlay [role=tab]"));
const tabNames = () => tabs().map((t) => t.getAttribute("aria-label"));
const chosen = () => tabs().find((t) => t.getAttribute("aria-selected") === "true")?.getAttribute("aria-label");
const buttonOf = (text: string) => Array.from(overlay().querySelectorAll("button")).find((b) => b.textContent!.includes(text));
const press = (key: string, init: KeyboardEventInit = {}) =>
  act(() => { document.activeElement!.dispatchEvent(new (window as any).KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init })); }, 10);
const push = (shells: ShellInfo[]) => act(() => events.current().push({ type: "shells", shells }), 10);
const send = (message: ShellOutputMessage) => act(() => output.current().push(message), 10);
const print = (text: string, more = {}) => send({ type: "output", text, cut: false, reset: false, ...more });
const scrollTo = (top: number) => act(() => { box().scrollTop = top; box().dispatchEvent(new (window as any).Event("scroll")); }, 10);
const lines = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => `line ${from + i}\n`).join("");
const END = (n: number) => n * 20 - 100;

/** A line is 20px high, the box 100px. */
function stubLayout() {
  const proto = window.HTMLElement.prototype;
  const tops = new WeakMap<object, number>();
  const stub = (key: string, get: (el: HTMLElement) => number, set?: (el: HTMLElement, value: number) => void) => {
    const old = Object.getOwnPropertyDescriptor(proto, key);
    Object.defineProperty(proto, key, {
      configurable: true,
      get() { return get(this); },
      ...(set && { set(value: number) { set(this, value); } }),
    });
    restore.push(() => (old ? Object.defineProperty(proto, key, old) : delete (proto as any)[key]));
  };
  const isBox = (el: HTMLElement) => el.hasAttribute?.("data-shell-output");
  const height = (el: HTMLElement) => (isBox(el) ? (el.textContent!.match(/\n/g) ?? []).length * 20 : 0);
  stub("scrollHeight", height);
  stub("clientHeight", (el) => (isBox(el) ? 100 : 0));
  stub("scrollTop", (el) => Math.min(tops.get(el) ?? 0, Math.max(0, height(el) - 100)), (el, v) => tops.set(el, Math.max(0, v)));
}

async function open(shells: ShellInfo[]) {
  render(<SessionView name="peter" initial={page} />);
  await act();
  await push(shells);
  await act(() => { status().focus(); status().click(); }, 10);
  // The overlay takes the focus in a timer after it opens.
  await until(() => expect(overlay().contains(document.activeElement)).toBe(true));
}
const focusOn = (target: () => Element | null) => until(() => expect(document.activeElement).toBe(target()));
const fresh = () => { cleanIt({ withoutJsdom: true }); events.reset(); output.reset(); };

beforeEach(() => {
  forgetPeers();
  window.sessionStorage.clear();
  fresh();
  phone = false;
  refusals = [];
  dom.setMatchMedia(((query: string) => ({ matches: query.includes("coarse") ? phone : query.includes("1024") ? !phone : false, addEventListener() {}, removeEventListener() {} })) as any);
  const rest = events.fetchMock(async () => ({ ok: true, json: async () => page }));
  const shellFetch = output.fetchMock();
  dom.setFetch(((url: string, init?: RequestInit) => (!String(url).includes("/session/shell?") ? rest : refusals.length ? async () => new Response("", { status: refusals.shift()! }) : shellFetch)(url, init)) as typeof fetch);
  stubLayout();
});
afterEach(async () => {
  await act();
  cleanIt({ withoutJsdom: true });
  for (const undo of restore.splice(0).reverse()) undo();
});

describe("the shell overlay", () => {
  it("opens the stream of the shown shell only, and closes it with the overlay", async () => {
    await open([shell("a"), shell("b", { background: true })]);
    expect(output.fetchCalls.map((c) => c.url)).toEqual(["/my/api/session/shell?name=peter&process=42%40then&id=a"]);
    const signal = () => output.fetchCalls.at(-1)!.init!.signal!;
    expect(signal().aborted).toBe(false);
    await press("Escape");
    expect([find("#shell-overlay"), signal().aborted]).toEqual([null, true]);
  });

  it("asks the same process again after a /clear", async () => {
    await open([shell("a")]);
    await act(() => events.current().push({ ...page, data: { ...page.data, sessionId: "id-new" } }), 10);
    await act(() => output.current().fail(), 1_400);
    expect(output.fetchCalls.map((c) => c.url)).toEqual(["peter", "id-new"].map((name) => `/my/api/session/shell?name=${name}&process=42%40then&id=a`));
  });

  it("follows the end until the person scrolls up, then holds still until they are back", async () => {
    await open([shell("a")]);
    await print(lines(0, 50), { reset: true });
    expect(box().scrollTop).toBe(END(50));
    await print(lines(50, 60));
    expect([box().scrollTop, buttonOf("Newest output")]).toEqual([END(60), undefined]);
    // Also a small step, still near the end.
    await scrollTo(END(60) - 10);
    await print(lines(60, 70));
    expect(box().scrollTop).toBe(END(60) - 10);
    expect(buttonOf("Newest output")).toBeDefined();
    await scrollTo(END(70) - 20);
    await print(lines(70, 80));
    expect([box().scrollTop, buttonOf("Newest output")]).toEqual([END(80), undefined]);
    await scrollTo(100);
    await act(() => buttonOf("Newest output")!.click(), 10);
    expect(box().scrollTop).toBe(END(80));
    await focusOn(box);
    await print(lines(80, 81));
    expect(box().scrollTop).toBe(END(81));
    expect(box().textContent).toBe(lines(0, 81));
  });

  it("a progress bar writes over its line", async () => {
    await open([shell("a")]);
    await print("start\n10%", { reset: true });
    await print("20%", { back: 3 });
    await print("100%\nready\n", { back: 3 });
    expect(box().textContent).toBe("start\n100%\nready\n");
  });

  it("a scroll the page has not heard of yet still counts when text arrives", async () => {
    await open([shell("a")]);
    await print(lines(0, 50), { reset: true });
    box().scrollTop = 300;
    await print(lines(50, 60));
    expect(box().scrollTop).toBe(300);
  });

  it("a lost connection says so, keeps the text and its place, and goes on where it was", async () => {
    await open([shell("a")]);
    await print(lines(0, 50), { reset: true });
    await scrollTo(300);
    const first = box().firstChild;
    await act(() => output.current().fail(), 10);
    expect(overlay().textContent).toContain("Reconnecting… this may be old");
    expect(said()).toBe("Reconnecting");
    const time = $("[data-shell-state]").textContent;
    await act(undefined, 1_400);
    expect(output.streams).toHaveLength(2);
    expect($("[data-shell-state]").textContent).toBe(time);
    // Every connection starts with a copy, here with less of the beginning.
    await print(lines(10, 400), { reset: true, cut: true });
    expect(said()).toBe("Connected again");
    expect(overlay().textContent).not.toContain("Reconnecting");
    expect([box().textContent, box().scrollTop, box().firstChild]).toEqual([lines(0, 400), 300, first]);
  }, 10_000);

  it("a restarting server is a lost connection, not a command that cannot be read", async () => {
    await open([shell("a")]);
    await print("hello\n", { reset: true });
    refusals = [502];
    await act(() => output.current().fail(), 1_400);
    expect(refusals).toEqual([]);
    expect(overlay().textContent).toContain("Reconnecting… this may be old");
    await act(undefined, 2_400);
    await print("hello\nagain\n", { reset: true });
    expect(overlay().textContent).not.toContain("Reconnecting");
    expect(box().textContent).toBe("hello\nagain\n");
  }, 10_000);

  it("ends with its state, its exit code and the result, and stays; the stream does not come back", async () => {
    const cases: Record<string, [Partial<ShellInfo>, RegExp, string]> = {
      finished: [{ state: "finished", exitCode: 0 }, /Finished·exit 0·1m 8s/, "Job a finished, exit 0"],
      failed: [{ state: "failed", exitCode: 1 }, /Failed·exit 1·1m 8s/, "Job a failed, exit 1"],
      stopped: [{ state: "stopped" }, /Stopped·1m 8s/, "Job a stopped"],
    };
    for (const [name, [end, line, words]] of Object.entries(cases)) await named(name, async () => {
      const run = shell("a");
      const over = { ...run, ...end, endedAt: run.startedAt + 68_000 };
      await open([run]);
      await print(lines(0, 50), { reset: true });
      await send({ type: "end", shell: over, result: lines(20, 52).trimEnd() });
      expect($("[data-shell-state]").textContent).toMatch(line);
      await until(() => expect(said()).toBe(words), 2_000);
      expect(box().textContent).toBe(lines(0, 52).trimEnd());
      await push([over]);
      // The server lists it for 10 seconds, and not after a reconnect.
      await push([]);
      await act(() => { output.current().close(); events.current().fail(); }, 1_400);
      expect(events.streams).toHaveLength(2);
      await act(() => events.current().push(page), 10);
      await push([]);
      expect($("[data-shell-state]").textContent).toMatch(line);
      expect(box().textContent).toBe(lines(0, 52).trimEnd());
      expect(output.streams).toHaveLength(1);
      fresh();
    });
  }, 20_000);

  it("says when there is nothing to show, and why", async () => {
    const run = shell("a");
    const over = { ...run, state: "finished" as const, endedAt: Date.now() };
    for (const [state, words] of Object.entries({ finished: "Finished", failed: "Ended", stopped: "Ended" })) await named(state, async () => {
      await open([run]);
      await print("", { reset: true });
      expect(overlay().textContent).toContain("No output yet.");
      await focusOn(overlay);
      await send({ type: "end", shell: { ...over, state: state as ShellInfo["state"] } });
      expect(overlay().textContent).toContain(`${words} without output.`);
      fresh();
    });
    await open([run]);
    await send({ type: "unreadable" });
    expect(overlay().textContent).toContain("The live output cannot be read for this command.");
    // Once it ended, its result can be read.
    await push([over]);
    expect(output.streams).toHaveLength(2);
    await send({ type: "end", shell: over, result: "all good" });
    expect(box().textContent).toBe("all good");
    fresh();
    await open([run]);
    await print("the end\n", { reset: true, cut: true });
    expect(overlay().textContent).toContain("Only the last part is shown.");
  });

  it("Stop is for a running command, asks first, and says what went wrong", async () => {
    const run = shell("b", { background: true });
    const stops: unknown[] = [];
    let answer: { success: boolean; error?: string } = { success: false, error: "2 of its processes still run." };
    let working: Promise<void> | undefined;
    const others = globalThis.fetch;
    dom.setFetch((async (url: string, init?: RequestInit) => {
      if (url !== "/my/api/session/shell/stop") return others(url, init);
      stops.push([init!.method, JSON.parse(init!.body as string)]);
      await working;
      return Response.json(answer, { status: answer.success ? 200 : 409 });
    }) as typeof fetch);
    const stop = () => find("[data-shell-stop]");
    const dialogButton = (label: string) => Array.from(document.querySelectorAll<HTMLElement>("button")).find((b) => b.textContent === label);
    const choose = async (label: string) => {
      await act(() => stop()!.click(), 10); // no focus() first: Safari
      await focusOn(() => dialogButton("Cancel")!);
      await act(() => dialogButton(label)!.click(), 10);
    };

    await open([shell("a"), run]);
    const asks = async () => { await act(() => stop()!.click(), 10); const text = document.body.textContent!; await act(() => dialogButton("Cancel")!.click(), 10); return text; };
    const normal = await asks();
    expect(normal).toContain("Only this command is stopped. Claude is told that it failed, goes on with its turn, and may start it again. Unsaved work in this command can be lost.");
    expect(normal).not.toContain("The session and its other commands keep running.");
    await press("ArrowRight");
    await act(() => tabs()[1]!.click(), 10);
    await print("text\n", { reset: true });
    const background = await asks();
    expect(background).toContain("The session and its other commands keep running. Unsaved work in this command can be lost. If the session is idle,");
    expect(background).not.toContain("Only this command is stopped.");
    await choose("Cancel");
    await act(() => stop()!.click(), 10);
    await press("Escape");
    expect([stops, !!overlay(), document.activeElement]).toEqual([[], true, stop()]);

    await choose("Stop command");
    expect(stops).toEqual([["POST", { name: "peter", process: "42@then", id: "b", confirmed: true }]]);
    expect([$("#shell-overlay [role=alert]").textContent, stop()!.textContent]).toEqual(["2 of its processes still run.", "Stop running"]);

    answer = { success: true };
    let done = () => {};
    working = new Promise((resolve) => (done = resolve));
    await choose("Stop command");
    await act(() => stop()!.click(), 10);
    expect([stop()!.textContent, stop()!.getAttribute("aria-disabled"), dialogButton("Stop command"), said()]).toEqual(["Stopping…", "true", undefined, "Stopping"]);
    await act(done, 10);
    // Until the news of its end comes.
    expect([stops.length, find("#shell-overlay [role=alert]"), document.activeElement, stop()!.textContent]).toEqual([2, null, stop(), "Stopping…"]);
    await send({ type: "end", shell: { ...run, state: "stopped", endedAt: Date.now() } });
    expect([stop(), $("[data-shell-state]").textContent!.startsWith("⏹"), document.activeElement]).toEqual([null, true, box()]);
  });

  it("Stop: the news of the end never comes; the server's word counts on every page; and it ends while it is asked", async () => {
    const run = shell("b", { background: true });
    const others = globalThis.fetch;
    dom.setFetch((async (url: string, init?: RequestInit) => (url === "/my/api/session/shell/stop" ? Response.json({ success: true }) : others(url, init))) as typeof fetch);
    const stop = () => $("[data-shell-stop]");
    const button = (label: string) => Array.from(document.querySelectorAll<HTMLElement>("button")).find((b) => b.textContent === label);
    const alert = () => find("#shell-overlay [role=alert]");
    await open([run]);

    const timer = globalThis.setTimeout;
    globalThis.setTimeout = ((fn: () => void, ms?: number) => timer(fn, ms === 5_000 ? 60 : ms)) as typeof setTimeout;
    try {
      await act(() => stop().click(), 10);
      await act(() => button("Stop command")!.click(), 10);
      expect(stop().textContent).toBe("Stopping…");
      await until(() => expect(stop().textContent).toBe("Stop running"), 2_000);
    } finally {
      globalThis.setTimeout = timer;
    }

    await push([{ ...run, stopping: true }]);
    expect([stop().textContent, stop().getAttribute("aria-disabled")]).toEqual(["Stopping…", "true"]);
    await act(() => stop().click(), 10);
    expect(button("Stop command")).toBeUndefined();
    await push([{ ...run, left: 1 }]);
    expect([stop().textContent, alert()!.textContent, alert()!.className.split(" ").includes("mt-1.5")]).toEqual(["Stop running", "1 of its processes still runs.", true]);
    await push([run]);
    expect(alert()).toBeNull();

    const over = { ...run, state: "finished" as const, exitCode: 0, endedAt: Date.now() };
    for (const text of ["", "text\n"]) {
      if (text) {
        fresh();
        await open([run]);
        await print(text, { reset: true });
      }
      await act(() => stop().click(), 10);
      await focusOn(() => button("Cancel")!);
      await push([over]);
      expect([button("Cancel"), document.activeElement]).toEqual([undefined, text ? box() : overlay()]);
    }
  });

  it("after a /clear nobody knows: it says so, never Stopped, and offers no Stop", async () => {
    await open([shell("a", { background: true }), shell("b", { background: true })]);
    await push([shell("a", { background: true, state: "unknown" }), shell("b", { background: true })]);
    await act(() => tabs()[0]!.click(), 10);
    const state = $("[data-shell-state]");
    expect([state.dataset.shellState, state.textContent]).toEqual(["unknown", "?Not known whether it still runs: it can no longer be followed after /clear."]);
    expect(overlay().textContent).not.toContain("Stop");
    // It is not the news of an end.
    fresh();
    await open([shell("a", { background: true })]);
    await push([shell("a", { background: true, state: "unknown" })]);
    expect([find("#session-shells"), overlay() !== null]).toEqual([null, true]);
  });

  it("opens on the normal shell, else the newest background one; tabs never switch or go by themselves", async () => {
    const [old, late] = [shell("old", { background: true, startedAt: Date.now() - 90_000 }), shell("late", { background: true, startedAt: Date.now() - 30_000 })];
    await open([old, late]);
    expect(tabNames()).toEqual(["Job old, running", "Job late, running"]);
    expect(chosen()).toBe("Job late, running");
    fresh();
    const now = shell("now");
    await open([old, now]);
    expect(tabNames()).toEqual(["Job now, running", "Job old, running"]);
    const over = { ...now, state: "failed" as const, exitCode: 2, endedAt: Date.now() };
    const next = shell("next", { startedAt: Date.now() - 2_000 });
    await push([old, over, next]);
    await push([old, next]);
    expect(tabNames()).toEqual(["Job now, failed", "Job old, running", "Job next, running"]);
    expect(chosen()).toBe("Job now, failed");
    // Gone from the list without its end: it does not seem to run on.
    await push([next]);
    expect(tabNames()).toEqual(["Job now, failed", "Job old, stopped", "Job next, running"]);
    await push([old, next]);
    // Closed and opened again: the ended one is gone.
    await press("Escape");
    await act(() => status().click(), 10);
    expect(tabNames()).toEqual(["Job next, running", "Job old, running"]);
  });

  it("says every shell that ended, also when they end one right after the other", async () => {
    const [a, b, c, d] = ["a", "b", "c", "d"].map((id) => shell(id)) as [ShellInfo, ShellInfo, ShellInfo, ShellInfo];
    const stopped = (s: ShellInfo) => ({ ...s, state: "stopped" as const, endedAt: Date.now() });
    const old = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async () => {} } });
    restore.push(() => (old ? Object.defineProperty(navigator, "clipboard", old) : delete (navigator as any).clipboard));
    await open([a, b, c, d]);
    await push([a, stopped(b), c, d]);
    await push([a, stopped(b), stopped(c), d]);
    await until(() => expect(said()).toBe("Job b stopped. Job c stopped"), 2_000);
    // Another message comes at once and hides no end; nothing is said twice.
    await push([a, stopped(b), stopped(c), stopped(d)]);
    await act(() => $("[aria-label='Copy command']").click(), 10);
    expect(said()).toBe("Job d stopped. Copied");
    await act(undefined, 1_200);
    expect(said()).toBe("Job d stopped. Copied");
  });

  it("the arrow keys change the tab; each keeps its text, its place and whether it follows", async () => {
    await open([shell("a"), shell("b", { background: true })]);
    await print(lines(0, 50), { reset: true });
    await scrollTo(200);
    tabs()[0]!.focus();
    await press("ArrowRight");
    expect(chosen()).toBe("Job b, running");
    await focusOn(() => tabs()[1]!);
    await print(lines(0, 20), { reset: true });
    expect(box().scrollTop).toBe(END(20));
    await press("ArrowRight");
    expect([box().textContent, box().scrollTop]).toEqual([lines(0, 50), 200]);
    await print(lines(0, 60), { reset: true });
    expect(box().scrollTop).toBe(200);
    await press("ArrowLeft");
    expect(box().scrollTop).toBe(END(20));
  });

  it("the output has the focus, Home is its own key, and closing gives the focus back", async () => {
    await open([shell("a")]);
    await print("hello\n", { reset: true });
    await focusOn(box);
    let toTop = 0;
    const count = (e: KeyboardEvent) => { if (e.key === "Home") toTop++; };
    window.addEventListener("keydown", count);
    await press("Home");
    window.removeEventListener("keydown", count);
    expect(toTop).toBe(0);
    await press("Escape");
    await focusOn(status);
    fresh();
    for (const onPhone of [false, true]) await named(onPhone ? "phone" : "desktop", async () => {
      phone = onPhone;
      await open([shell("a")]);
      // No shell in the list any more: the button goes.
      await push([]);
      expect(find("#session-shells")).toBeNull();
      await press("Escape");
      await focusOn(() => find(onPhone ? "#session-state" : "#chat-input"));
      fresh();
    });
  });

  it("only one overlay at a time", async () => {
    await open([shell("a")]);
    await press("k", { code: "KeyK", altKey: true });
    expect([find("#shell-overlay"), !!find("#session-switcher")]).toEqual([null, true]);
  });
});

it("a page without shell data looks as before", async () => {
  render(<SessionView name="peter" initial={{ ...page, data: { ...page.data, status: "shell" } }} />);
  await act();
  expect([find("#session-shells"), $("#session-state").textContent]).toEqual([null, "⚪ shell · 🟢 online"]);
  await push([]);
  expect([find("#session-shells"), $("#session-state").textContent]).toEqual([null, "💤 idle · 🟢 online"]);
});

it("joins a fresh copy or a result to the text shown", () => {
  const join = (shown: string, { keep, add }: { keep: number; add: string }) => shown.slice(0, keep) + add;
  expect(join("a\nb\n10%", joinOutput("a\nb\n10%", "a\nb\n20%", false))).toBe("a\nb\n20%");
  // Another file: nothing of the old text stays, also when it holds the new one.
  expect(join("old\nok\n", joinOutput("old\nok\n", "ok\n", false))).toBe("ok\n");
  expect(join("one\ntwo\n", joinResult("one\ntwo\n", "Exit code 1\none\ntwo\nthree"))).toBe("one\ntwo\nthree");
  expect(join("one\n", joinResult("one\n", "something else"))).toBe("something else");
});
