import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { label, decodeHtmlText, teaserOf, updateBar, isOwnMessage } from "../SessionView.client";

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
  it("labels a peer, report or notice by its sender, never You", () => {
    expect(label({ role: "user", sender: { kind: "human" } } as any)).toBe("❯ You");
    expect(label({ role: "user", sender: { kind: "peer", name: "use-code-cli-1225-1639" } } as any)).toBe("📨 From use-code-cli-1225-1639");
    expect(label({ role: "user", sender: { kind: "status", name: "w" } } as any)).toBe("⚙ Status report · w");
    expect(label({ role: "user", sender: { kind: "automated" } } as any)).toBe("🤖 Automated");
  });
  it("isOwnMessage: only the person's user entries", () => {
    expect(isOwnMessage({ role: "user" } as any)).toBe(true);
    expect(isOwnMessage({ role: "user", sender: { kind: "task" } } as any)).toBe(false);
    expect(isOwnMessage({ role: "assistant" } as any)).toBe(false);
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

  it("never pins a peer message under the bar's \"You\"", () => {
    const entries = [
      { role: "user", text: "mine" },
      { role: "user", text: "from a peer", sender: { kind: "peer", name: "p" } },
    ];
    const res = updateBar(makeRoot([-10, -5]), entries as any, null);
    expect(res!.index).toBe(0);
    expect(res!.teaser).toBe("mine");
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
