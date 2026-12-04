import { afterAll, describe, expect, it } from "bun:test";
import { bunMockModule } from "modality-bun-kit";

const calls = { live: 0, full: 0, offlinePath: 0 };

const resetSessions = await bunMockModule(
  new URL("../../../../../lib/sessions", import.meta.url).pathname,
  () => ({
    readSessionsLive: async () => {
      calls.live++;
      return [
        {
          sessionId: "s1",
          name: "alpha",
          online: true,
          status: "busy",
          waitingFor: "permission",
          stopped: false,
        },
      ];
    },
    readSessions: async () => {
      calls.full++;
      return [];
    },
    findSessionsFuzzy: (all: any[], name: string) =>
      all.filter((s) => s.name === name),
    findOfflineTranscriptPath: async () => {
      calls.offlinePath++;
      return null;
    },
  }),
);

const { fetchSessionStatus } = await import("../session-data");

afterAll(() => {
  resetSessions();
});

describe("fetchSessionStatus", () => {
  it("refreshes status with readSessionsLive only", async () => {
    const r = await fetchSessionStatus("alpha");
    expect(r.success).toBe(true);
    expect(r.data?.status).toBe("busy");
    expect(r.data?.waitingFor).toBe("permission");
    expect(r.data?.stopped).toBe(false);
    expect(calls.live).toBe(1);
    expect(calls.full).toBe(0);
    expect(calls.offlinePath).toBe(0);
  });

  it("fails without a name and does not read sessions", async () => {
    const before = calls.live;
    const r = await fetchSessionStatus("");
    expect(r.success).toBe(false);
    expect(calls.live).toBe(before);
  });
});
