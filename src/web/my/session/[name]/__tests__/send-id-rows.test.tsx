import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { act, render, cleanIt } from "reshow-unit";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import React, { Profiler } from "react";
import SessionView, { forgetAutoScroll, teaserOf } from "../SessionView.client";
import { parseTranscript } from "../../../../../lib/transcript";
import { acceptSendId } from "../../../api/talk/route";
import { createSseTestSession } from "../../../__tests__/sse-test-stream";
import { takeTimersOf } from "../../../../../lib/__tests__/own-timers";
import { inTurn } from "../../../../../lib/__tests__/named-cases";

/**
 * A pending row is replaced by its own message, never by comparing text:
 * by send id when it went over the socket (T3), by order after the line the
 * server names when it was typed into the terminal (T4).
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const NONSENSE = "zq%% nothing like what was typed <x> [image: /nowhere/else.png]";
const sse = createSseTestSession();
let originalFetch: typeof fetch;
let originalGetComputedStyle: unknown;
let snapshotEntries: any[] = [];
let uploadPath = "";
/** Every POST to the talk route, answered by hand so a test picks the order. */
let interruptAnswer: any = {};
/** Row timers (30s) run only when a test says so. */
let waits: (() => void)[] = [];
let restoreSetTimeout = () => {};
let posts: { body: any; reply: (body: any) => void; lose: () => void }[] = [];

const human = (id: number, text: string, sendId?: string) => ({
  id, role: "user", text, sender: { kind: "human" }, ...(sendId && { sendId }),
});
const boot = (entries: any[] = []) =>
  ({ success: true, data: { name: "alpha", entries, online: true, status: "idle" } }) as any;

const setUp = () => {
  forgetAutoScroll();
  originalFetch = globalThis.fetch;
  originalGetComputedStyle = (globalThis as any).getComputedStyle;
  if (!(globalThis as any).getComputedStyle)
    (globalThis as any).getComputedStyle = () => ({ getPropertyValue: () => "" });
  posts = [];
  snapshotEntries = [];
  uploadPath = "";
  waits = [];
  restoreSetTimeout = takeTimersOf("/SessionView.client.tsx", "setTimeout", (real, cb, ms, ...rest) =>
    ms === 30000 ? -waits.push(cb) : real(cb, ms, ...rest));
  sse.reset();
  globalThis.fetch = sse.fetchMock(async (url: string, init?: RequestInit) => {
    const u = String(url);
    if (u.includes("/my/api/talk"))
      return new Promise((resolve, reject) => {
        posts.push({
          body: JSON.parse(String(init?.body)),
          reply: (body) => resolve({ json: async () => body }),
          lose: () => reject(new TypeError("Load failed")),
        });
      });
    if (u.includes("/my/api/upload"))
      return { ok: true, json: async () => ({ success: true, path: uploadPath }) };
    if (u.includes("/my/api/session/interrupt")) return { json: async () => interruptAnswer };
    if (u.includes("/my/api/session")) return { json: async () => boot(snapshotEntries) };
    return { json: async () => ({}) };
  });
};
beforeEach(setUp);
const tearDown = () => {
  cleanIt({ withoutJsdom: true });
  globalThis.fetch = originalFetch;
  restoreSetTimeout();
  if (originalGetComputedStyle === undefined) delete (globalThis as any).getComputedStyle;
  else (globalThis as any).getComputedStyle = originalGetComputedStyle;
};
afterEach(tearDown);
const fresh = () => { tearDown(); setUp(); };

const pending = (c: HTMLElement) => Array.from(c.querySelectorAll<HTMLElement>("[data-optimistic]"));
const pendingTexts = (c: HTMLElement) => pending(c).map((el) => el.querySelector(".entry-body")!.textContent);
const recorded = (c: HTMLElement) => c.querySelectorAll('[data-entry-key][data-role="user"]').length;

async function mount(entries: any[] = []) {
  snapshotEntries = entries;
  /** What each commit showed: pending rows and recorded messages. */
  const commits: { pending: number; recorded: number }[] = [];
  let root: HTMLElement | null = null;
  const { container } = render(
    <Profiler
      id="view"
      onRender={() => {
        if (root) commits.push({ pending: pending(root).length, recorded: recorded(root) });
      }}
    >
      <SessionView name="alpha" initial={boot(entries)} />
    </Profiler>,
  );
  root = container as HTMLElement;
  await act();
  return { c: root, commits };
}
async function type(c: HTMLElement, text: string) {
  (c.querySelector("#chat-input") as HTMLTextAreaElement).value = text;
  await act(() => { (c.querySelector("#chat-send") as HTMLButtonElement).click(); }, 10);
}
const answer = (i: number, extra: Record<string, unknown>) =>
  act(() => { posts[i]!.reply({ success: true, sendId: posts[i]!.body.sendId, data: { success: true }, ...extra }); }, 10);
