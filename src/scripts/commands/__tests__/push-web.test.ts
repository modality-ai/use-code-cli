import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bunMockModule } from "modality-bun-kit";
import type { PushSubscriptionRecord } from "../../../lib/stores/push-subscription-store";
import { named } from "../../../lib/__tests__/named-cases";
import { scopedEnv } from "../../../lib/testing/scoped-env";

const testEnv = scopedEnv();

const testHome = mkdtempSync(join(tmpdir(), "push-web-"));
const originalHome = process.env.HOME;
testEnv.set("HOME", testHome);

const lib = join(import.meta.dir, "../../../lib");
const subs: PushSubscriptionRecord[] = [];
const sent: Array<{ kind: "one" | "all"; title: string; body: string }> = [];
let listError: Error | undefined;

const resetPush = await bunMockModule(
  join(lib, "stores/push-subscription-store"),
  () => ({
    pushSubscriptionStore: {
      read: () => {
        if (listError) throw listError;
        return subs;
      },
    },
  }),
  import.meta.dir,
);
const resetNotify = await bunMockModule(
  join(lib, "push-notify"),
  () => ({
    notifyAll: async (title: string, body: string) => {
      sent.push({ kind: "all", title, body });
    },
    notifyOne: async (_sub: PushSubscriptionRecord, title: string, body: string) => {
      sent.push({ kind: "one", title, body });
    },
  }),
  import.meta.dir,
);

const { pushWebCommand } = await import("../push-web");

const logs: string[] = [];
const originalLog = console.log;

function sub(endpoint: string, userAgent?: string): PushSubscriptionRecord {
  return { endpoint, keys: { p256dh: "p", auth: "a" }, createdAt: 1, userAgent };
}

function run(args: Record<string, unknown>) {
  return (pushWebCommand.execute as any)(args);
}

beforeEach(() => {
  subs.length = 0;
  sent.length = 0;
  logs.length = 0;
  listError = undefined;
  console.log = (...args: unknown[]) => {
    logs.push(args.join(" "));
  };
});

afterEach(() => {
  console.log = originalLog;
});

afterAll(() => {
  resetPush();
  resetNotify();
  if (originalHome === undefined) testEnv.unset("HOME");
  else testEnv.set("HOME", originalHome);
  rmSync(testHome, { recursive: true, force: true });
});

describe("push-web command", () => {
  it("lists subscriptions as JSON without sending", async () => {
    subs.push(sub("https://push/1", "UA1"));
    const result = await run({ list: true });
    expect(result).toEqual({ success: true });
    expect(sent.length).toBe(0);
    expect(JSON.parse(logs[0]!)).toEqual([{ index: 0, endpoint: "https://push/1", userAgent: "UA1" }]);
  });

  it("sends a test notification to all devices by default", async () => {
    const result = await run({});
    expect(sent).toEqual([{ kind: "all", title: "use-code-cli", body: "Test notification from server" }]);
    expect(result).toMatchObject({ success: true, data: { ok: true } });
    expect(JSON.parse(logs[0]!)).toEqual({ ok: true });
  });

  it("uses a custom message, trimmed of blank input", async () => {
    await run({ message: "   " });
    expect(sent[0]!.body).toBe("Test notification from server");

    sent.length = 0;
    await run({ message: "hello" });
    expect(sent[0]!.body).toBe("hello");
  });

  it("--to picks one subscription by index or endpoint text", async () => {
    await named("targets one subscription by numeric index", async () => {
      subs.push(sub("https://push/0"), sub("https://push/1"));
      const result = await run({ to: "1", message: "hi" });
      expect(sent).toEqual([{ kind: "one", title: "use-code-cli", body: "hi" }]);
      expect(result).toMatchObject({ success: true, data: { ok: true, to: 1, endpoint: "https://push/1" } });
    });
    (subs.length = sent.length = 0);
    await named("targets one subscription by endpoint substring", async () => {
      subs.push(sub("https://push/alpha"), sub("https://push/beta"));
      const result = await run({ to: "beta" });
      expect(result).toMatchObject({ success: true, data: { to: 1, endpoint: "https://push/beta" } });
    });
  });

  it("fails when no subscription matches", async () => {
    subs.push(sub("https://push/0"));
    const result = await run({ to: "5" });
    expect(result).toMatchObject({
      success: false,
      message: JSON.stringify({ ok: false, error: "Subscription not found: 5" }),
    });
    expect(sent.length).toBe(0);
  });

  it("reports list errors as a failure", async () => {
    listError = new Error("boom");
    const result = await run({ list: true });
    expect(result).toMatchObject({ success: false, message: "boom" });
    expect(JSON.parse(logs[0]!)).toEqual({ ok: false, error: "boom" });
  });
});
