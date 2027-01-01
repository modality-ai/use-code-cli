/** INFO: The web-push VAPID key pair, made on first use: ~/.use-code-cli/vapid.json. */
import { asJsonObject, createJsonStore } from "./helper/json-store";
import type { Store } from "./helper/store-type";

interface VapidKeyPair {
  publicKey: string;
  privateKey: string;
}

const vapidStore: Store<Partial<VapidKeyPair>> = createJsonStore({
  name: "vapid.json",
  lock: "vapid.lock",
  parse: asJsonObject,
  empty: () => ({}),
  expected: "a JSON object",
});

/** INFO: The key pair comes from the VAPID_* env vars, then vapid.json; otherwise a new pair is made and saved. */
export function getVapidKeys(): VapidKeyPair {
  const envPub = process.env.VAPID_PUBLIC_KEY;
  const envPriv = process.env.VAPID_PRIVATE_KEY;
  if (envPub && envPriv) return { publicKey: envPub, privateKey: envPriv };
  const saved = vapidStore.read();
  if (saved.publicKey && saved.privateKey) {
    return { publicKey: saved.publicKey, privateKey: saved.privateKey };
  }
  // REASON: web-push takes about 12ms to load, so it is required only when keys must be made.
  const { publicKey, privateKey } = require("web-push").generateVAPIDKeys();
  const pair: VapidKeyPair = { publicKey, privateKey };
  vapidStore.write(pair);
  return pair;
}
