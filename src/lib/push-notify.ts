import { getVapidKeys } from "./stores/vapid-store";
import { userAdminMail } from "./stores/user-config-store";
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

/** REASON: Push services require a contact, so a missing one is reported with its fix before anything is sent. */
function pushContact(): string {
  const mail = userAdminMail();
  if (!mail) {
    throw new Error("Push notifications need a contact email. Run: use-code-cli config set adminMail <your email>");
  }
  return `mailto:${mail}`;
}

async function sendOne(contact: string, sub: any, title: string, body?: string, image?: string): Promise<void> {
  const keys = getVapidKeys();
  // REASON: web-push takes about 12ms to load, and a top-level import would charge that to every importer of the CLI registry.
  const webpush = await import("web-push");
  webpush.setVapidDetails(contact, keys.publicKey, keys.privateKey);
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

/** REASON: An inbox failure, such as a read-only state dir or a lock timeout, must not cost subscribers the notification itself. */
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
  await sendOne(pushContact(), sub, title, body, image);
}

export async function notifyAll(
  title: string,
  body?: string,
  image?: string,
  options?: PushNotifyOptions,
): Promise<void> {
  // REASON: The inbox record is written before sending, so a failed send still leaves one.
  await recordInbox(inboxInput(title, body, image, options));
  const subs = pushSubscriptionStore.read();
  if (subs.length === 0) return;
  const contact = pushContact();
  await Promise.all(
    subs.map(async (sub) => {
      try {
        await sendOne(contact, sub, title, body, image);
      } catch {}
    }),
  );
}
