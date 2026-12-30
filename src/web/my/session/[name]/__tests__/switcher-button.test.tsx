import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { act, render, cleanIt } from "reshow-unit";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import SessionView from "../SessionView.client";
import SwitcherStrip from "../SwitcherStrip.client";
import { forgetPeers, type LoadState, type ProjectSession } from "../project-sessions";
import { eachCase, named } from "../../../../../lib/__tests__/named-cases";
import { isolateDom } from "../../../../../lib/testing/isolate-dom";
import { createSseTestSession } from "../../../__tests__/sse-test-stream";

/** The switcher button always shows: its overlay also holds the command palette. */
const CWD = "/repo/app";
const sess = (name: string, extra: Partial<ProjectSession> = {}): ProjectSession =>
  ({ name, sessionId: `id-${name}`, cwd: CWD, status: "idle", hero: "PETER", ...extra });
const page = (data: Record<string, unknown> = {}) =>
  ({ success: true, data: { name: "peter", sessionId: "id-peter", cwd: CWD, entries: [], online: true, status: "idle", ...data } }) as any;

const sse = createSseTestSession();
const dom = isolateDom({ url: "http://localhost/" });
/** What the page's stream connect does: undefined = a live stream. */
let connect: (() => Promise<Response>) | undefined;
let commands: unknown[] = [];

beforeEach(() => {
  forgetPeers();
  sse.reset();
  connect = undefined;
  commands = [];
  const live = sse.fetchMock(async () => ({ ok: true, json: async () => page() }));
  dom.setFetch((async (url: string, init?: RequestInit) => {
    if (String(url).includes("/session/command")) {
      commands.push(JSON.parse(String(init?.body)));
      return Response.json({ success: true, message: "pid 42", ms: 5 });
    }
    if (connect && String(url).includes("/events")) return connect();
    return live(url, init);
  }) as typeof fetch);
});

afterEach(async () => {
  await act();
  cleanIt({ withoutJsdom: true });
});

const button = () => document.querySelector<HTMLButtonElement>("[data-switcher-open]");
const dialog = () => document.querySelector<HTMLElement>("#session-switcher");
const press = (target: EventTarget, init: KeyboardEventInit) =>
  act(() => {
    const Ctor = (globalThis as any).window.KeyboardEvent;
    target.dispatchEvent(new Ctor("keydown", { bubbles: true, cancelable: true, ...init }));
  }, 10);

