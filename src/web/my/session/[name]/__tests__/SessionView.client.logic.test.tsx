import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { label, decodeHtmlText, teaserOf, updateBar, isOwnMessage } from "../SessionView.client";
import { inTurn } from "../../../../../lib/__tests__/named-cases";

beforeEach(() => {
  // @ts-ignore
  if (!(globalThis as any).getComputedStyle) (globalThis as any).getComputedStyle = () => ({ borderTopWidth: "0", paddingTop: "0", getPropertyValue: () => "" });
});
afterEach(() => {
  // noop
});

describe("label", () => {
  it("the label names who wrote the entry; only the person's own is You", () => inTurn({
    "returns user label for user entries": () => {
      expect(label({ role: "user" } as any)).toBe("❯ You");
    },
    "labels a peer, report or notice by its sender, never You": () => {
      expect(label({ role: "user", sender: { kind: "human" } } as any)).toBe("❯ You");
      expect(label({ role: "user", sender: { kind: "peer", name: "use-code-cli-1225-1639" } } as any)).toBe("📨 From use-code-cli-1225-1639");
      expect(label({ role: "user", sender: { kind: "status", name: "w" } } as any)).toBe("⚙ Status report · w");
      expect(label({ role: "user", sender: { kind: "automated" } } as any)).toBe("🤖 Automated");
    },
    "isOwnMessage: only the person's user entries": () => {
      expect(isOwnMessage({ role: "user" } as any)).toBe(true);
      expect(isOwnMessage({ role: "user", sender: { kind: "task" } } as any)).toBe(false);
      expect(isOwnMessage({ role: "assistant" } as any)).toBe(false);
    },
    "returns recap label for system entries": () => {
      expect(label({ role: "system" } as any)).toBe("📋 Recap");
    },
    "returns agent label for assistant entries": () => {
      expect(label({ role: "assistant" } as any)).toBe("⏺ Agent");
    },
    "defaults to agent label when role is missing": () => {
      expect(label({} as any)).toBe("⏺ Agent");
    },
  }));
  it("the hero joins an agent label only, trimmed and never blank", () => inTurn({
    "adds the hero to an assistant label": () => {
      expect(label({ role: "assistant" } as any, "SARAH")).toBe(
        "⏺ Agent ( SARAH )"
      );
    },
    "adds the hero when the role is missing": () => {
      expect(label({} as any, "SARAH")).toBe("⏺ Agent ( SARAH )");
    },
    "ignores a blank hero": () => {
      expect(label({ role: "assistant" } as any, "  ")).toBe("⏺ Agent");
      expect(label({ role: "assistant" } as any, null)).toBe("⏺ Agent");
    },
    "normalizes hero whitespace": () => {
      expect(label({ role: "assistant" } as any, "  SARAH \n JAMES  ")).toBe(
        "⏺ Agent ( SARAH JAMES )"
      );
    },
    "keeps user and system labels unchanged when a hero is present": () => {
      expect(label({ role: "user" } as any, "SARAH")).toBe("❯ You");
      expect(label({ role: "system" } as any, "SARAH")).toBe("📋 Recap");
    },
  }));
});

describe("decodeHtmlText", () => {
  it("strips tags and decodes entities", () => inTurn({
    "strips html tags (replaced with space)": () => {
      expect(decodeHtmlText("<p>hello</p>")).toBe(" hello ");
    },
    "decodes named entities": () => {
      expect(decodeHtmlText("a &lt; b &amp; c &gt; d")).toBe("a < b & c > d");
    },
    "decodes numeric entities": () => {
      expect(decodeHtmlText("&#65;&#66;")).toBe("AB");
    },
    "decodes quotes and nbsp": () => {
      expect(decodeHtmlText("&quot;x&#39;y&nbsp;z")).toBe('"x\'y z');
    },
  }));
});

