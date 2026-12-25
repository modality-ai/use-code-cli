import { jsonFile } from "./json-file";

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

const store = jsonFile<PushSubscriptionRecord[]>({
  name: "push-subscriptions.json",
  lock: "push-subscriptions.lock",
  parse: parseRecords,
  empty: () => [],
  expected: "a JSON array of push subscriptions",
});

export async function listSubscriptions(): Promise<PushSubscriptionRecord[]> {
  return store.read();
}

export async function addSubscription(rec: PushSubscriptionRecord): Promise<void> {
  await store.update((all) => [...all.filter((r) => r.endpoint !== rec.endpoint), rec]);
}

export async function removeSubscription(endpoint: string): Promise<void> {
  await store.update((all) => all.filter((r) => r.endpoint !== endpoint));
}

export async function isSubscribed(endpoint: string): Promise<boolean> {
  if (!endpoint) return false;
  return store.read().some((r) => r.endpoint === endpoint);
}
