import { getVapidKeys } from "./stores/vapid-store";
import { pushSubscriptionStore, removeSubscription } from "./stores/push-subscription-store";
import { isUploaded } from "./uploads";
import { appendInboxRecord, type PushInboxRecordInput } from "./push-inbox";

interface PushNotifyOptions {
  source?: PushInboxRecordInput["source"];
  url?: string;
}

function inboxInput(
  title: string,
  body?: string,
  image?: string,
  options?: PushNotifyOptions,
): PushInboxRecordInput {
  return {
    title,
    body,
    image,
    url: options?.url,
    source: options?.source ?? "unknown",
  };
}

async function sendOne(sub: any, title: string, body?: string, image?: string): Promise<void> {
  const keys = getVapidKeys();
  // Imported here, not at the top: web-push takes ~12ms to load, and every
  // importer of the CLI registry (most route tests) would pay for it.
  const webpush = await import("web-push");
  webpush.setVapidDetails(keys.subject, keys.publicKey, keys.privateKey);
  const uploaded = image ? isUploaded(image) : false;
  const fullBody = image && uploaded ? `${body ?? ""}\n[image: ${image}]`.trim() : body;
  try {
    await webpush.sendNotification(
      { endpoint: sub.endpoint, keys: sub.keys },
      JSON.stringify({ title, body: fullBody, image: image && uploaded ? image : undefined }),
    );
  } catch (err: any) {
    const status = err?.statusCode;
    if (status === 410 || status === 404) {
      try { await removeSubscription(sub.endpoint); } catch {}
    }
    throw err;
  }
}

/** Durable log first, but best effort: a store failure (read-only state dir,
 * lock timeout) must not cost subscribers the notification itself. */
async function recordInbox(input: PushInboxRecordInput): Promise<void> {
  try {
    await appendInboxRecord(input);
  } catch (err) {
    console.error("push-notify: inbox record failed:", err instanceof Error ? err.message : err);
  }
}

export async function notifyOne(
  sub: any,
  title: string,
  body?: string,
  image?: string,
  options?: PushNotifyOptions,
): Promise<void> {
  await recordInbox(inboxInput(title, body, image, options));
  await sendOne(sub, title, body, image);
}

export async function notifyAll(
  title: string,
  body?: string,
  image?: string,
  options?: PushNotifyOptions,
): Promise<void> {
  // One inbox record per notify event, before any dispatch attempt.
  await recordInbox(inboxInput(title, body, image, options));
  const subs = pushSubscriptionStore.read();
  if (subs.length === 0) return;
  await Promise.all(
    subs.map(async (sub) => {
      try {
        await sendOne(sub, title, body, image);
      } catch {}
    }),
  );
}