const lose = (i: number) => act(() => { posts[i]!.lose(); }, 10);
const append = (...appended: any[]) =>
  act(() => { sse.current().push({ success: true, append: true, appended, data: { name: "alpha", entries: [], online: true, status: "idle" } }); }, 10);
const reload = (entries: any[]) =>
  act(() => { sse.current().push(boot(entries)); }, 10);
const retry = (c: HTMLElement, row = 0) =>
  act(() => { (pending(c)[row]!.querySelector("button") as HTMLButtonElement).click(); }, 10);
async function attach(c: HTMLElement, path: string) {
  uploadPath = path;
  const field = c.querySelector('input[type="file"]') as HTMLInputElement;
  Object.defineProperty(field, "files", { value: [new File(["x"], "a.png", { type: "image/png" })], configurable: true });
  const Ev = (field.ownerDocument.defaultView as any).Event;
  await act(() => { field.dispatchEvent(new Ev("change", { bubbles: true })); }, 20);
}

describe("T3.1: one id per send", () => {
  it("each send posts its own id, one the server accepts, also on plain http", () => inTurn({
    "each send posts its own id, one the server accepts as it is": async () => {
      const { c } = await mount();
      await type(c, "one");
      await answer(0, { outcome: "sent" });
      await type(c, "two");
      const ids = posts.map((p) => p.body.sendId);
      expect(ids).toHaveLength(2);
      expect(ids[0]).not.toBe(ids[1]);
      for (const id of ids) {
        expect(id).toMatch(UUID);
        expect(acceptSendId(id)).toBe(id);
      }
    },
    "works on a plain-http page, where crypto.randomUUID is missing": async () => {
      const { c } = await mount();
      const saved = Object.getOwnPropertyDescriptor(crypto, "randomUUID");
      Object.defineProperty(crypto, "randomUUID", { value: undefined, configurable: true, writable: true });
      try {
        for (let i = 0; i < 20; i++) {
          await type(c, `m${i}`);
          await answer(i, { outcome: "sent" });
        }
      } finally {
        if (saved) Object.defineProperty(crypto, "randomUUID", saved);
        else delete (crypto as any).randomUUID;
      }
      const ids = posts.map((p) => p.body.sendId);
      expect(new Set(ids).size).toBe(20);
      for (const id of ids) {
        expect(id).toMatch(UUID);
        expect(acceptSendId(id)).toBe(id);
      }
    },
  }, fresh));

});

describe("T3.2 and T3.3: an entry clears the row with its id", () => {
  it("MAIN GUARD: the text is replaced with nonsense and the row still clears", () => inTurn({
    ...Object.fromEntries(["sent", "held"].map((outcome) => [
      `MAIN GUARD (${outcome}): the text is replaced with nonsense and the row still clears`, async () => {
        const { c } = await mount([human(0, "old")]);
        await type(c, "hello from the page");
        await answer(0, { outcome });
        expect(pending(c)).toHaveLength(1);
        await append(human(5, NONSENSE, posts[0]!.body.sendId));
        expect(pending(c)).toHaveLength(0);
        expect(recorded(c)).toBe(2);
      }
    ])),
  }, fresh));

  it("the entry arrives before the POST reply, and the reply brings no row back", async () => {
    const { c } = await mount();
    await type(c, "hello");
    await append(human(5, NONSENSE, posts[0]!.body.sendId));
    expect(pending(c)).toHaveLength(0);
    await answer(0, { outcome: "sent" });
    expect(pending(c)).toHaveLength(0);
    expect(recorded(c)).toBe(1);
  });

  it("a full reload and a catch-up fetch clear it too", () => inTurn({
    "a full snapshot reload clears it, even when line ids were renumbered below the send position": async () => {
      const { c } = await mount([human(40, "old")]);
      await type(c, "hello");
      await answer(0, { outcome: "sent" });
      await reload([human(1, "old"), human(2, NONSENSE, posts[0]!.body.sendId)]);
      expect(pending(c)).toHaveLength(0);
    },
    "a catch-up fetch (auto-scroll off and on) clears it": async () => {
      const { c } = await mount();
      await type(c, "hello");
      await answer(0, { outcome: "sent" });
      snapshotEntries = [human(3, NONSENSE, posts[0]!.body.sendId)];
      const box = c.querySelector("#autoscroll") as HTMLInputElement;
      await act(() => { box.click(); }, 10);
      await act(() => { box.click(); }, 50);
      expect(pending(c)).toHaveLength(0);
    },
  }, fresh));

  it("an id clears its own row and no other, whatever the texts say", () => inTurn({
    "clears the row with that id and never another one, whatever the texts say": async () => {
      const { c } = await mount();
      await type(c, "first");
      await answer(0, { outcome: "sent" });
      await type(c, "second");
      await answer(1, { outcome: "sent" });
      // The second message's entry carries the first one's text.
      await append(human(5, "first", posts[1]!.body.sendId));
      expect(pendingTexts(c)).toEqual(["first"]);
      // Somebody else's id with our exact text clears nothing.
      await append(human(6, "first", "11111111-2222-4333-8444-555555555555"));
      expect(pendingTexts(c)).toEqual(["first"]);
    },
    "an id entry never clears a terminal row by text": async () => {
      const { c } = await mount();
      await type(c, "same");
      await answer(0, { outcome: "terminal" });
      await append(human(5, "same", "11111111-2222-4333-8444-555555555555"));
      expect(pending(c)).toHaveLength(1);
    },
  }, fresh));

});