describe("switcher button", () => {
  it("shows in every state, named for what it opens", () => {
    const four = ["peter", "a", "b", "c"].map((n) => sess(n));
    eachCase<{ list: ProjectSession[]; state?: LoadState; settled?: boolean; size?: number; label: string; text: string; chips: number }>(
      {
        "several sessions": { list: four, label: "Sessions and commands, 4 sessions", text: "4▴", chips: 4 },
        "several, one waiting": { list: [...four, sess("d", { status: "waiting" })], label: "Sessions and commands, 5 sessions, 1 needs you", text: "5▴", chips: 5 },
        "one session": { list: [sess("peter")], label: "Sessions and commands", text: "▴", chips: 1 },
        "one other session, page offline": { list: [sess("a", { status: "waiting" })], label: "Sessions and commands, 1 needs you", text: "▴", chips: 1 },
        "empty list": { list: [], label: "Sessions and commands", text: "▴", chips: 0 },
        "loading, size known": { list: [], state: "loading", size: 4, label: "Sessions and commands, 4 sessions", text: "4▴", chips: 0 },
        "loading, one session": { list: [], state: "loading", size: 1, label: "Sessions and commands", text: "▴", chips: 0 },
        "loading, size unknown": { list: [], state: "loading", label: "Sessions and commands", text: "▴", chips: 0 },
        "settled without a list": { list: [], state: "loading", settled: true, label: "Sessions and commands", text: "▴", chips: 0 },
      },
      ({ list, state = "ready", settled, size, label, text, chips }) => {
        const root = document.createElement("div");
        root.innerHTML = renderToStaticMarkup(
          <SwitcherStrip list={list} cur={{ sessionId: "id-peter" }} state={state} settled={settled} projectSize={size} now={null} expanded={false} onOpen={() => {}} />,
        );
        const b = root.querySelector("[data-switcher-open]");
        expect(b?.getAttribute("aria-label")).toBe(label);
        expect(b?.textContent).toBe(text);
        expect(b?.querySelectorAll("svg")).toHaveLength(1);
        expect(root.querySelectorAll("[data-session-chip]")).toHaveLength(chips);
      },
    );
  });

  it("is the same button, still focused, when a lone session's list replaces its one placeholder", () => {
    const strip = (state: LoadState, list: ProjectSession[]) => (
      <SwitcherStrip list={list} cur={{ sessionId: "id-peter" }} state={state} projectSize={1} now={null} expanded={false} onOpen={() => {}} />
    );
    const { container, rerender } = render(strip("loading", [])) as any;
    expect(container.querySelectorAll("[data-switcher-placeholder] li")).toHaveLength(1);
    const before = button()!;
    before.focus();
    rerender(strip("ready", [sess("peter")]));
    expect(container.querySelector("[data-switcher-placeholder]")).toBeNull();
    expect(button()).toBe(before);
    expect(document.activeElement).toBe(before);
  });

  it("server and first client render agree for a lone session", () => {
    const initial = page({ projectSize: 1, peers: [sess("peter")] });
    const server = document.createElement("div");
    server.innerHTML = renderToStaticMarkup(<SessionView name="peter" initial={initial} />);
    const { container } = render(<SessionView name="peter" initial={initial} />);
    const strip = (root: ParentNode) => root.querySelector("[data-switcher-strip]")?.outerHTML;
    expect(strip(server)).toContain("data-switcher-open");
    expect(strip(container)).toBe(strip(server)!);
  });

  it("the page shows it, and a usable overlay, when no list ever loads", async () => {
    const offline = page({ sessionId: null, cwd: null, online: false, status: "offline" });
    const cases: Record<string, () => Promise<Response>> = {
      "no content": async () => new Response(null, { status: 204 }),
      "HTTP error": async () => new Response("", { status: 500 }),
      "network failure": async () => { throw new Error("offline"); },
    };
    for (const [name, answer] of Object.entries(cases)) {
      connect = answer;
      await named(name, async () => {
        render(<SessionView name="peter" initial={offline} />);
        await act(() => {}, 10);
        expect(document.querySelector("[data-switcher-placeholder]")).toBeNull();
        await act(() => button()!.click(), 10);
        expect(dialog()?.textContent).not.toContain("Loading sessions");
        expect(dialog()?.querySelector("[data-switcher-empty]")?.textContent).toBe("No other sessions here. Type to find a command, e.g. session.");
      });
      cleanIt({ withoutJsdom: true });
    }
  });

  it("a lone session's palette: open, filter, run by Enter and by click, Escape back to the button", async () => {
    render(<SessionView name="peter" initial={page({ peers: [sess("peter")] })} />);
    await act();
    button()!.focus();
    await act(() => button()!.click(), 10);
    const input = document.querySelector<HTMLInputElement>("#session-switcher-search")!;
    await act(() => {
      input.focus();
      input.value = "info";
      input.dispatchEvent(new (globalThis as any).window.Event("input", { bubbles: true }));
    }, 10);
    await press(input, { key: "Enter" });
    expect(dialog()?.querySelector("[data-command-output]")?.textContent).toContain("pid 42");
    await act(() => document.querySelector<HTMLElement>("[data-command-run]")!.click(), 10);
    expect(commands).toEqual([1, 2].map(() => ({ id: "session-info", target: "peter" })));
    await press(document.activeElement!, { key: "Escape" });
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(button());
  });

  it("Alt+K opens it for a lone session too", async () => {
    render(<SessionView name="peter" initial={page({ peers: [sess("peter")] })} />);
    await act();
    await press(document.body, { code: "KeyK", altKey: true });
    expect(dialog()).not.toBeNull();
  });
});
