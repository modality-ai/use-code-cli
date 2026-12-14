import { describe, expect, it } from "bun:test";
import { clearBlockProps, injectBlockProps, reconcileLayout, screenBlockIds } from "../layout/data";
import { defaultLayout } from "../layout/default-layout";
import { blocksOf } from "../layout/validate";
import { loadScreenLayout } from "../web/layout-screen";

const block = (layout: typeof defaultLayout, id: string) => blocksOf(layout.root).find((b) => b.id === id)!;

describe("injectBlockProps", () => {
  it("replaces only the addressed block's props and leaves the tree alone", () => {
    const next = injectBlockProps(defaultLayout, { "sessions-list": { sessions: [{ name: "real-session" }] } });
    expect(block(next, "sessions-list").content.props).toMatchObject({ sessions: [{ name: "real-session" }] });
    // Neighbours keep their props; structure is identical.
    expect(block(next, "session-avatar").content.props).toEqual(block(defaultLayout, "session-avatar").content.props);
    expect(block(next, "sessions-list").content.mod).toBe("sessions-list");
    expect(blocksOf(next.root).map((b) => b.id)).toEqual(blocksOf(defaultLayout.root).map((b) => b.id));
  });

  it("replaces the props outright: the demo values never leak into a real page", () => {
    const next = injectBlockProps(defaultLayout, { "sessions-list": { heading: "Live" } });
    expect(block(next, "sessions-list").content.props).toEqual({ heading: "Live" });
    // Blocks the caller has no data for keep the default's props.
    expect(block(next, "context-bar").content.props).toEqual(block(defaultLayout, "context-bar").content.props);
  });

  it("is a no-op with no overrides, and never mutates the input", () => {
    expect(injectBlockProps(defaultLayout, {})).toBe(defaultLayout);
    const before = JSON.stringify(defaultLayout);
    injectBlockProps(defaultLayout, { statusbar: { state: "changed" } });
    expect(JSON.stringify(defaultLayout)).toBe(before);
  });
});

describe("injectBlockProps after screen routing", () => {
  it("never leaves the demo props of an off-screen child in a routed page", () => {
    // loadScreenLayout is the server render: it routes the screen, then injects.
    const { layout } = loadScreenLayout("sessions", { "sessions-list": { sessions: [] } });
    // The visible screen's demo list is gone from the shown block.
    expect(block(layout, "sessions-list").content.props).toEqual({ sessions: [] });
    // The session screen's blocks are hidden, so an override never lands on
    // them (they render nothing on this screen).
    expect(block(layout, "session-header").content.props).toEqual({});
    // The visible child is the sessions screen.
    expect(blocksOf(layout.root).map((b) => b.id)).toContain("sessions-list");
  });

  it("skips a hidden node: an override never lands on one", () => {
    const hidden = { ...defaultLayout, root: { ...defaultLayout.root, hidden: true } };
    expect(injectBlockProps(hidden, { "sessions-list": { sessions: [] } })).toEqual(hidden);
    // The routed session screen is hidden on /my/sessions: its blocks keep
    // their props instead of taking the session page's overrides.
    const routed = loadScreenLayout("sessions", { "context-bar": { teaser: "y" } }).layout;
    expect(block(routed, "context-bar").content.props).toEqual({});
  });
});

describe("reconcileLayout", () => {
  it("keeps the server-injected props when the stream pushes the empty disk layout", () => {
    // What /my/sessions boots with: the server's layout with the real list.
    const serverLayout = loadScreenLayout("sessions", {
      "sessions-list": { heading: "Sessions", sessions: [{ name: "live-session", status: "busy" }] },
    }).layout;
    // What the SSE connect push delivers: the layout as stored, props {}.
    const fromDisk = { ...defaultLayout };
    const next = reconcileLayout(serverLayout, fromDisk);
    expect(block(next, "sessions-list").content.props).toEqual({
      heading: "Sessions",
      sessions: [{ name: "live-session", status: "busy" }],
    });
  });

  it("keeps the session page's injected hero and header across a push", () => {
    const serverLayout = loadScreenLayout("session", {
      "session-header": { hero: "SARAH", branch: "main", cwd: "/repo" },
      "session-avatar": { hero: "SARAH", status: "idle" },
    }).layout;
    const next = reconcileLayout(serverLayout, defaultLayout);
    expect(block(next, "session-header").content.props).toMatchObject({ hero: "SARAH", branch: "main" });
    expect(block(next, "session-avatar").content.props).toMatchObject({ hero: "SARAH" });
  });

  it("takes the pushed structure and any real props the disk layout carries", () => {
    const current = loadScreenLayout("sessions", { "sessions-list": { sessions: [{ name: "old" }] } }).layout;
    // A saved file that really has props wins over the boot values.
    const saved = injectBlockProps(defaultLayout, { "sessions-list": { sessions: [{ name: "new" }] } });
    const next = reconcileLayout(current, saved);
    expect(block(next, "sessions-list").content.props).toEqual({ sessions: [{ name: "new" }] });
    // And a block only in the push starts from the push's own props.
    expect(block(next, "composer").content.mod).toBe("composer");
  });

  it("is data only: props are copied, never executed", () => {
    const current = loadScreenLayout("sessions", { "sessions-list": { heading: "${process.exit(1)}" } }).layout;
    let ran = false;
    const evil = { toString: () => { ran = true; return "x"; } };
    const next = reconcileLayout(current, { ...defaultLayout, name: evil as never });
    expect((block(next, "sessions-list").content.props as Record<string, unknown>).heading).toBe("${process.exit(1)}");
    expect(ran).toBe(false);
  });
});

describe("clearBlockProps", () => {
  it("empties the addressed blocks' props and keeps the blocks", () => {
    const filled = injectBlockProps(defaultLayout, { "context-bar": { teaser: "hi" }, "session-header": { hero: "SARAH" } });
    const next = clearBlockProps(filled, ["context-bar"]);
    expect(block(next, "context-bar").content.props).toEqual({});
    expect(block(next, "context-bar").content.mod).toBe("context-bar");
    expect(block(next, "session-header").content.props).toEqual({ hero: "SARAH" });
  });
});

describe("screenBlockIds", () => {
  it("lists the blocks of the screen's stack child only", () => {
    expect(screenBlockIds(defaultLayout, "sessions")).toEqual(["sessions-list"]);
    expect(screenBlockIds(defaultLayout, "session")).toContain("session-header");
    expect(screenBlockIds(defaultLayout, "session")).not.toContain("sessions-list");
    expect(screenBlockIds(defaultLayout, "nope")).toEqual([]);
  });
});

describe("the default layout", () => {
  it("carries no demo values: every route injects its own data", () => {
    const json = JSON.stringify(defaultLayout);
    for (const demo of ["other-session", "Peter", "The pinned message", "Waiting for you to approve"]) {
      expect(json).not.toContain(demo);
    }
  });
});
