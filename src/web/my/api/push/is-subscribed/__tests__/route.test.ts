import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GET } from "../route";
import { addSubscription } from "../../../../../../lib/stores/push-subscription-store";
import { named } from "../../../../../../lib/__tests__/named-cases";
import { scopedEnv } from "../../../../../../lib/testing/scoped-env";

const testEnv = scopedEnv();

let originalHome: string | undefined;
let tmpHome: string;

beforeEach(async () => {
  originalHome = process.env.HOME;
  tmpHome = mkdtempSync(join(tmpdir(), "ps-route-"));
  testEnv.set("HOME", tmpHome);
});

afterEach(async () => {
  if (originalHome === undefined) testEnv.unset("HOME");
  else testEnv.set("HOME", originalHome);
  rmSync(tmpHome, { recursive: true, force: true });
});

describe("GET /my/api/push/is-subscribed", () => {
  it("returns 400 when endpoint is missing", async () => {
    const res = await GET(new Request("http://localhost/my/api/push/is-subscribed"));
    expect(res.status).toBe(400);
    const d = await res.json();
    expect(d.success).toBe(false);
  });

  it("tells a stored endpoint from an unknown one", async () => {
    await named("returns subscribed false for an unknown endpoint", async () => {
      const res = await GET(new Request("http://localhost/my/api/push/is-subscribed?endpoint=https%3A%2F%2Fe%2F999"));
      expect(res.status).toBe(200);
      const d = await res.json();
      expect(d.success).toBe(true);
      expect(d.subscribed).toBe(false);
    });
    await named("returns subscribed true for a stored endpoint", async () => {
      await addSubscription({ endpoint: "https://e/1", keys: { p256dh: "p", auth: "a" }, createdAt: 1 });
      const res = await GET(new Request("http://localhost/my/api/push/is-subscribed?endpoint=https%3A%2F%2Fe%2F1"));
      expect(res.status).toBe(200);
      const d = await res.json();
      expect(d.success).toBe(true);
      expect(d.subscribed).toBe(true);
    });
  });
});
