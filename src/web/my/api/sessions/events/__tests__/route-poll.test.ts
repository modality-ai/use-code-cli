import { afterAll, describe, expect, it } from "bun:test";
import { bunMockModule } from "modality-bun-kit";
import { SESSIONS_EVENTS_POLL_INTERVAL_MS } from "../../../../../../config/constants";

interface Captured {
  pollIntervalMs?: number;
  watchDirs?: string[];
  payload: () => Promise<unknown> | unknown;
}

let captured: Captured | null = null;
const resetSse = await bunMockModule(
  new URL("../../../../../../lib/sse", import.meta.url).pathname,
  () => ({
    sseResponse: (_req: Request, options: Captured) => {
      captured = options;
      return new Response("data: {}\n\n", { headers: { "Content-Type": "text/event-stream" } });
    },
  }),
);

const { GET } = await import("../route");

afterAll(() => resetSse());

describe("sessions events route poll interval", () => {
  it("uses the longer safety-net poll while keeping fs watchers", async () => {
    await GET(new Request("http://localhost/my/api/sessions/events"));
    expect(captured).not.toBeNull();
    expect(captured!.pollIntervalMs).toBe(SESSIONS_EVENTS_POLL_INTERVAL_MS);
    expect(SESSIONS_EVENTS_POLL_INTERVAL_MS).toBeGreaterThanOrEqual(10_000);
    expect(captured!.watchDirs?.length).toBe(2);
  });
});
