import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bunMockModule } from "modality-bun-kit";
import { cleanIt, hideConsoleError } from "reshow-unit-dom";
import { isUploaded, uploadsDir } from "../uploads";
import { pushSubscriptionStore, type PushSubscriptionRecord } from "../stores/push-subscription-store";
import { readStore } from "../push-inbox";
import { scopedEnv } from "../testing/scoped-env";

const testEnv = scopedEnv();

// REASON: HOME is a temp dir so that the real ~/.use-code-cli is never read or written.
const originalEnv = {
  HOME: process.env.HOME,
  USE_CODE_CLI_UPLOADS_DIR: process.env.USE_CODE_CLI_UPLOADS_DIR,
  VAPID_PUBLIC_KEY: process.env.VAPID_PUBLIC_KEY,
  VAPID_PRIVATE_KEY: process.env.VAPID_PRIVATE_KEY,
};
const tmpHome = mkdtempSync(join(tmpdir(), "push-notify-"));
testEnv.set("HOME", tmpHome);
testEnv.set("USE_CODE_CLI_UPLOADS_DIR", join(tmpHome, "uploads"));
testEnv.set("VAPID_PUBLIC_KEY", "test-public");
testEnv.set("VAPID_PRIVATE_KEY", "test-private");

interface SendCall {
  sub: { endpoint: string };
  payload: any;
  inboxCountAtSend: number;
}

const sendCalls: SendCall[] = [];
let sendImpl: (sub: any) => Promise<void> = async () => {};
const contacts: string[] = [];

const resetWebPush = await bunMockModule("web-push", () => ({
  setVapidDetails: (contact: string) => { contacts.push(contact); },
  sendNotification: async (sub: any, payload: string) => {
    sendCalls.push({
      sub,
      payload: JSON.parse(payload),
      inboxCountAtSend: (await readStore()).entries.length,
    });
    await sendImpl(sub);
  },
  generateVAPIDKeys: () => ({ publicKey: "test-public", privateKey: "test-private" }),
}));

const { notifyAll, notifyOne } = await import("../push-notify");

afterAll(() => {
  resetWebPush();
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) testEnv.unset(key);
    else testEnv.set(key, value);
  }
  rmSync(tmpHome, { recursive: true, force: true });
});

function sub(endpoint: string): PushSubscriptionRecord {
  return {
    endpoint,
    keys: { p256dh: `${endpoint}-p`, auth: `${endpoint}-a` },
    createdAt: 1,
  };
}

function seedState(name: string, value: unknown): void {
  const dir = join(tmpHome, ".use-code-cli");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), JSON.stringify(value));
}

const seedSubscriptions = (records: PushSubscriptionRecord[]) => seedState("push-subscriptions.json", records);
const seedConfig = (config: { adminMail?: string }) => seedState("config.json", config);

beforeEach(() => {
  testEnv.set("HOME", tmpHome);
  sendCalls.length = 0;
  contacts.length = 0;
  sendImpl = async () => {};
  seedSubscriptions([]);
  seedConfig({ adminMail: "test@example.com" });
  rmSync(join(tmpHome, ".use-code-cli", "push-inbox.json"), { force: true });
  rmSync(join(tmpHome, ".use-code-cli", "push-inbox.json.bak"), { force: true });
});