describe("T3.4: entries without an id", () => {
  it("never clear a row known to have gone by socket, even with the same text", () => inTurn({
    ...Object.fromEntries(["sent", "held"].map((outcome) => [
      `never clear a row known to be ${outcome}, even with the same text`, async () => {
        const { c } = await mount();
        await type(c, "same");
        await answer(0, { outcome });
        await append(human(5, "same"));
        expect(pending(c)).toHaveLength(1);
        await append(human(6, "same", posts[0]!.body.sendId));
        expect(pending(c)).toHaveLength(0);
      }
    ])),
  }, fresh));

  it("still clear a terminal row, and one with no outcome yet", async () => {
    const { c } = await mount();
    await type(c, "typed");
    await answer(0, { outcome: "terminal" });
    await append(human(5, "typed"));
    expect(pending(c)).toHaveLength(0);
    await type(c, "early");
    await append(human(6, "early"));
    expect(pending(c)).toHaveLength(0);
    await answer(1, { outcome: "terminal" });
    expect(pending(c)).toHaveLength(0);
  });
});

describe("T3.5: one entry, one row", () => {
  it("two identical sends clear one each", () => inTurn({
    "two identical socket sends clear one each": async () => {
      const { c } = await mount();
      for (const i of [0, 1]) {
        await type(c, "same");
        await answer(i, { outcome: "sent" });
      }
      await append(human(5, "same", posts[0]!.body.sendId));
      expect(pending(c)).toHaveLength(1);
      await append(human(6, "same", posts[1]!.body.sendId));
      expect(pending(c)).toHaveLength(0);
    },
    "two identical terminal sends clear one each, also across later pushes and a reload": async () => {
      const { c } = await mount([human(0, "old")]);
      for (const i of [0, 1]) {
        await type(c, "same");
        await answer(i, { outcome: "terminal" });
      }
      await append(human(5, "same"));
      expect(pending(c)).toHaveLength(1);
      await append({ id: 6, role: "assistant", text: "working" });
      expect(pending(c)).toHaveLength(1);
      await reload([human(0, "old"), human(5, "same"), { id: 6, role: "assistant", text: "working" }]);
      expect(pending(c)).toHaveLength(1);
      await append(human(7, "same"));
      expect(pending(c)).toHaveLength(0);
    },
  }, fresh));

});

describe("T3.6: Retry", () => {
  it("a lost reply, then Retry: same id and one message", async () => {
    const { c } = await mount();
    await type(c, "hello");
    await lose(0);
    expect(pending(c)[0]!.dataset.status).toBe("failed");
    await retry(c);
    expect(posts).toHaveLength(2);
    expect(posts[1]!.body).toEqual(posts[0]!.body);
    expect(pending(c)).toHaveLength(1);
    await answer(1, { outcome: "sent", repeat: true });
    await append(human(5, NONSENSE, posts[0]!.body.sendId));
    expect(pending(c)).toHaveLength(0);
    expect(recorded(c)).toBe(1);
  });

  it("the message lands while the row reads failed: the row goes, with nothing left to retry", async () => {
    const { c } = await mount();
    await type(c, "hello");
    await lose(0);
    await append(human(5, NONSENSE, posts[0]!.body.sendId));
    expect(pending(c)).toHaveLength(0);
  });

  it("a terminal message recorded before Retry's reply still clears the row by text", async () => {
    const { c } = await mount([human(0, "old")]);
    await type(c, "hello");
    await lose(0);
    await append({ id: 4, role: "assistant", text: "busy" });
    await retry(c);
    await append(human(5, "hello"));
    expect(pending(c)).toHaveLength(0);
  });

  it("Retry sends the failed row's image, never the one attached now", () => inTurn({
    "sends the failed row's image, and leaves the image attached now alone": async () => {
      const { c } = await mount();
      await attach(c, "/up/a.png");
      await type(c, "look");
      await lose(0);
      await attach(c, "/up/b.png");
      await retry(c);
      expect(posts[1]!.body.image).toBe("/up/a.png");
      expect(pending(c)[0]!.querySelector("img")!.getAttribute("src")).toContain("a.png");
      await answer(1, { outcome: "sent" });
      expect(c.querySelector('img[alt="Uploaded image preview"]')!.getAttribute("src")).toContain("b.png");
    },
    "a row that failed without an image does not pick one up": async () => {
      const { c } = await mount();
      await type(c, "plain");
      await lose(0);
      await attach(c, "/up/b.png");
      await retry(c);
      expect("image" in posts[1]!.body).toBe(false);
    },
  }, fresh));

  it("keeps the text being typed, and keeps the row when another send is running", async () => {
    const { c } = await mount();
    await type(c, "first");
    await lose(0);
    await type(c, "second");
    await retry(c);
    expect(posts).toHaveLength(2);
    expect(pendingTexts(c)).toEqual(["first", "second"]);
    await answer(1, { outcome: "sent" });
    const box = c.querySelector("#chat-input") as HTMLTextAreaElement;
    box.value = "half a thought";
    await retry(c);
    expect(posts[2]!.body.sendId).toBe(posts[0]!.body.sendId);
    expect(box.value).toBe("half a thought");
  });
});

