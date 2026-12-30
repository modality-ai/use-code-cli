import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { act, render, cleanIt } from "reshow-unit";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import SessionView from "../SessionView.client";
import { forgetPeers, recallPeers, type ProjectSession } from "../project-sessions";
import { eachCase, named } from "../../../../../lib/__tests__/named-cases";
import { isolateDom } from "../../../../../lib/testing/isolate-dom";
import { createSseTestSession } from "../../../__tests__/sse-test-stream";

/** The session page when its own session ends: stopped from its card, or offline from the start. */
const CWD = "/repo/app";
const sess = (name: string): ProjectSession => ({ name, sessionId: `id-${name}`, cwd: CWD, status: "idle", hero: "PETER" });
const page = (data: Record<string, unknown> = {}) =>
  ({ success: true, data: { name: "peter", sessionId: "id-peter", process: "42@then", cwd: CWD, entries: [], online: true, status: "idle", peers: [sess("peter"), sess("other")], ...data } }) as any;

const sse = createSseTestSession();
const dom = isolateDom({ url: "http://localhost/" });
let stops: unknown[] = [];
let answer: () => Response | Promise<Response>;

beforeEach(() => {
  forgetPeers();
  window.sessionStorage.clear();
  sse.reset();
  stops = [];
  answer = () => Response.json({ success: true });
  const rest = sse.fetchMock(async () => ({ ok: true, json: async () => page() }));
  dom.setFetch((async (url: string, init?: RequestInit) => {
    if (!String(url).includes("/session/stop")) return rest(url, init);
    stops.push(JSON.parse(String(init?.body)));
    return answer();
  }) as typeof fetch);
});
afterEach(async () => {
  await act();
  cleanIt({ withoutJsdom: true });
});

const $ = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const chips = (root: ParentNode = document) =>
  Array.from(root.querySelectorAll("[data-session-chip]")).map((c) => c.getAttribute("data-session-chip"));
const press = (init: KeyboardEventInit) =>
  act(() => {
    const Ctor = (globalThis as any).window.KeyboardEvent;
    (document.activeElement ?? document.body).dispatchEvent(new Ctor("keydown", { bubbles: true, cancelable: true, ...init }));
  }, 10);
/** Chrome takes the focus off a disabled button; happy-dom does not, not even by blur(). */
const dropFocus = () => {
  const elsewhere = document.body.appendChild(document.createElement("button"));
  elsewhere.focus();
  elsewhere.remove();
  expect(document.activeElement).toBe(document.body);
};
const chatOpen = () => $('[aria-label="Chat input"]').className.includes("block");
const ownStop = () => $("[data-session-card][aria-current]").closest("[data-card-wrap]")!.querySelector<HTMLButtonElement>("[data-card-stop]")!;

async function openPage(data?: Record<string, unknown>) {
  render(<SessionView name="peter" initial={page(data)} />);
  await act();
  $("[data-switcher-open]").focus();
  await act(() => $("[data-switcher-open]").click(), 10);
}
async function confirmStop() {
  await act(() => ownStop().click(), 10);
  const confirm = $("#confirm-dialog-title").closest<HTMLElement>('[role="dialog"]')!;
  expect(confirm.textContent).toContain("This is the session you are viewing.");
  expect(stops).toEqual([]);
  await act(() => Array.from(confirm.querySelectorAll("button")).find((b) => b.textContent === "Stop session")!.click(), 20);
}