describe("teaserOf", () => {
  it("one line of text, from the text or the html, at most 200 chars", () => inTurn({
    "uses text when present and normalizes whitespace": () => {
      expect(teaserOf({ text: "  hello   world  " } as any)).toBe("hello world");
    },
    "falls back to decoded html": () => {
      expect(teaserOf({ html: "<p>hi &amp; bye</p>" } as any)).toBe("hi & bye");
    },
    "truncates to 200 chars": () => {
      expect(teaserOf({ text: "a".repeat(300) } as any).length).toBe(200);
    },
    "returns empty string for empty entry": () => {
      expect(teaserOf({} as any)).toBe("");
    },
  }));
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

  it("pins the latest own message scrolled past, or nothing", () => inTurn({
    "returns null for null root": () => {
      expect(updateBar(null, [], null)).toBeNull();
    },
    "returns null when no user entry has scrolled past": () => {
      const entries = [{ role: "user", text: "hi" }];
      const root = makeRoot([10]);
      expect(updateBar(root, entries as any, null)).toBeNull();
    },
    "picks the most recent user entry fully scrolled past": () => {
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
    },
    "never pins a peer message under the bar's \"You\"": () => {
      const entries = [
        { role: "user", text: "mine" },
        { role: "user", text: "from a peer", sender: { kind: "peer", name: "p" } },
      ];
      const res = updateBar(makeRoot([-10, -5]), entries as any, null);
      expect(res!.index).toBe(0);
      expect(res!.teaser).toBe("mine");
    },
    "uses dataset.role fallback for role detection": () => {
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
    },
  }));

  it("the same inputs keep the same bar and reference", () => inTurn({
    "is idempotent: the same inputs give the same bar on a repeat call (StrictMode calls setBar's updater twice)": () => {
      const entries = [{ role: "user", text: "first" }];
      const root = makeRoot([-5]);
      // Both calls get the state from before the update (null), as React's
      // double-invoked updater does; the second hits the scroll throttle.
      const first = updateBar(root, entries as any, null);
      const second = updateBar(root, entries as any, null);
      expect(first).toEqual({ index: 0, teaser: "first" });
      expect(second).toEqual(first);
      // Fed its own result, the throttle hit keeps the reference (no re-render).
      expect(updateBar(root, entries as any, second)).toBe(second);
    },
    "returns the same last reference when index unchanged": () => {
      const entries = [{ role: "user", text: "first" }];
      const root = makeRoot([-5]);
      const last = { index: 0, teaser: "first" };
      const res = updateBar(root, entries as any, last as any);
      expect(res).toBe(last);
    },
  }));

  it("the scroll edge: the viewport top, or the context bar's bottom", () => inTurn({
    "with no context bar, uses the viewport top (0) as the scroll edge regardless of container position": () => {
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
    },
    "counts an entry whose bottom is under the covered edge (pinned bar + context bar) as past": () => {
      const entries = [{ role: "user", text: "hidden under the bars" }] as any;
      // Phone: 48px pinned bar + 32px context bar = edge 80.
      expect(updateBar(rootUnderBar([60], 80).root, entries, null)).toEqual({ index: 0, teaser: "hidden under the bars" });
      expect(updateBar(rootUnderBar([80], 80).root, entries, null)).toEqual({ index: 0, teaser: "hidden under the bars" });
      // Still showing below the stack: not past.
      expect(updateBar(rootUnderBar([81], 80).root, entries, null)).toBeNull();
    },
    "at lg+ the edge is the context bar alone (stuck at the top: bottom 32)": () => {
      const entries = [{ role: "user", text: "a" }, { role: "user", text: "b" }] as any;
      const res = updateBar(rootUnderBar([20, 40], 32).root, entries, null);
      expect(res).toEqual({ index: 0, teaser: "a" });
    },
    "the covered edge never goes above the viewport top, and the throttle skips the layout read": () => {
      const entries = [{ role: "user", text: "a" }] as any;
      // A bar measured above the viewport (bottom < 0) clamps to edge 0.
      expect(updateBar(rootUnderBar([-1], -40).root, entries, null)).toEqual({ index: 0, teaser: "a" });
      expect(updateBar(rootUnderBar([-20], -40).root, entries, null)).toEqual({ index: 0, teaser: "a" });
      const below = rootUnderBar([10], -40);
      expect(updateBar(below.root, entries, null)).toBeNull();
      // Same scroll position: the repeat call (StrictMode) reads no layout and
      // returns the same bar.
      const first = rootUnderBar([60], 80);
      const a = updateBar(first.root, entries, null);
      const b = updateBar(first.root, entries, null);
      expect(first.reads()).toBe(1);
      expect(b).toEqual(a);
    },
  }));

  // T12: below lg the pinned nav bar (--sidebar-pin-h) and the sticky context
  // bar under it cover the top of the viewport. An entry hidden under them is
  // already out of sight: the edge is the context bar's bottom, read from layout.
  function rootUnderBar(entryBottoms: number[], barBottom: number) {
    const root = makeRoot(entryBottoms);
    let reads = 0;
    root.querySelector = (sel: string) =>
      sel === "#context-bar"
        ? { getBoundingClientRect: () => (reads++, { top: barBottom - 32, bottom: barBottom }) }
        : null;
    return { root, reads: () => reads };
  }

});
