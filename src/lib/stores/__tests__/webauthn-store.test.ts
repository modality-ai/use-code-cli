import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, rmSync, statSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  base64ToBuf,
  bufToBase64,
  getOrCreateUser,
  loadStore,
  saveStore,
  toUint8Array,
  type WebAuthnStore,
} from "../webauthn-store";
import { named } from "../../__tests__/named-cases";
import { scopedEnv } from "../../testing/scoped-env";

const testEnv = scopedEnv();

let home: string;
let originalHome: string | undefined;

beforeEach(() => {
  originalHome = process.env.HOME;
  home = mkdtempSync(join(tmpdir(), "use-code-cli-"));
  testEnv.set("HOME", home);
});

afterEach(() => {
  testEnv.set("HOME", originalHome);
  rmSync(home, { recursive: true, force: true });
});

describe("toUint8Array", () => {
  it("bytes and base64 convert both ways", async () => {
    await named("converts Buffer", async () => {
      const b = Buffer.from([1, 2, 3]);
      expect(Array.from(toUint8Array(b))).toEqual([1, 2, 3]);
    });
    await named("converts base64url string", async () => {
      const s = Buffer.from([1, 2, 3]).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
      expect(Array.from(toUint8Array(s))).toEqual([1, 2, 3]);
    });
    await named("round trips", async () => {
      const buf = Buffer.from("hello");
      const b64 = bufToBase64(new Uint8Array(buf));
      expect(base64ToBuf(b64)).toEqual(buf);
    });
  });
});

describe("loadStore/saveStore/getOrCreateUser", () => {
  it("loads what was saved, and null for a missing or misshapen file", async () => {
    await named("loadStore returns null when missing", async () => {
      expect(await loadStore()).toBeNull();
    });
    await named("saveStore then loadStore round trips", async () => {
      const store: WebAuthnStore = { userId: "u", userName: "owner", displayName: "Owner", credentials: [] };
      await saveStore(store);
      const loaded = await loadStore();
      expect(loaded).toEqual(store);
      // Sign-in credentials: readable by the owner only.
      expect(statSync(join(home, ".use-code-cli", "webauthn.json")).mode & 0o777).toBe(0o600);
    });
    await named("loadStore returns null for invalid shape", async () => {
      mkdirSync(join(home, ".use-code-cli"), { recursive: true });
      const fs = await import("node:fs/promises");
      await fs.writeFile(join(home, ".use-code-cli", "webauthn.json"), JSON.stringify({ foo: 1 }), "utf8");
      expect(await loadStore()).toBeNull();
    });
  });
  it("getOrCreateUser creates then reuses", async () => {
    const a = await getOrCreateUser();
    const b = await getOrCreateUser();
    expect(a.userId).toBe(b.userId);
    expect((await loadStore())?.userId).toBe(a.userId);
  });
});