describe("T3.7: no visible jump", () => {
  it("every commit shows the message exactly once, before, during and after the swap", async () => {
    const swap = (order: string) => async () => {
      const { c, commits } = await mount();
      await type(c, "hello");
      const from = commits.findIndex((s) => s.pending === 1);
      expect(from).toBeGreaterThanOrEqual(0);
      const mine = human(5, NONSENSE, posts[0]!.body.sendId);
      if (order === "entry first") {
        await append(mine);
        await answer(0, { outcome: "sent" });
      } else {
        await answer(0, { outcome: "sent" });
        await (order === "reload" ? reload([mine]) : append(mine));
      }
      const seen = commits.slice(from);
      expect(seen.at(-1)).toEqual({ pending: 0, recorded: 1 });
      expect(seen.filter((s) => s.pending + s.recorded !== 1)).toEqual([]);
    };
    await inTurn({ "reply first": swap("reply first"), "entry first": swap("entry first"), "reload": swap("reload") }, fresh);
  });

  it("Retry never drops the row for a render", async () => {
    const { c, commits } = await mount();
    await type(c, "hello");
    await lose(0);
    const from = commits.length;
    await retry(c);
    await answer(1, { outcome: "sent" });
    const seen = commits.slice(from);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((s) => s.pending === 1)).toBe(true);
  });
});

/** Real Claude Code records (2.1.345 to 2.1.352), private values replaced. */
const RECORDS: any[] = readFileSync(join(import.meta.dir, "fixtures/typed-records.jsonl"), "utf8")
  .split("\n").filter(Boolean).map((l) => JSON.parse(l));
/** The entries the page gets when the records of `cases` follow line `from`. */
const recordedAs = (from: number, ...cases: string[]) =>
  parseTranscript(cases.flatMap((k) => RECORDS.filter((r) => r.case === k)).map((r) => JSON.stringify(r)))
    .map((e) => ({ ...e, id: e.id! + from }));
const typed = (i: number, afterLine: number, extra: Record<string, unknown> = {}) =>
  answer(i, { outcome: "terminal", afterLine, ...extra });
const enterRefused = (i: number, afterLine: number) =>
  answer(i, { success: false, outcome: "unsubmitted", afterLine, error: "Enter was not accepted", data: undefined });

describe("T4: a typed message is matched by order", () => {
  it("MAIN GUARD: every entry's text is nonsense; the rows clear oldest first, one each", async () => {
    const { c } = await mount([human(0, "old")]);
    for (const [i, text] of ["one", "two", "three"].entries()) {
      await type(c, text);
      await typed(i, 1);
    }
    await append(human(4, NONSENSE));
    expect(pendingTexts(c)).toEqual(["two", "three"]);
    await append({ id: 5, role: "assistant", text: "working" });
    expect(pendingTexts(c)).toEqual(["two", "three"]);
    await append(human(6, NONSENSE), human(7, NONSENSE));
    expect(pending(c)).toHaveLength(0);
  });

  it("only an entry at or after afterLine counts", async () => {
    const { c } = await mount([human(0, "old")]);
    await type(c, "hello");
    // Somebody typed in the real terminal between our send and our typing.
    await append(human(3, NONSENSE));
    await typed(0, 4);
    expect(pending(c)).toHaveLength(1);
    await append(human(4, NONSENSE));
    expect(pending(c)).toHaveLength(0);
  });

  it("without afterLine the page's own position counts; afterLine 0 takes the very first message", () => inTurn({
    "without afterLine it falls back to the position the page had when sending": async () => {
      const { c } = await mount([human(8, "old")]);
      await type(c, "hello");
      await answer(0, { outcome: "terminal" });
      await reload([human(2, NONSENSE), human(8, "old")]);
      expect(pending(c)).toHaveLength(1);
      await append(human(9, NONSENSE));
      expect(pending(c)).toHaveLength(0);
    },
    "a session with no transcript yet: afterLine 0 takes the very first message": async () => {
      const { c } = await mount();
      await type(c, "hello");
      await typed(0, 0);
      await reload([human(0, NONSENSE)]);
      expect(pending(c)).toHaveLength(0);
    },
  }, fresh));

  it("a socket and a terminal send pending together: each takes its own entry", async () => {
    const { c } = await mount();
    await type(c, "over the socket");
    await answer(0, { outcome: "held" });
    await type(c, "typed");
    await typed(1, 3);
    await append(human(5, NONSENSE));
    expect(pendingTexts(c)).toEqual(["over the socket"]);
    await append(human(6, NONSENSE, posts[0]!.body.sendId));
    expect(pending(c)).toHaveLength(0);
  });

  it("other senders' messages never clear a typed row", async () => {
    const { c } = await mount();
    await type(c, "hello");
    await typed(0, 0);
    for (const [i, kind] of ["peer", "status", "checkin", "task", "automated"].entries())
      await append({ id: 5 + i, role: "user", text: "hello", sender: { kind, name: "x" } });
    expect(pending(c)).toHaveLength(1);
  });
});

