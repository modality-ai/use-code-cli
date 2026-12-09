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