describe("Stop on the current session's card", () => {
  it("turns the page offline in place and keeps the other chips, the focus and the typed text", async () => {
    await openPage();
    $<HTMLTextAreaElement>("#chat-input").value = "half a thought";
    await confirmStop();
    expect(stops).toEqual([{ name: "id-peter", confirmed: true, process: "42@then" }]);
    const isOffline = () => {
      expect(chatOpen()).toBe(false);
      expect($("#session-state").textContent).toContain("offline");
      expect(chips()).toEqual(["id-other"]);
    };
    isOffline();
    expect($("#session-switcher")).toBeNull();
    expect(document.activeElement).toBe($("[data-switcher-open]"));
    expect($<HTMLTextAreaElement>("#chat-input").value).toBe("half a thought");
    // The server's cached list still names it: neither this page nor the next shows it.
    await act(() => sse.current().push({ success: true, data: { sessionId: "id-peter", online: false, status: "offline", peers: [sess("peter"), sess("other")] } }), 20);
    isOffline();
    expect(recallPeers({ sessionId: "id-other" })?.map((p) => p.sessionId)).toEqual(["id-other"]);
  });

  it("a failed stop says so and changes nothing", async () => {
    const failures: Record<string, [typeof answer, string]> = {
      "refused": [() => Response.json({ success: false, error: "not permitted" }, { status: 500 }), "not permitted"],
      "no network": [() => Promise.reject(new Error("Failed to fetch")), "Failed to fetch"],
    };
    for (const [name, [failure, why]] of Object.entries(failures)) await named(name, async () => {
      answer = failure;
      stops = [];
      await openPage({ peers: [sess("peter")] });
      await confirmStop();
      expect($('[role="alert"][data-stop-error]').textContent).toBe(`Could not stop peter: ${why}`);
      expect([chatOpen(), chips(), ownStop().disabled]).toEqual([true, ["id-peter"], false]);
      expect(document.activeElement).toBe(ownStop());
      cleanIt({ withoutJsdom: true });
      forgetPeers();
    });
  });

  it("while one stop runs no other can start, and a confirm already open says so", async () => {
    let release!: (r: Response) => void;
    answer = () => new Promise((r) => { release = r; });
    await openPage();
    const otherStop = () => $<HTMLButtonElement>('[aria-label="Stop session other"]');
    const confirm = () => Array.from(document.querySelectorAll("button")).find((b) => b.textContent === "Stop session")!;
    await act(() => otherStop().click(), 10);
    // One render: this session's confirm opens as the other one's stop starts.
    await act(() => { confirm().click(); ownStop().click(); }, 10);
    expect([otherStop(), ownStop()].map((b) => [b.disabled, b.textContent])).toEqual([[true, "Stopping…"], [true, "Stop"]]);
    await act(() => confirm().click(), 10);
    expect($("[data-stop-error]").textContent).toBe("Could not stop peter: another stop is still running");
    expect(stops).toEqual([{ name: "id-other", confirmed: true }]);
    await act(() => release(Response.json({ success: false, error: "not permitted" }, { status: 500 })), 20);
    expect($("[data-stop-error]").textContent).toBe("Could not stop other: not permitted");
    expect([otherStop().disabled, ownStop().disabled, chatOpen()]).toEqual([false, false, true]);
    expect(document.activeElement).toBe(otherStop());
  });

  it("once another session is stopped, focus goes to the search field, or the All tab on a phone, unless the person moved on", async () => {
    const cases: Record<string, { wide: boolean; live?: boolean; moved?: boolean; lands: string }> = {
      "desktop, by the answer": { wide: true, lands: "#session-switcher-search" },
      "desktop, by the live list": { wide: true, live: true, lands: "#session-switcher-search" },
      "phone, by the answer": { wide: false, lands: "#session-switcher-tab-all" },
      "phone, by the live list": { wide: false, live: true, lands: "#session-switcher-tab-all" },
      "moved on": { wide: true, moved: true, lands: "#session-switcher-tab-all" },
    };
    for (const [name, { wide, live, moved, lands }] of Object.entries(cases)) await named(name, async () => {
      dom.setMatchMedia((media) => ({ matches: wide, media, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList);
      let release!: (r: Response) => void;
      answer = () => new Promise((r) => { release = r; });
      await openPage();
      const cards = () => Array.from(document.querySelectorAll("[data-session-card]")).map((c) => c.getAttribute("data-session-card"));
      await act(() => $('[aria-label="Stop session other"]').click(), 10);
      await act(() => Array.from(document.querySelectorAll("button")).find((b) => b.textContent === "Stop session")!.click(), 10);
      dropFocus();
      if (moved) $(lands).focus();
      if (live) {
        await act(() => sse.current().push(page({ peers: [sess("peter")] })), 20);
        expect(cards()).toEqual(["id-peter"]);
      }
      // Gone from the live list first: the stop then finds no session.
      await act(() => release(live ? Response.json({ success: false, error: "session not found" }, { status: 404 }) : Response.json({ success: true })), 20);
      expect(cards()).toEqual(["id-peter"]);
      expect(document.activeElement).toBe($(lands));
      cleanIt({ withoutJsdom: true });
      forgetPeers();
    });
  });

  it("is never the default action: Alt+K, then Enter, with or without the card selected", async () => {
    render(<SessionView name="peter" initial={page({ peers: [sess("peter")] })} />);
    await act();
    for (const select of [false, true]) {
      await press({ code: "KeyK", altKey: true });
      expect($("#session-switcher")).not.toBeNull();
      if (select) await press({ code: "ArrowRight", altKey: true });
      await press({ key: "Enter" });
      expect($("#confirm-dialog-title")).toBeNull();
      if (!select) await press({ key: "Escape" });
    }
    expect(stops).toEqual([]);
  });
});

describe("an offline session's page", () => {
  it("shows its project's live sessions, none as current, the same on server and client", () => {
    eachCase<{ peers: ProjectSession[]; shown: string[]; label: string }>(
      {
        "two live sessions": { peers: [sess("a"), sess("b")], shown: ["id-a", "id-b"], label: "Sessions and commands, 2 sessions" },
        "none": { peers: [], shown: [], label: "Sessions and commands" },
        "a cached list that still names it": { peers: [sess("a"), sess("peter")], shown: ["id-a"], label: "Sessions and commands" },
      },
      ({ peers, shown, label }) => {
        const initial = page({ online: false, status: "offline", process: undefined, projectSize: peers.length + 1, peers });
        const server = document.createElement("div");
        server.innerHTML = renderToStaticMarkup(<SessionView name="id-peter" initial={initial} />);
        const { container } = render(<SessionView name="id-peter" initial={initial} />);
        const strip = server.querySelector("[data-switcher-strip]")!;
        expect(chips(strip)).toEqual(shown);
        expect(strip.querySelector("[aria-current]")).toBeNull();
        expect(strip.querySelector("[data-switcher-open]")!.getAttribute("aria-label")).toBe(label);
        expect(container.querySelector("[data-switcher-strip]")!.outerHTML).toBe(strip.outerHTML);
        cleanIt({ withoutJsdom: true });
      },
    );
  });

  it("without messages says so at once, the same on server and client, and says offline once", async () => {
    const initial = page({ online: false, status: "offline", process: undefined, peers: [sess("other")] });
    const server = document.createElement("div");
    server.innerHTML = renderToStaticMarkup(<SessionView name="id-peter" initial={initial} />);
    const { container } = render(<SessionView name="id-peter" initial={initial} />);
    for (const root of [server, container]) {
      expect(root.textContent).toContain("This session ended without any messages.");
      expect(root.querySelector("#session-state")!.textContent!.match(/offline/g)).toHaveLength(1);
    }
    await act();
    expect(chips()).toEqual(["id-other"]);
  });

  it("not found: says why, asks the server for nothing, and shows no placeholder chips", async () => {
    render(<SessionView name="id-gone" initial={{ success: false, error: "session not found" }} />);
    await act(() => {}, 20);
    expect($("#message-window").textContent).toContain("This session is not running and has no saved messages.");
    expect(sse.fetchCalls.filter((c) => c.url.includes("/my/api/session"))).toEqual([]);
    expect($("[data-switcher-placeholder]")).toBeNull();
  });

  it("a stream refused later ends the loading text too", async () => {
    dom.setFetch((async () => new Response("", { status: 404 })) as unknown as typeof fetch);
    render(<SessionView name="peter" initial={page({ peers: undefined })} />);
    await act(() => {}, 20);
    expect($("#message-window").textContent).not.toContain("Loading session transcript...");
  });
});
