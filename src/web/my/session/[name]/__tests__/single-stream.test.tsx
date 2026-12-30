import { afterAll, describe, expect, it } from "bun:test";
import { bunMockModule } from "modality-bun-kit";
import React from "react";
import { render, act, cleanIt } from "reshow-unit";

// Count every SSE connection the page opens, and keep the streams inert.
import { inTurn } from "../../../../../lib/__tests__/named-cases";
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

afterAll(() => {
  cleanIt({ withoutJsdom: true });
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

  it("shows the page's own peer list, or placeholders without one", () => inTurn({
    "renders the SSR peer list, so chips do not wait for the first push": async () => {
      connectCalls.length = 0;
      const { container } = render(
        <SessionView
          name="alpha"
          initial={{ success: true, data: { name: "alpha", entries: [], online: true, status: "idle", cwd: "/repo/x", sessionId: "s1", projectSize: 2, peers: PEERS } } as any}
        />,
      );
      await act();
      // The stream is inert here: anything on screen came from the SSR props.
      const chips = container.querySelectorAll("nav ul li");
      expect(chips.length).toBe(2);
      expect(container.textContent).toContain("beta");
    },
    "falls back to placeholders when the page shipped no peers": async () => {
      connectCalls.length = 0;
      const { container } = render(
        <SessionView
          name="alpha"
          initial={{ success: true, data: { name: "alpha", entries: [], online: true, status: "idle", cwd: "/repo/x", sessionId: "s1", projectSize: 2 } } as any}
        />,
      );
      await act();
      expect(container.textContent).not.toContain("beta");
    },
  }, () => cleanIt({ withoutJsdom: true })));

});
