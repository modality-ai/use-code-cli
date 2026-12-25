import { asJsonObject, jsonFile } from "./json-file";

export interface VapidKeys {
  publicKey: string;
  privateKey: string;
  subject: string;
}

const store = jsonFile<Partial<VapidKeys>>({
  name: "vapid.json",
  lock: "vapid.lock",
  parse: asJsonObject,
  empty: () => ({}),
  expected: "a JSON object",
});

export function getVapidKeys(): VapidKeys {
  const envPub = process.env.VAPID_PUBLIC_KEY;
  const envPriv = process.env.VAPID_PRIVATE_KEY;
  const envSubject = process.env.VAPID_SUBJECT;
  if (envPub && envPriv) {
    return { publicKey: envPub, privateKey: envPriv, subject: envSubject || "mailto:hill.tw@gmail.com" };
  }
  const saved = store.read();
  if (saved.publicKey && saved.privateKey) {
    return {
      publicKey: saved.publicKey,
      privateKey: saved.privateKey,
      subject: envSubject || saved.subject || "mailto:hill.tw@gmail.com",
    };
  }
  // Required only when keys must be made: web-push takes ~12ms to load.
  const keys = require("web-push").generateVAPIDKeys();
  const out: VapidKeys = {
    publicKey: keys.publicKey,
    privateKey: keys.privateKey,
    subject: envSubject || "mailto:hill.tw@gmail.com",
  };
  store.write(out);
  return out;
}