describe("push-notify inbox wiring", () => {
  it("creates one inbox record before dispatch in notifyAll", async () => {
    seedSubscriptions([sub("https://e/one"), sub("https://e/two")]);
    await notifyAll("hello", "body");

    const store = await readStore();
    expect(store.entries).toHaveLength(1);
    expect(store.entries[0]).toMatchObject({
      title: "hello", body: "body", source: "unknown", payloadVersion: 1,
    });
    expect(sendCalls).toHaveLength(2);
    expect(sendCalls.every((call) => call.inboxCountAtSend === 1)).toBe(true);
    expect(contacts).toEqual(["mailto:test@example.com", "mailto:test@example.com"]);
  });

  it("creates a record with zero subscribers and skips dispatch", async () => {
    await notifyAll("missed", "nobody subscribed");
    expect((await readStore()).entries).toHaveLength(1);
    expect(sendCalls).toHaveLength(0);
  });

  it("with no usable adminMail, records the item and then says how to set one", async () => {
    seedSubscriptions([sub("https://e/one")]);
    for (const config of [{}, { adminMail: "not an email" }]) {
      seedConfig(config);
      await expect(notifyAll("no contact")).rejects.toThrow("config set adminMail");
      await expect(notifyOne(sub("https://e/one"), "no contact")).rejects.toThrow("config set adminMail");
    }
    expect(sendCalls).toHaveLength(0);
    expect((await readStore()).entries).toHaveLength(4);
  });

  it("creates a record before notifyOne even when send fails", async () => {
    sendImpl = async () => { throw new Error("send failed"); };
    await expect(notifyOne(sub("https://e/one"), "one", "body")).rejects.toThrow("send failed");
    expect((await readStore()).entries).toHaveLength(1);
    expect(sendCalls[0]!.inboxCountAtSend).toBe(1);
  });

  it("still delivers when the inbox store cannot be written", async () => {
    seedSubscriptions([sub("https://e/one")]);
    const storePath = join(tmpHome, ".use-code-cli", "push-inbox.json");
    mkdirSync(storePath, { recursive: true });
    const errors: string[] = [];
    hideConsoleError((...args: unknown[]) => { errors.push(args.map(String).join(" ")); });
    try {
      await notifyAll("still sends", "body");
    } finally {
      cleanIt({});
      rmSync(storePath, { recursive: true, force: true });
    }

    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("push-notify: inbox record failed:");
    expect(errors[0]).toContain("EISDIR");
    expect(sendCalls).toHaveLength(1);
    expect(sendCalls[0]!.payload.title).toBe("still sends");
  });

  it("still removes 410/404 subscriptions after recording the inbox item", async () => {
    seedSubscriptions([sub("https://e/gone"), sub("https://e/live")]);
    sendImpl = async (s: any) => {
      if (s.endpoint === "https://e/gone") throw Object.assign(new Error("gone"), { statusCode: 410 });
    };
    await notifyAll("cleanup", "body");

    expect((await readStore()).entries).toHaveLength(1);
    expect(pushSubscriptionStore.read().map((record) => record.endpoint)).toEqual(["https://e/live"]);
  });

  it("swallows partial per-sub failures and still creates one inbox item", async () => {
    seedSubscriptions([sub("https://e/a"), sub("https://e/b")]);
    sendImpl = async (s: any) => {
      if (s.endpoint === "https://e/a") throw new Error("partial");
    };
    await expect(notifyAll("partial", "body")).resolves.toBeUndefined();
    expect(sendCalls).toHaveLength(2);
    expect((await readStore()).entries).toHaveLength(1);
  });

  it("keeps uploaded-image payload behavior and stores validated images only", async () => {
    const uploads = uploadsDir();
    mkdirSync(uploads, { recursive: true });
    const image = join(uploads, "pic.png");
    writeFileSync(image, "x");
    expect(isUploaded(image)).toBe(true);

    await notifyOne(sub("https://e/one"), "pic", "caption", image);
    expect(sendCalls[0]!.payload).toEqual({
      title: "pic", body: `caption\n[image: ${image}]`, image,
    });
    expect((await readStore()).entries[0]!.image).toBe(image);

    sendCalls.length = 0;
    await notifyOne(sub("https://e/one"), "bad", "caption", "/etc/passwd");
    expect(sendCalls[0]!.payload.image).toBeUndefined();
    expect(sendCalls[0]!.payload.body).toBe("caption");
    expect((await readStore()).entries[1]!.image).toBeUndefined();
  });

  it("forwards optional source and url to the stored record", async () => {
    await notifyAll("linked", "body", undefined, { source: "push-web", url: "/my/trash" });
    expect((await readStore()).entries[0]).toMatchObject({
      source: "push-web", url: "/my/trash",
    });
  });
});
