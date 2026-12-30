import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { bearerToken, checkMcpPassword, resetMcpPassword } from "../mcp-password";
import { resetSecretCache } from "../web/auth";
import { requireMcpPassword } from "../../runner/mcp-server";
import { named } from "./named-cases";
import { scopedEnv } from "../testing/scoped-env";

const testEnv = scopedEnv();

let home: string;
let originalHome: string | undefined;

beforeEach(() => {
  originalHome = process.env.HOME;
  home = realpathSync(mkdtempSync(join(tmpdir(), "use-code-cli-mcp-")));
  testEnv.set("HOME", home);
  resetSecretCache();
});

afterEach(() => {
  if (originalHome === undefined) testEnv.unset("HOME");
  else testEnv.set("HOME", originalHome);
  resetSecretCache();
  rmSync(home, { recursive: true, force: true });
});

describe("mcp password", () => {
  it("accepts only the password of the last reset, and none before the first", async () => {
    await named("is not set until the first reset", async () => {
      expect(await checkMcpPassword("anything")).toBe("not-set");
    });
    await named("accepts the reset password and rejects others", async () => {
      const password = await resetMcpPassword();
      expect(await checkMcpPassword(password)).toBe("ok");
      expect(await checkMcpPassword(password + "x")).toBe("invalid");
      expect(await checkMcpPassword(null)).toBe("invalid");
    });
  });

  it("changes on every reset and invalidates the old one", async () => {
    const first = await resetMcpPassword();
    const second = await resetMcpPassword();
    expect(second).not.toBe(first);
    expect(await checkMcpPassword(first)).toBe("invalid");
    expect(await checkMcpPassword(second)).toBe("ok");
  });

  it("depends on the webauthn secret", async () => {
    const password = await resetMcpPassword();
    rmSync(join(home, ".use-code-cli", "webauthn-secret"));
    resetSecretCache();
    expect(await checkMcpPassword(password)).toBe("invalid");
  });

  it("stores the salt owner-only", async () => {
    await resetMcpPassword();
    expect(statSync(join(home, ".use-code-cli", "mcp-salt")).mode & 0o777).toBe(0o600);
  });

  it("parses Bearer headers", () => {
    expect(bearerToken("Bearer abc")).toBe("abc");
    expect(bearerToken("bearer abc")).toBe("abc");
    expect(bearerToken("Basic abc")).toBeNull();
    expect(bearerToken(undefined)).toBeNull();
  });
});

describe("requireMcpPassword", () => {
  function app() {
    const a = new Hono();
    a.use("/mcp", requireMcpPassword);
    a.all("/mcp", (c) => c.text("reached"));
    return a;
  }

  it("lets only the right Bearer token through; without a password it says how to set one", async () => {
    await named("refuses with the reset hint when no password is set", async () => {
      const res = await app().request("/mcp", { method: "POST" });
      expect(res.status).toBe(401);
      expect((await res.json()).error).toContain("use-code-cli mcp --reset-password");
    });
    await named("lets the right Bearer token through and refuses a wrong one", async () => {
      const password = await resetMcpPassword();
      const ok = await app().request("/mcp", { method: "POST", headers: { Authorization: `Bearer ${password}` } });
      expect(await ok.text()).toBe("reached");
      const bad = await app().request("/mcp", { method: "POST", headers: { Authorization: "Bearer nope" } });
      expect(bad.status).toBe(401);
      expect(bad.headers.get("WWW-Authenticate")).toContain("Bearer");
    });
  });

  it("lets CORS preflight through without a password", async () => {
    const res = await app().request("/mcp", { method: "OPTIONS" });
    expect(await res.text()).toBe("reached");
  });
});
