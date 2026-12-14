import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { label, decodeHtmlText, teaserOf, updateBar, followScroll, PIN_SLACK } from "../SessionView.client";

beforeEach(() => {
  // @ts-ignore
  if (!(globalThis as any).getComputedStyle) (globalThis as any).getComputedStyle = () => ({ borderTopWidth: "0", paddingTop: "0", getPropertyValue: () => "" });
});
afterEach(() => {
  // noop
});

describe("label", () => {
  it("returns user label for user entries", () => {
    expect(label({ role: "user" } as any)).toBe("❯ You");
  });
  it("returns recap label for system entries", () => {
    expect(label({ role: "system" } as any)).toBe("📋 Recap");
  });
  it("returns agent label for assistant entries", () => {
    expect(label({ role: "assistant" } as any)).toBe("⏺ Agent");
  });
  it("defaults to agent label when role is missing", () => {
    expect(label({} as any)).toBe("⏺ Agent");
  });
  it("adds the hero to an assistant label", () => {
    expect(label({ role: "assistant" } as any, "SARAH")).toBe(
      "⏺ Agent ( SARAH )"
    );
  });
  it("adds the hero when the role is missing", () => {
    expect(label({} as any, "SARAH")).toBe("⏺ Agent ( SARAH )");
  });
  it("ignores a blank hero", () => {
    expect(label({ role: "assistant" } as any, "  ")).toBe("⏺ Agent");
    expect(label({ role: "assistant" } as any, null)).toBe("⏺ Agent");
  });
  it("normalizes hero whitespace", () => {
    expect(label({ role: "assistant" } as any, "  SARAH \n JAMES  ")).toBe(
      "⏺ Agent ( SARAH JAMES )"
    );
  });
  it("keeps user and system labels unchanged when a hero is present", () => {
    expect(label({ role: "user" } as any, "SARAH")).toBe("❯ You");
    expect(label({ role: "system" } as any, "SARAH")).toBe("📋 Recap");
  });
});

describe("decodeHtmlText", () => {
  it("strips html tags (replaced with space)", () => {
    expect(decodeHtmlText("<p>hello</p>")).toBe(" hello ");
  });
  it("decodes named entities", () => {
    expect(decodeHtmlText("a &lt; b &amp; c &gt; d")).toBe("a < b & c > d");
  });
  it("decodes numeric entities", () => {
    expect(decodeHtmlText("&#65;&#66;")).toBe("AB");
  });
  it("decodes quotes and nbsp", () => {
    expect(decodeHtmlText("&quot;x&#39;y&nbsp;z")).toBe('"x\'y z');
  });
});

describe("teaserOf", () => {
  it("uses text when present and normalizes whitespace", () => {
    expect(teaserOf({ text: "  hello   world  " } as any)).toBe("hello world");
  });
  it("falls back to decoded html", () => {
    expect(teaserOf({ html: "<p>hi &amp; bye</p>" } as any)).toBe("hi & bye");
  });
  it("truncates to 200 chars", () => {
    expect(teaserOf({ text: "a".repeat(300) } as any).length).toBe(200);
  });
  it("returns empty string for empty entry", () => {
    expect(teaserOf({} as any)).toBe("");
  });
});

describe("updateBar", () => {
  function makeRoot(bottoms: number[]) {
    const els = bottoms.map((b) => ({
      offsetTop: b,
      offsetHeight: 0,
      dataset: {} as any,
    }));
    const root: any = {
      querySelectorAll: (_sel: string) => ({
        length: els.length,
        item: (i: number) => els[i] ?? null,
      }) as any,
    };
    return root;
  }

  it("returns null for null root", () => {
    expect(updateBar(null, [], null)).toBeNull();
  });

  it("returns null when no user entry has scrolled past", () => {
    const entries = [{ role: "user", text: "hi" }];
    const root = makeRoot([10]);
    expect(updateBar(root, entries as any, null)).toBeNull();
  });

  it("picks the most recent user entry fully scrolled past", () => {
    const entries = [
      { role: "user", text: "first" },
      { role: "assistant", text: "reply" },
      { role: "user", text: "second" },
    ];
    const root = makeRoot([ -5, 50, -10 ]);
    const res = updateBar(root, entries as any, null);
    expect(res).not.toBeNull();
    expect(res!.index).toBe(2);
    expect(res!.teaser).toBe("second");
  });

  it("returns the same last reference when index unchanged", () => {
    const entries = [{ role: "user", text: "first" }];
    const root = makeRoot([-5]);
    const last = { index: 0, teaser: "first" };
    const res = updateBar(root, entries as any, last as any);
    expect(res).toBe(last);
  });

  it("uses dataset.role fallback for role detection", () => {
    const el: any = {
      offsetTop: -5,
      offsetHeight: 0,
      dataset: { role: "user" },
    };
    const root: any = {
      querySelectorAll: () => ({ length: 1, item: () => el }),
    };
    const entries = [{}] as any;
    const res = updateBar(root, entries, null);
    expect(res).not.toBeNull();
    expect(res!.index).toBe(0);
  });

  it("uses viewport top (0) as the scroll edge regardless of container position", () => {
    // An entry whose bottom sits between the viewport top (0) and the
    // container's top must NOT count as scrolled past under the new semantics.
    const elBetween: any = {
      offsetTop: 50,
      offsetHeight: 0,
      dataset: {} as any,
    };
    const rootBetween: any = {
      querySelectorAll: () => ({ length: 1, item: () => elBetween }),
    };
    const entries = [{ role: "user", text: "hi" }] as any;
    expect(updateBar(rootBetween, entries, null)).toBeNull();

    // An entry whose bottom is at/above the viewport top counts as scrolled past.
    const elPast: any = {
      offsetTop: -5,
      offsetHeight: 0,
      dataset: {} as any,
    };
    const rootPast: any = {
      querySelectorAll: () => ({ length: 1, item: () => elPast }),
    };
    const res = updateBar(rootPast, entries, null);
    expect(res).not.toBeNull();
    expect(res!.index).toBe(0);
  });
});

