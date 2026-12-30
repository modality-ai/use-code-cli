/** The web-push VAPID key pair, made on first use: ~/.use-code-cli/vapid.json. */
import { asJsonObject, createJsonStore } from "./helper/json-store";
import type { Store } from "./helper/store-type";

interface VapidKeys {
  publicKey: string;
  privateKey: string;
  subject: string;
}

const DEFAULT_SUBJECT = "mailto:hill.tw@gmail.com";

export const vapidStore: Store<Partial<VapidKeys>> = createJsonStore({
  name: "vapid.json",
  lock: "vapid.lock",
  parse: asJsonObject,
  empty: () => ({}),
  expected: "a JSON object",
});

/** VAPID_* env vars win; then the saved pair; otherwise a new pair is made and saved. */
export function getVapidKeys(): VapidKeys {
  const envPub = process.env.VAPID_PUBLIC_KEY;
  const envPriv = process.env.VAPID_PRIVATE_KEY;
  const envSubject = process.env.VAPID_SUBJECT;
  if (envPub && envPriv) {
    return { publicKey: envPub, privateKey: envPriv, subject: envSubject || DEFAULT_SUBJECT };
  }
  const saved = vapidStore.read();
  if (saved.publicKey && saved.privateKey) {
    return {
      publicKey: saved.publicKey,
      privateKey: saved.privateKey,
      subject: envSubject || saved.subject || DEFAULT_SUBJECT,
    };
  }
  // Required only when keys must be made: web-push takes ~12ms to load.
  const keys = require("web-push").generateVAPIDKeys();
  const out: VapidKeys = {
    publicKey: keys.publicKey,
    privateKey: keys.privateKey,
    subject: envSubject || DEFAULT_SUBJECT,
  };
  vapidStore.write(out);
  return out;
}
