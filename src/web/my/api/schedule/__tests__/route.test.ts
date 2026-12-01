import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scheduleStorePath } from "../../../../../lib/schedule-store";
import { todayKey } from "../../../../../lib/schedule-date";
import { DELETE, GET, PATCH, POST } from "../route";

const testHome = mkdtempSync(join(tmpdir(), "schedule-api-"));
const originalHome = process.env.HOME;
process.env.HOME = testHome;
const stateDir = join(testHome, ".use-code-cli");

const today = todayKey();

function legacyAdd(id = "local-1", title = "Evening walk") {
  return {
    id,
    title,
    kind: "once",
    project: "alpha",
    targetDate: today,
    item: {
      id,
      sessionId: "alpha",
      sessionName: "alpha",
      title,
      time: "18:00",
      kind: "once",
      cadence: "Today only",
      days: [0],
      completed: false,
      href: "/my/project/alpha",
    },
  };
}

const request = (method: string, body?: unknown): Request =>
  new Request("http://localhost/my/api/schedule", {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    headers: { "content-type": "application/json" },
  });

async function getPayload(url = "http://localhost/my/api/schedule") {
  return (await GET(new Request(url))).json();
}

beforeEach(() => {
  rmSync(stateDir, { recursive: true, force: true });
});

afterAll(() => {
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  rmSync(testHome, { recursive: true, force: true });
});

describe("GET /my/api/schedule (domain 1 only)", () => {
  it("returns an empty schedule and a healthy recovery flag", async () => {
    const response = await GET(new Request("http://localhost/my/api/schedule"));
    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload.success).toBe(true);
    expect(payload.data.items).toEqual([]);
    expect(payload.data.routines).toEqual([]);
    expect(payload.data.recovery).toEqual({ state: "ok", writesPaused: false });
  });

  it("returns only store entries; transcript projections never appear", async () => {
    await POST(request("POST", legacyAdd()));
    const payload = await getPayload();
    expect(payload.data.items).toHaveLength(1);
    expect(payload.data.items[0].title).toBe("Evening walk");
    expect(payload.data.items.some((item: { id: string }) => item.id.startsWith("claude:"))).toBe(false);
    expect(payload.data).not.toHaveProperty("loops");
    expect(payload.data).not.toHaveProperty("monitors");
  });

  it("never persists transcript projections", async () => {
    await POST(request("POST", legacyAdd()));
    await getPayload();
    const raw = readFileSync(scheduleStorePath(), "utf8");
    expect(raw).not.toContain("claude:");
    expect(raw).not.toContain('"loops"');
    expect(raw).not.toContain('"monitors"');
  });

  it("reports corruption without overwriting the file", async () => {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(scheduleStorePath(), "{ broken");
    const payload = await getPayload();
    expect(payload.data.items).toEqual([]);
    expect(payload.data.recovery).toEqual({ state: "corrupt", writesPaused: true });
    expect(readFileSync(scheduleStorePath(), "utf8")).toBe("{ broken");
  });
});

describe("POST /my/api/schedule", () => {
  it("rejects invalid payloads", async () => {
    const response = await POST(request("POST", { id: "x", title: "garbage" }));
    expect(response.status).toBe(400);
  });

  it("accepts the legacy form payload and persists it", async () => {
    const response = await POST(request("POST", legacyAdd()));
    expect(response.status).toBe(201);
    const payload = await response.json();
    expect(payload.data.clientId).toBe("local-1");
    expect(payload.data.origin).toBe("user");

    const stored = JSON.parse(readFileSync(scheduleStorePath(), "utf8"));
    expect(stored.entries).toHaveLength(1);
  });

  it("is idempotent for a replayed clientId", async () => {
    await POST(request("POST", legacyAdd()));
    const second = await POST(request("POST", legacyAdd()));
    expect(second.status).toBe(200);
    expect((await getPayload()).data.items).toHaveLength(1);
  });

  it("refuses writes while the store is corrupt", async () => {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(scheduleStorePath(), "garbage");
    const response = await POST(request("POST", legacyAdd()));
    expect(response.status).toBe(503);
  });
});

describe("PATCH /my/api/schedule", () => {
  it("toggles a completion with a matching token", async () => {
    await POST(request("POST", legacyAdd()));
    const item = (await getPayload()).data.items[0];
    const response = await PATCH(request("PATCH", {
      id: item.id,
      expectedUpdatedAt: item.updatedAt,
      patch: { completed: { date: today, value: true } },
    }));
    expect(response.status).toBe(200);
    expect((await getPayload()).data.items[0].completed).toBe(true);
  });

  it("returns 409 with the current entry on a stale token", async () => {
    await POST(request("POST", legacyAdd()));
    const item = (await getPayload()).data.items[0];
    const response = await PATCH(request("PATCH", {
      id: item.id,
      expectedUpdatedAt: "stale",
      patch: { completed: { date: today, value: true } },
    }));
    expect(response.status).toBe(409);
    const payload = await response.json();
    expect(payload.data.id).toBe(item.id);
  });

  it("returns 404 for an unknown id", async () => {
    const response = await PATCH(request("PATCH", {
      id: "sched_missing",
      expectedUpdatedAt: "x",
      patch: { enabled: false },
    }));
    expect(response.status).toBe(404);
  });
});

describe("DELETE /my/api/schedule", () => {
  it("soft-deletes with a matching token", async () => {
    await POST(request("POST", legacyAdd()));
    const item = (await getPayload()).data.items[0];
    const response = await DELETE(new Request(
      `http://localhost/my/api/schedule?id=${encodeURIComponent(item.id)}&expectedUpdatedAt=${encodeURIComponent(item.updatedAt)}`,
      { method: "DELETE" },
    ));
    expect(response.status).toBe(200);
    expect((await getPayload()).data.items).toEqual([]);
  });

  it("requires an id and token", async () => {
    expect((await DELETE(new Request("http://localhost/my/api/schedule", { method: "DELETE" }))).status).toBe(400);
  });
});