describe("T4: the entry arrives before the reply", () => {
  async function early() {
    const view = await mount([human(0, "old")]);
    await type(view.c, "hello");
    await append(human(5, NONSENSE));
    return view;
  }

  it("the row steps aside in the same render, and a terminal reply settles it", async () => {
    const { c, commits } = await early();
    await typed(0, 5);
    expect(pending(c)).toHaveLength(0);
    const seen = commits.slice(commits.findIndex((s) => s.pending === 1));
    expect(seen.filter((s) => s.pending + s.recorded !== 2)).toEqual([]);
    // Settled for good: the entry is spent, so the next send waits for its own.
    await type(c, "next");
    await typed(1, 5);
    expect(pendingTexts(c)).toEqual(["next"]);
  });

  it("a socket reply after an early entry: the row waits for its own id entry", () => inTurn({
    ...Object.fromEntries(["sent", "held"].map((outcome) => [
      `"${outcome}": the row comes back, until its own id entry arrives`, async () => {
        const { c } = await early();
        expect(pending(c)).toHaveLength(0);
        await answer(0, { outcome });
        expect(pendingTexts(c)).toEqual(["hello"]);
        await append(human(6, NONSENSE, posts[0]!.body.sendId));
        expect(pending(c)).toHaveLength(0);
      }
    ])),
    ...Object.fromEntries(["sent", "held"].map((outcome) => [
      `"${outcome}": the row stays away when its own id entry is already there`, async () => {
        const { c } = await early();
        await append(human(6, NONSENSE, posts[0]!.body.sendId));
        await answer(0, { outcome });
        expect(pending(c)).toHaveLength(0);
      }
    ])),
  }, fresh));

  it("a failed send comes back with its Retry: a guess never hides a failure", async () => {
    const { c } = await early();
    await lose(0);
    expect(pendingTexts(c)).toEqual(["hello"]);
    await retry(c);
    // The server had typed it: it repeats the first answer, and the row settles.
    await typed(1, 5, { repeat: true });
    expect(pending(c)).toHaveLength(0);
  });
});

