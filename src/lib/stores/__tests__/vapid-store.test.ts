import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "bun:test";
import { getVapidKeys } from "../vapid-store";
import { inTurn } from "../../__tests__/named-cases";
import { scopedEnv } from "../../testing/scoped-env";

const testEnv = scopedEnv("HOME", "VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY");

const tmpHome = mkdtempSync(join(tmpdir(), "vp-"));
const stateDir = join(tmpHome, ".use-code-cli");

function writeState(name: string, value: unknown) {
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, name), JSON.stringify(value));
}

const setUp = () => {
  testEnv.set("HOME", tmpHome);
  testEnv.unset("VAPID_PUBLIC_KEY");
  testEnv.unset("VAPID_PRIVATE_KEY");
  rmSync(stateDir, { recursive: true, force: true });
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
    },
    "generates and persists when no env/file": () => {
      const k = getVapidKeys();
      expect(k.publicKey).toBeTruthy();
      expect(k.privateKey).toBeTruthy();
      const k2 = getVapidKeys();
      expect(k2.publicKey).toBe(k.publicKey);
    },
    "reads only the key pair from the file": () => {
      writeState("vapid.json", { publicKey: "pub", privateKey: "priv", subject: "mailto:old@example.com" });
      expect(getVapidKeys()).toEqual({ publicKey: "pub", privateKey: "priv" });
    },
  }, setUp));
});
