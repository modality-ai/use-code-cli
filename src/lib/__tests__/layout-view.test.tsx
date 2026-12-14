import { describe, expect, it } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { LayoutNodeView } from "../web/layout-view";
import { ModErrorBoundary, ModHost, modNames } from "../web/mods";
import { PageSlotsContext } from "../web/layout-screen";
import SessionTranscript from "../../mods/session-transcript.mod";
import StatusBar from "../../mods/statusbar.mod";
import ContextBarMod from "../../mods/context-bar.mod";
import { defaultLayout } from "../layout/default-layout";
import type { LayoutNode } from "../layout/types";

const node = (n: LayoutNode, breakpoint = -1) => renderToStaticMarkup(<LayoutNodeView node={n} breakpoint={breakpoint} />);

const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

describe("LayoutNodeView", () => {
  it("renders blocks with their id and the mod's output", () => {
    const html = node({ type: "block", id: "b1", content: { mod: "placeholder", props: { text: "Hello" } } });
    expect(html).toContain('data-layout-block="b1"');
    expect(text(html)).toBe("Hello");
  });

  it("renders containers recursively, skipping hidden children", () => {
    const root: LayoutNode = {
      type: "row",
      id: "r",
      children: [
        { type: "block", id: "visible", content: { mod: "placeholder", props: { text: "A" } } },
        { type: "block", id: "gone", hidden: true, content: { mod: "placeholder", props: { text: "B" } } },
      ],
    };
    const html = node(root);
    expect(html).toContain('data-layout-kind="row"');
    expect(html).toContain("A");
    expect(html).not.toContain("B");
  });

  it("applies a responsive hidden rule at the right breakpoint", () => {
    const n: LayoutNode = {
      type: "block",
      id: "nav",
      hidden: true,
      responsive: [{ from: "lg", hidden: false }],
      content: { mod: "placeholder", props: { text: "nav" } },
    };
    expect(text(node(n, 1))).toBe("");
    expect(text(node(n, 2))).toBe("nav");
  });

  it("sizes px on the child and weight as a flex share", () => {
    const px = node({ type: "block", id: "a", size: { px: 200 }, content: { mod: "placeholder" } });
    expect(px).toContain("200px");
    const container = node({ type: "row", id: "r", children: [{ type: "block", id: "w", size: { weight: 2 }, content: { mod: "placeholder" } }] });
    expect(container).toContain("flex:2 1 0%");
  });

  it("a stack is a single-cell grid", () => {
    const html = node({ type: "stack", id: "s", children: [{ type: "block", id: "one", content: { mod: "placeholder" } }] });
    expect(html).toContain("display:grid");
  });

  it("draws a divider for a sibling that asks for one", () => {
    const html = node({
      type: "column",
      id: "c",
      children: [
        { type: "block", id: "a", content: { mod: "placeholder" } },
        { type: "block", id: "b", divider: true, content: { mod: "placeholder" } },
      ],
    });
    expect(html).toContain("data-layout-divider");
  });

  it("the whole default layout renders", () => {
    const html = node(defaultLayout.root, 2);
    expect(html).toContain('data-layout-kind="row"');
    expect(html).toContain('data-layout-block="session-transcript"');
  });
});

describe("ModHost", () => {
  it("lists the registered mods and shows a helpful card for an unknown one", () => {
    const html = renderToStaticMarkup(<ModHost mod="nope" blockId="b" props={{}} />);
    expect(html).toContain('role="alert"');
    expect(html).toContain("Unknown mod");
    expect(html).toContain(modNames().join(", "));
  });

  it("renders a known mod", () => {
    const html = renderToStaticMarkup(<ModHost mod="placeholder" blockId="b" props={{ text: "ok" }} />);
    expect(text(html)).toBe("ok");
  });

  it("an error boundary around a throwing mod shows the card and reports the error", () => {
    const Boom = () => {
      throw new Error("kaboom");
    };
    // Server rendering rethrows (React has no commit phase to recover in); the
    // browser keeps the rest of the layout, which is the behaviour under test
    // in ModErrorBoundary: getDerivedStateFromError renders the card instead.
    expect(() => renderToStaticMarkup(<ModErrorBoundary mod="boom" blockId="b" props={{}}><Boom /></ModErrorBoundary>)).toThrow("kaboom");
    const state = ModErrorBoundary.getDerivedStateFromError(new Error("kaboom"));
    expect(state).toEqual({ error: "kaboom" });
  });
});

describe("layout blocks that carry page structure", () => {
  // Mods are lazy in the registry (they settle during SSR), so these render the
  // mod components directly instead of going through ModHost.
  it("the transcript block is a log region that does not scroll on its own", () => {
    // The page is the only scroller (V12): a nested overflow-y-auto here is
    // what let the transcript scroll while the composer stayed behind.
    const html = renderToStaticMarkup(<SessionTranscript props={{}} />);
    expect(html).toContain('id="message-window"');
    expect(html).toContain('role="log"');
    expect(html).toContain('aria-label="Session transcript"');
    expect(html).not.toContain("overflow-y-auto");
    // No tab stop either: PageDown scrolls the page this region lives in, and
    // a non-scrolling div has nothing to focus for.
    expect(html).not.toContain("tabindex");
  });

  it("the statusbar block is the page's slot: it draws what the page hands it", () => {
    const html = renderToStaticMarkup(
      <PageSlotsContext.Provider value={{ "session-state": <span id="session-state">live</span> }}>
        <StatusBar props={{ slot: true }} />
      </PageSlotsContext.Provider>
    );
    expect(html).toContain('id="session-state"');
    expect(text(html)).toBe("live");
  });

  it("the statusbar block is a placeholder when the page provides nothing", () => {
    const html = renderToStaticMarkup(<StatusBar props={{ slot: true }} />);
    expect(html).toContain("data-session-state-slot");
    expect(html).not.toContain("live");
  });

  it("the context-bar block draws the page's live bar when there is one", () => {
    const html = renderToStaticMarkup(
      <PageSlotsContext.Provider value={{ "context-bar": <div id="context-bar">pinned</div> }}>
        <ContextBarMod props={{ teaser: "stale" }} />
      </PageSlotsContext.Provider>
    );
    expect(text(html)).toBe("pinned");
    expect(text(html)).not.toContain("stale");
  });
});