describe("T4: real record shapes", () => {
  it("one message of each real record kind clears one row and leaves the next one pending", () => inTurn({
    ...Object.fromEntries(["line", "lines", "image", "queued", "command", "bash"].map((kind) => [
      `${kind}: one message clears one row and leaves the next one pending`, async () => {
        const { c } = await mount();
        const texts = kind === "command" ? ["/mcp", "/goal x"] : ["first", "second"];
        for (const [i, text] of texts.entries()) {
          await type(c, text);
          await typed(i, 10);
        }
        const entries = recordedAs(10, kind);
        expect(entries.length).toBeGreaterThan(0);
        await append(...entries);
        expect(pendingTexts(c)).toEqual([texts[1]!]);
      }
    ])),
  }, fresh));

  it("a command's record clears a command only, and typed text that looks like one is a message", () => inTurn({
    "a command's record never clears a message": async () => {
      const { c } = await mount();
      await type(c, "hello");
      await typed(0, 10);
      await append(...recordedAs(10, "command"));
      expect(pendingTexts(c)).toEqual(["hello"]);
    },
    "typed text that starts like a command record is a message, not a command": async () => {
      const { c } = await mount();
      await type(c, "/mcp");
      await typed(0, 10);
      await type(c, "hello");
      await typed(1, 10);
      await append({ ...human(12, "<command-name>/mcp</command-name> shows up raw") });
      expect(pendingTexts(c)).toEqual(["/mcp"]);
    },
    "a command that overtakes a queued message clears the command's row": async () => {
      const { c } = await mount();
      await type(c, "queued while busy");
      await typed(0, 10);
      await type(c, "/mcp");
      await typed(1, 10);
      await append(...recordedAs(10, "command"));
      expect(pendingTexts(c)).toEqual(["queued while busy"]);
    },
  }, fresh));

  it("commands, output and interrupts show under their own header, without tags", () => inTurn({
    "output and interrupt marks carry their own header, not You": async () => {
      const { c } = await mount();
      await append(...recordedAs(10, "command", "interrupt", "bash"));
      const headers = Array.from(c.querySelectorAll('[data-entry-key][data-role="user"]'), (el) => el.firstElementChild!.textContent);
      expect(headers).toEqual(["❯ You", "⚙ Command output", "⏹ Interrupted", "❯ You", "⚙ Command output"]);
    },
    "a command and a shell line show as typed, without tags": async () => {
      const { c } = await mount();
      await append(...recordedAs(10, "command", "bash"));
      const own = Array.from(c.querySelectorAll('[data-entry-key][data-role="user"]'), (el) => el.textContent!).filter((t) => t.startsWith("❯ You"));
      expect(own).toHaveLength(2);
      expect(own[0]).toContain("/mcp");
      expect(own[1]).toContain("!sample");
      expect(c.textContent).not.toMatch(/<\/?(?:command|bash-input|local-command)/);
      expect(recordedAs(10, "command", "bash").map((e) => teaserOf(e as any))).toContain("/mcp");
    },
  }, fresh));

  it("an interrupt marker is not a message", async () => {
    const { c } = await mount();
    await type(c, "waiting in the queue");
    await typed(0, 10);
    await append(...recordedAs(10, "interrupt"));
    expect(pending(c)).toHaveLength(1);
    await append(...recordedAs(11, "line"));
    expect(pending(c)).toHaveLength(0);
  });

  it("/model records nothing we show: a later message goes to its own row, not to /model's", async () => {
    const { c } = await mount();
    await type(c, "/model");
    await typed(0, 10);
    expect(recordedAs(10, "model")).toEqual([]);
    await type(c, "hello");
    await typed(1, 12);
    await append(...recordedAs(12, "line"));
    expect(pendingTexts(c)).toEqual(["/model"]);
  });

  it("/clear starts a new transcript: its row is done, and later sends match", async () => {
    const at = (path: string, entries: any[]) => ({ ...boot(entries), data: { ...boot(entries).data, transcriptPath: `/p/${path}.jsonl` } });
    const { c } = await mount();
    await act(() => { sse.current().push(at("old", [human(0, "old")])); }, 10);
    await type(c, "before");
    await typed(0, 1, { data: { success: true, sessionId: "old" } });
    await append(human(3, NONSENSE));
    await type(c, "/clear");
    await typed(1, 4, { data: { success: true, sessionId: "old" } });
    await act(() => { sse.current().push(at("new", recordedAs(5, "clear"))); }, 10);
    await type(c, "after");
    await typed(2, 8, { data: { success: true, sessionId: "new" } });
    // Line 3 was spent in the old transcript; in the new one numbers start over.
    await append(human(8, NONSENSE));
    expect(pendingTexts(c)).toEqual([]);
    await type(c, "low");
    await typed(3, 3, { data: { success: true, sessionId: "new" } });
    await reload([human(3, NONSENSE), ...recordedAs(5, "clear"), human(8, NONSENSE)]);
    expect(pendingTexts(c)).toEqual([]);
  });
});

describe('T4: "unsubmitted"', () => {
  it("says where the text is, offers no Retry, and clears when it is submitted there", async () => {
    const { c } = await mount([human(0, "old")]);
    await type(c, "hello");
    await enterRefused(0, 1);
    const row = pending(c)[0]!;
    expect(row.textContent).toContain("Typed into the terminal, but Enter was not accepted. Press Enter there.");
    expect(Array.from(row.querySelectorAll("button"), (b) => b.textContent)).toEqual(["Dismiss"]);
    await append(human(4, NONSENSE));
    expect(pending(c)).toHaveLength(0);
  });
});

/** A push with nothing new in the transcript, as each poll sends. */
const poll = (sends?: Record<string, string>) =>
  act(() => { sse.current().push({ success: true, append: true, appended: [], data: { ...boot().data, entries: undefined, sends } }); }, 10);
const after30s = () => act(() => { for (const run of waits.splice(0)) run(); }, 10);
const says = (c: HTMLElement, row = 0) => pending(c)[row]!.textContent!;
const button = (c: HTMLElement, name: string) =>
  Array.from(pending(c)[0]!.querySelectorAll("button")).find((b) => b.textContent === name);

