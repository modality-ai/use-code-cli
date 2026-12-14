import { afterAll, describe, expect, it } from "bun:test";
import { bunMockModule } from "modality-bun-kit";
import React from "react";
import { render, act } from "reshow-unit";
import { cleanup } from "@testing-library/react";

// Count every SSE connection the page opens, and keep the streams inert.
const connectCalls: string[] = [];
const resetSse = await bunMockModule(
  new URL("../../../sse-stream", import.meta.url).pathname,
  () => ({
    connectSseStream: (url: string) => {
      connectCalls.push(url);
      return () => {};
    },
  }),
);

const { default: SessionView } = await import("../SessionView.client");
const { defaultLayout } = await import("../../../../../lib/layout/default-layout");
const { injectBlockProps } = await import("../../../../../lib/layout/data");
const { sessionBlockProps } = await import("../session-block-props");

const pageData = (initial: any) => ({
  success: true,
  data: { name: "alpha", sessionId: "s1", cwd: "/repo/x", ...initial },
});
// The page as the server serves it: layout with its real props injected, so
// the layout's blocks draw markers instead of inert fallback copies.
const servedLayout = (initial: any) =>
  injectBlockProps(defaultLayout, {
    ...sessionBlockProps("alpha", pageData(initial), initial?.peers),
    composer: { pinned: true },
  });
// The layout's blocks are lazy mods: warm the ones these tests look for.
await import("../../../../../mods/session-switcher.mod");
await import("../../../../../mods/composer.mod");

afterAll(() => {
  cleanup();
  resetSse();
});

describe("chat page stream count", () => {
  it("opens exactly one long-lived SSE stream (the session stream, with peers)", async () => {
    connectCalls.length = 0;
    render(
      <SessionView
        name="Debug --init"
        initial={{ success: true, data: { name: "Debug --init", entries: [], online: true, status: "idle", cwd: "/repo/x", sessionId: "s1" } } as any}
      />,
    );
    await act();
    expect(connectCalls).toHaveLength(1);
    expect(connectCalls[0]).toContain("/my/api/session/events");
    expect(connectCalls[0]).toContain("peers=1");
    expect(connectCalls.some((u) => u.includes("/my/api/sessions/events"))).toBe(false);
  });
});

describe("switcher chips before the stream answers", () => {
  const PEERS = [
    { sessionId: "s1", name: "alpha", cwd: "/repo/x", status: "idle", hero: "SARAH" },
    { sessionId: "s2", name: "beta", cwd: "/repo/x", status: "busy", hero: "JAMES" },
  ];

  it("renders the SSR peer list, so chips do not wait for the first push", async () => {
    connectCalls.length = 0;
    const { container } = render(
      <SessionView
        name="alpha"
        initial={{ success: true, data: { name: "alpha", entries: [], online: true, status: "idle", cwd: "/repo/x", sessionId: "s1", projectSize: 2, peers: PEERS } } as any}
        layout={servedLayout({ entries: [], online: true, status: "idle", projectSize: 2, peers: PEERS })}
      />,
    );
    await act();
    // The stream is inert here: anything on screen came from the SSR props.
    // Scope to the session strip: the page also draws the global nav, whose
    // items are not session chips.
    const strip = [...container.querySelectorAll("nav")].find((n) => n.textContent?.includes("alpha")) as HTMLElement;
    const chips = strip.querySelectorAll("ul li");
    expect(chips.length).toBe(2);
    expect(container.textContent).toContain("beta");
  });

  it("falls back to placeholders when the page shipped no peers", async () => {
    connectCalls.length = 0;
    const { container } = render(
      <SessionView
        name="alpha"
        initial={{ success: true, data: { name: "alpha", entries: [], online: true, status: "idle", cwd: "/repo/x", sessionId: "s1", projectSize: 2 } } as any}
      />,
    );
    await act();
    expect(container.textContent).not.toContain("beta");
  });
});
