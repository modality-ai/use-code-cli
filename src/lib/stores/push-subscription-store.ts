/** Browsers subscribed to web push, one per endpoint: ~/.use-code-cli/push-subscriptions.json. */
import { createJsonStore } from "./helper/json-store";
import type { Store } from "./helper/store-type";

export interface PushSubscriptionRecord {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  userAgent?: string;
  createdAt: number;
}

/** An array; an older file kept the records as the values of an object. */
function parseRecords(value: unknown): PushSubscriptionRecord[] | undefined {
  if (Array.isArray(value)) return value as PushSubscriptionRecord[];
  if (value && typeof value === "object") return Object.values(value) as PushSubscriptionRecord[];
  return undefined;
}

export const pushSubscriptionStore: Store<PushSubscriptionRecord[]> = createJsonStore({
  name: "push-subscriptions.json",
  lock: "push-subscriptions.lock",
  parse: parseRecords,
  empty: () => [],
  expected: "a JSON array of push subscriptions",
});

export async function isSubscribed(endpoint: string): Promise<boolean> {
  if (!endpoint) return false;
  return pushSubscriptionStore.read().some((r) => r.endpoint === endpoint);
}

export async function addSubscription(rec: PushSubscriptionRecord): Promise<void> {
  await pushSubscriptionStore.update((all) => [...all.filter((r) => r.endpoint !== rec.endpoint), rec]);
}

export async function removeSubscription(endpoint: string): Promise<void> {
  await pushSubscriptionStore.update((all) => all.filter((r) => r.endpoint !== endpoint));
}