describe("T5: held messages", () => {
  async function held() {
    const view = await mount([human(0, "old")]);
    await type(view.c, "hello");
    await answer(0, { outcome: "held" });
    return { ...view, id: posts[0]!.body.sendId as string };
  }

  it('say "queued" with no time limit, and become the message when delivered', async () => {
    const { c, id } = await held();
    expect(says(c)).toContain("queued");
    await poll({ [id]: "queued" });
    await after30s();
    expect(says(c)).toContain("queued");
    await append(human(9, NONSENSE, id));
    expect(pending(c)).toHaveLength(0);
  });

  it("discarded by Interrupt here: not delivered; Retry sends the same id and settles", async () => {
    const { c, id } = await held();
    await act(() => { sse.current().push({ success: true, append: true, appended: [], data: { ...boot().data, status: "busy" } }); }, 10);
    interruptAnswer = { success: true, turnStopped: true, via: "terminal", discarded: 1, discardedIds: [id] };
    await act(() => { (c.querySelector("#chat-interrupt") as HTMLButtonElement).click(); }, 30);
    expect(says(c)).toContain("not delivered");
    await act(() => { button(c, "Retry")!.click(); }, 10);
    expect(says(c)).toContain("sending");
    // A push from before the Retry must not undo it, nor may anyone's message hide it.
    await poll({ [id]: "discarded" });
    await append(human(5, NONSENSE));
    expect(says(c)).toContain("sending");
    expect(posts[1]!.body).toEqual(posts[0]!.body);
    await answer(1, { outcome: "sent" });
    await append(human(9, NONSENSE, id));
    expect(pending(c)).toHaveLength(0);
  });

  it("not delivered, elsewhere while the page only watches: says so, and Dismiss removes it", () => inTurn({
    ...Object.fromEntries(["discarded", "failed"].map((state) => [
      `${state} elsewhere while the page only watches: not delivered, and Dismiss removes it`, async () => {
        const { c, id } = await held();
        await poll({ [id]: "queued" });
        await poll({ [id]: state });
        expect(says(c)).toContain("not delivered");
        await after30s();
        expect(button(c, "Retry")).toBeDefined();
        await act(() => { button(c, "Dismiss")!.click(); }, 10);
        expect(pending(c)).toHaveLength(0);
      }
    ])),
  }, fresh));

  it("left the queue without a message appearing: sent, then the 30s line, then the message", async () => {
    const { c, id } = await held();
    await poll({ [id]: "queued" });
    await poll({});
    expect(says(c)).not.toContain("queued");
    await after30s();
    expect(says(c)).toContain("not shown in the transcript yet");
    await append(human(9, NONSENSE, id));
    expect(pending(c)).toHaveLength(0);
  });

  it("a push that knows nothing of a fresh hold, or an older server's, changes nothing", async () => {
    const { c } = await held();
    await poll({});
    await poll(undefined);
    expect(says(c)).toContain("queued");
  });

  it("a lost reply heals: the queue says it is held", async () => {
    const { c } = await mount();
    await type(c, "hello");
    await lose(0);
    await poll({ [posts[0]!.body.sendId]: "queued" });
    expect(says(c)).toContain("queued");
    expect(button(c, "Retry")).toBeUndefined();
  });
});

describe("T5: sent, but nothing in the transcript after 30s", () => {
  it("the row stays and says so, and a late message still replaces it", () => inTurn({
    ...Object.fromEntries(["sent", "terminal"].map((outcome) => [
      `${outcome}: the row stays and says so, and a late message still replaces it`, async () => {
        const { c } = await mount([human(0, "old")]);
        await type(c, "hello");
        await answer(0, { outcome });
        await after30s();
        expect(says(c)).toContain("Sent, not shown in the transcript yet.");
        await append(human(9, NONSENSE, outcome === "sent" ? posts[0]!.body.sendId : undefined));
        expect(pending(c)).toHaveLength(0);
      }
    ])),
  }, fresh));

  it("a prompt queued in the terminal past 30s takes its own message, not the next row's", async () => {
    const { c } = await mount();
    await type(c, "first");
    await typed(0, 1);
    await after30s();
    await type(c, "second");
    await typed(1, 1);
    await append(human(5, NONSENSE));
    expect(pendingTexts(c)).toEqual(["second"]);
  });

  it("Dismiss removes it", async () => {
    const { c } = await mount();
    await type(c, "hello");
    await typed(0, 1);
    await after30s();
    await act(() => { button(c, "Dismiss")!.click(); }, 10);
    expect(pending(c)).toHaveLength(0);
  });

  it("a bare command goes quietly; one with words of the person's stays, with a neutral line", async () => {
    const { c } = await mount();
    for (const [i, text] of ["/model", "/clear", "/plan rewrite the whole page"].entries()) {
      await type(c, text);
      await typed(i, 1);
    }
    await after30s();
    expect(pendingTexts(c)).toEqual(["/plan rewrite the whole page"]);
    expect(says(c)).toContain("A command may leave nothing in the transcript.");
  });
});

