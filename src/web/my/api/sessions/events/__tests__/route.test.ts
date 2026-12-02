import { afterAll, describe, expect, it } from "bun:test";
import { bunMockModule } from "modality-bun-kit";

const mockedSessions = [
  { name: "alpha", sessionId: "sid-1", hero: "JAMES", status: "busy", lastPrompt: "hello" },
];

const resetLive = await bunMockModule("../../../../../../lib/live", () => ({
  fetchSessions: async () => mockedSessions,
}), import.meta.dir);

const { GET, POST } = await import("../route");

afterAll(() => resetLive());

describe("sessions events route", () => {
  it("returns an SSE Response with SSE headers", async () => {
    const req = new Request("http://localhost/my/api/sessions/events");
    const res = await GET(req);
    expect(res).toBeInstanceOf(Response);
    expect(res.headers.get("Content-Type")).toBe("text/event-stream");
    expect(res.headers.get("Cache-Control")).toBe("no-cache");
    expect(res.headers.get("Connection")).toBe("keep-alive");
    expect(res.status).toBe(200);
  });

  it("aliases POST to the same SSE response and initial snapshot", async () => {
    const req = new Request("http://localhost/my/api/sessions/events", { method: "POST" });
    const res = await POST(req);
    expect(res).toBeInstanceOf(Response);
    expect(res.headers.get("Content-Type")).toBe("text/event-stream");
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const { value } = await reader.read();
    const text = new TextDecoder().decode(value);
    expect(text).toContain("sid-1");
    expect(text).toContain("alpha");
    reader.cancel();
  });

  it("pushes an initial snapshot containing the fetched sessions", async () => {
    const req = new Request("http://localhost/my/api/sessions/events");
    const res = await GET(req);
    const reader = res.body!.getReader();
    const { value } = await reader.read();
    const text = new TextDecoder().decode(value);
    expect(text).toContain("data: ");
    expect(text).toContain("sid-1");
    expect(text).toContain("alpha");
    reader.cancel();
  });
});
