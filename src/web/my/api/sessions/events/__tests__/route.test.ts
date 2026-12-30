import { afterAll, describe, expect, it } from "bun:test";
import { bunMockModule } from "modality-bun-kit";
import { named } from "../../../../../../lib/__tests__/named-cases";

const mockedSessions = [
  { name: "alpha", sessionId: "sid-1", hero: "JAMES", status: "busy", lastPrompt: "hello" },
];

const resetLive = await bunMockModule("../../../../../../lib/live", () => ({
  fetchSessions: async () => mockedSessions,
}), import.meta.dir);

const { GET, POST } = await import("../route");

afterAll(() => resetLive());

describe("sessions events route", () => {
  it("GET, and its POST alias, stream SSE that starts with a snapshot of the sessions", async () => {
    for (const [method, handler] of [["GET", GET], ["POST", POST]] as const) await named(method, async () => {
      const res = await handler(new Request("http://localhost/my/api/sessions/events", { method }));
      expect(res.status).toBe(200);
      expect(["Content-Type", "Cache-Control", "Connection"].map((h) => res.headers.get(h))).toEqual(["text/event-stream", "no-cache", "keep-alive"]);
      const reader = res.body!.getReader();
      const text = new TextDecoder().decode((await reader.read()).value);
      expect(text).toContain("data: ");
      expect(text).toContain("sid-1");
      expect(text).toContain("alpha");
      reader.cancel();
    });
  });
});
