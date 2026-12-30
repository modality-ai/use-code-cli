import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { addSubscription, isSubscribed, pushSubscriptionStore, removeSubscription } from "../push-subscription-store";
import { inTurn } from "../../__tests__/named-cases";
import { scopedEnv } from "../../testing/scoped-env";

const testEnv = scopedEnv();

const tmpHome = mkdtempSync(join(tmpdir(), "ps-"));
// The preload's test HOME, put back afterwards: left pointing here, every file
// that ran after this one in a full run saw this HOME instead (found by the S4
// stop-log test, which checks it writes under the preload's HOME).
const preloadHome = process.env.HOME;

afterAll(() => {
  if (preloadHome === undefined) testEnv.unset("HOME");
  else testEnv.set("HOME", preloadHome);
});

const setUp = () => {
  testEnv.set("HOME", tmpHome);
  try { rmSync(join(tmpHome, ".use-code-cli", "push-subscriptions.json"), { force: true }); } catch {}
};
beforeEach(setUp);

describe("push-subscriptions", () => {
  it("add, list and remove, one per endpoint", () => inTurn({
    "lists empty initially": async () => {
      expect(pushSubscriptionStore.read()).toEqual([]);
    },
    "adds and lists a subscription": async () => {
      await addSubscription({ endpoint: "https://e/1", keys: { p256dh: "p", auth: "a" }, createdAt: 1 });
      const list = pushSubscriptionStore.read();
      expect(list).toHaveLength(1);
      expect(list[0]!.endpoint).toBe("https://e/1");
    },
    "dedups by endpoint on add": async () => {
      await addSubscription({ endpoint: "https://e/1", keys: { p256dh: "p", auth: "a" }, createdAt: 1 });
      await addSubscription({ endpoint: "https://e/1", keys: { p256dh: "p2", auth: "a2" }, createdAt: 2 });
      const list = pushSubscriptionStore.read();
      expect(list).toHaveLength(1);
      expect(list[0]!.keys.p256dh).toBe("p2");
    },
    "removes by endpoint": async () => {
      await addSubscription({ endpoint: "https://e/1", keys: { p256dh: "p", auth: "a" }, createdAt: 1 });
      await addSubscription({ endpoint: "https://e/2", keys: { p256dh: "p", auth: "a" }, createdAt: 2 });
      await removeSubscription("https://e/1");
      const list = pushSubscriptionStore.read();
      expect(list).toHaveLength(1);
      expect(list[0]!.endpoint).toBe("https://e/2");
    },
  }, setUp));

  it("isSubscribed: only a stored endpoint", () => inTurn({
    "isSubscribed returns false for empty endpoint": async () => {
      expect(await isSubscribed("")).toBe(false);
    },
    "isSubscribed returns true for a stored endpoint": async () => {
      await addSubscription({ endpoint: "https://e/1", keys: { p256dh: "p", auth: "a" }, createdAt: 1 });
      expect(await isSubscribed("https://e/1")).toBe(true);
    },
    "isSubscribed returns false for an unknown endpoint": async () => {
      await addSubscription({ endpoint: "https://e/1", keys: { p256dh: "p", auth: "a" }, createdAt: 1 });
      expect(await isSubscribed("https://e/999")).toBe(false);
    },
  }, setUp));
});