describe("updateBar on the layout's own scroller", () => {
  // In layout mode the transcript block scrolls, not the page: window.scrollY
  // never changes, so the bar must key on the block's scrollTop and compare
  // rows against the block's top (offsetTop is measured from an offset parent
  // the scroll never moves).
  function makeRoot(scroller: any, bottoms: number[], roles: string[] = []) {
    const els = bottoms.map((b, i) => ({
      offsetTop: b,
      offsetHeight: 0,
      dataset: { role: roles[i] ?? "user" } as any,
      getBoundingClientRect: () => ({ bottom: b }) as any,
    }));
    const root: any = {
      querySelectorAll: () => ({ length: els.length, item: (i: number) => els[i] ?? null }) as any,
      closest: () => scroller,
    };
    return root;
  }

  it("picks a user entry scrolled past the block's top", () => {
    const scroller = { scrollTop: 500, getBoundingClientRect: () => ({ top: 100 }) };
    const root = makeRoot(scroller, [50, 90, 500], ["user", "user", "assistant"]);
    expect(updateBar(root, [{ role: "user", text: "a" }, { role: "user", text: "b" }, { role: "assistant", text: "c" }] as any, null)).toEqual({ index: 1, teaser: "b" });
  });

  it("re-evaluates when the block scrolls, since the window does not move", () => {
    const scroller = { scrollTop: 0, getBoundingClientRect: () => ({ top: 100 }) };
    // One row, 500px tall, starting at the block's top: its bottom is past the
    // block's top only after the user has scrolled past it.
    const rowTop = 100;
    const row = { dataset: { role: "user" }, getBoundingClientRect: () => ({ bottom: rowTop + 500 - scroller.scrollTop }) };
    const root: any = { querySelectorAll: () => ({ length: 1, item: () => row }), closest: () => scroller };
    const entries = [{ role: "user", text: "a" }] as any;
    expect(updateBar(root, entries, null)).toBeNull();
    scroller.scrollTop = 700;
    expect(updateBar(root, entries, null)).toEqual({ index: 0, teaser: "a" });
  });
});

describe("followScroll", () => {
  // (a) initial pin: a scroller at its end is pinned
  it("is pinned when the transcript is at the bottom", () => {
    expect(followScroll({ scrollTop: 500, scrollHeight: 900, clientHeight: 400 })).toBe(true);
  });

  // (b) follow while pinned: a few pixels of drift (a streamed row landing)
  // still counts as the bottom
  it("stays pinned within the slack of the bottom", () => {
    expect(followScroll({ scrollTop: 500 - PIN_SLACK + 1, scrollHeight: 900, clientHeight: 400 })).toBe(true);
  });

  // (c) no follow after scrolling up
  it("releases once the user is far from the bottom", () => {
    expect(followScroll({ scrollTop: 100, scrollHeight: 900, clientHeight: 400 })).toBe(false);
    expect(followScroll({ scrollTop: 0, scrollHeight: 12000, clientHeight: 500 })).toBe(false);
  });

  // (d) toggle off/on: re-pinning is "scroll to the bottom", which the
  // scroll position then reports
  it("is pinned again once the scroller is back at the bottom", () => {
    const up = { scrollTop: 100, scrollHeight: 900, clientHeight: 400 };
    const down = { scrollTop: 500, scrollHeight: 900, clientHeight: 400 };
    expect(followScroll(up)).toBe(false);
    expect(followScroll(down)).toBe(true);
  });

  // (e) switching sessions re-pins: a fresh scroller (or a landed bottom) is
  // pinned regardless of where the previous session was left
  it("treats a landed bottom as pinned even right after a release", () => {
    const released = { scrollTop: 0, scrollHeight: 900, clientHeight: 400 };
    const landed = { scrollTop: 900, scrollHeight: 900, clientHeight: 400 };
    expect(followScroll(released)).toBe(false);
    expect(followScroll(landed)).toBe(true);
  });
});
