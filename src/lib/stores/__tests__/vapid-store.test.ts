import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "bun:test";
import { getVapidKeys } from "../vapid-store";
import { inTurn } from "../../__tests__/named-cases";
import { scopedEnv } from "../../testing/scoped-env";

const testEnv = scopedEnv("HOME", "VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY", "VAPID_SUBJECT");

// The preload's HOME and any VAPID_* come back after this file (S6: HOME leaked into later files).


const tmpHome = mkdtempSync(join(tmpdir(), "vp-"));

const setUp = () => {
  testEnv.set("HOME", tmpHome);
  testEnv.unset("VAPID_PUBLIC_KEY");
  testEnv.unset("VAPID_PRIVATE_KEY");
  testEnv.unset("VAPID_SUBJECT");
  try { rmSync(join(tmpHome, ".use-code-cli", "vapid.json"), { force: true }); } catch {}
};
beforeEach(setUp);

describe("getVapidKeys", () => {
  it("keys come from the environment, else the file, else are generated and stored", () => inTurn({
    "uses env vars when both provided": () => {
      testEnv.set("VAPID_PUBLIC_KEY", "pub");
      testEnv.set("VAPID_PRIVATE_KEY", "priv");
      const k = getVapidKeys();
      expect(k.publicKey).toBe("pub");
      expect(k.privateKey).toBe("priv");
      expect(k.subject).toBe("mailto:hill.tw@gmail.com");
    },
    "generates and persists when no env/file": () => {
      const k = getVapidKeys();
      expect(k.publicKey).toBeTruthy();
      expect(k.privateKey).toBeTruthy();
      const k2 = getVapidKeys();
      expect(k2.publicKey).toBe(k.publicKey);
    },
    "reads from persisted file": () => {
      const first = getVapidKeys();
      const second = getVapidKeys();
      expect(second.publicKey).toBe(first.publicKey);
    },
  }, setUp));
});