describe("T8: after /clear", () => {
  const P = "4242@Sat Dec 26 00:39:30 2026";
  const live = (id: string, entries: any[], over: Record<string, unknown> = {}) =>
    act(() => {
      sse.current().push({ ...boot(entries), append: false, appended: [], data: { ...boot(entries).data, sessionId: id, process: P, transcriptPath: `/p/${id}.jsonl`, ...over } });
    }, 10);
  const shown = (c: HTMLElement) => Array.from(c.querySelectorAll("[data-entry-key] .entry-body"), (el) => el.textContent);
  const streamUrls = () => sse.fetchCalls.map((f) => f.url).filter((u) => u.includes("/events")).map((u) => new URL(u, "http://x").searchParams);

  it("/clear settles its own row and the page follows the new transcript", () => inTurn({
    "shows only the new transcript, and sends to the session it shows": async () => {
      const { c } = await mount([human(0, "old zero")]);
      await live("s-old", [human(0, "old zero"), human(1, "old one")]);
      await type(c, "/clear");
      await answer(0, { outcome: "terminal", afterLine: 2, data: { success: true, sessionId: "s-old" } });
      expect(posts[0]!.body).toMatchObject({ name: "alpha", process: P });
      await live("s-new", [human(1, "new one")]);
      expect(shown(c)).toEqual(["new one"]);
      expect(pending(c)).toHaveLength(0);
      await type(c, "next");
      expect(posts[1]!.body).toMatchObject({ name: "s-new", process: P });
    },
    "a /clear whose reply comes last leaves no row either": async () => {
      const { c } = await mount();
      await live("s-old", [human(0, "old")]);
      await type(c, "/clear");
      await live("s-new", [human(3, "x")]);
      await answer(0, { outcome: "terminal", afterLine: 1, data: { success: true, sessionId: "s-old" } });
      expect(pending(c)).toHaveLength(0);
    },
  }, fresh));

  it("a row of the new transcript never shows the old one's tool output, though the line number is the same", async () => {
    const ran = (result: string) => ({ id: 0, role: "assistant", text: "ran it", tools: [{ id: result, name: "Bash", input: { command: "x" }, result }] });
    const { c } = await mount();
    const openFold = () => act(() => { (c.querySelector("[data-entry-key] summary") as HTMLElement).click(); }, 20);
    await live("s-old", [ran("OLD OUTPUT")]);
    await openFold();
    expect(c.textContent).toContain("OLD OUTPUT");
    await live("s-new", [ran("NEW OUTPUT")]);
    expect(c.textContent).not.toContain("OLD OUTPUT");
    await openFold();
    expect(c.textContent).toContain("NEW OUTPUT");
  });

  it("a message typed before /clear is never cleared by a line of the new transcript", async () => {
    const { c } = await mount();
    await live("s-old", [human(0, "old")]);
    await type(c, "typed before");
    await answer(0, { outcome: "terminal", afterLine: 1, data: { success: true, sessionId: "s-old" } });
    await live("s-new", [human(5, NONSENSE)]);
    expect(pendingTexts(c)).toEqual(["typed before"]);
  });

  it("a held message waits across /clear and becomes its message in the new transcript", async () => {
    const { c } = await mount();
    await live("s-old", [human(0, "old")]);
    await type(c, "hold me");
    await answer(0, { outcome: "held" });
    await live("s-new", [human(0, "x")], { sends: { [posts[0]!.body.sendId]: "queued" } });
    expect(pendingTexts(c)).toEqual(["hold me"]);
    await live("s-new", [human(0, "x"), human(5, "hold me", posts[0]!.body.sendId)], { sends: {} });
    expect(pending(c)).toHaveLength(0);
  });

  it("a reconnect names the process, so /clear in a hidden tab is found", async () => {
    await mount();
    await live("s-old", [human(0, "old")]);
    await act(() => { sse.current().pushRaw(": rotate\n\n"); sse.current().close(); }, 1500);
    expect(streamUrls().at(-1)!.get("process")).toBe(P);
    expect(streamUrls().at(-1)!.get("name")).toBe("alpha");
  });

  it("another process under the same name is not a /clear: the page keeps its own name", async () => {
    const { c } = await mount();
    await live("s-old", [human(0, "old")]);
    await live("s-other", [human(0, "other")], { process: "5000@later" });
    await type(c, "hi");
    expect(posts[0]!.body).toMatchObject({ name: "alpha", process: "5000@later" });
  });

  it("a frozen view (auto-scroll off) keeps its entries, but sends go to the live session", async () => {
    const { c } = await mount([human(0, "old")]);
    await live("s-old", [human(0, "old")]);
    await act(() => { (c.querySelector("#autoscroll") as HTMLInputElement).click(); }, 10);
    await live("s-new", [human(0, "new")]);
    expect(shown(c)).toEqual(["old"]);
    await type(c, "hi");
    expect(posts[0]!.body.name).toBe("s-new");
  });
});
