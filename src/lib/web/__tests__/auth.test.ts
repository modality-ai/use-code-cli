import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clearSessionCookie,
  getRpConfig,
  isLocalhost,
  issueSession,
  parseCookies,
  requireAuth,
  resetSecretCache,
  getSecret,
  SESSION_COOKIE,
  setSessionCookie,
  verifySession,
} from "../auth";
import { inTurn } from "../../__tests__/named-cases";
import { scopedEnv } from "../../testing/scoped-env";

const testEnv = scopedEnv("RP_ID", "WEBAUTHN_RP_ID", "RP_ORIGIN", "WEBAUTHN_ORIGIN");

// S6: these are deleted outright in tests (not restored); the values they had
// (normally unset) come back after this file, also on a machine where they are set.


let home: string;
let originalHome: string | undefined;

const setUp = () => {
  originalHome = process.env.HOME;
  home = mkdtempSync(join(tmpdir(), "use-code-cli-"));
  testEnv.set("HOME", home);
  resetSecretCache();
};
beforeEach(setUp);

const tearDown = () => {
  testEnv.set("HOME", originalHome);
  rmSync(home, { recursive: true, force: true });
};
afterEach(tearDown);

describe("getSecret", () => {
  it("gives concurrent first calls the same secret", async () => {
    const [a, b] = await Promise.all([getSecret(), getSecret()]);
    expect(a.equals(b)).toBe(true);
  });
});

describe("parseCookies", () => {
  it("parseCookies", () => inTurn({
    "returns empty for null": () => {
      expect(parseCookies(null)).toEqual({});
    },
    "parses simple cookies": () => {
      expect(parseCookies("a=1; b=2")).toEqual({ a: "1", b: "2" });
    },
    "decodes uri components": () => {
      expect(parseCookies("x=" + encodeURIComponent("a b"))).toEqual({ x: "a b" });
    },
    "skips parts without equals": () => {
      expect(parseCookies("garbage; a=1")).toEqual({ a: "1" });
    },
  }, async () => { await tearDown(); await setUp(); }));
});

describe("isLocalhost", () => {
  it("isLocalhost", () => inTurn({
    "true for localhost variants and null": () => {
      expect(isLocalhost("localhost")).toBe(true);
      expect(isLocalhost("localhost:3000")).toBe(true);
      expect(isLocalhost("127.0.0.1")).toBe(true);
      expect(isLocalhost("127.0.0.1:80")).toBe(true);
      expect(isLocalhost("::1")).toBe(true);
      expect(isLocalhost("[::1]")).toBe(true);
      expect(isLocalhost(null)).toBe(true);
    },
    "false for remote hosts": () => {
      expect(isLocalhost("example.com")).toBe(false);
      expect(isLocalhost("192.168.1.1")).toBe(false);
    },
  }, async () => { await tearDown(); await setUp(); }));
});

describe("session cookies", () => {
  it("the session cookie: Secure except on localhost, and cleared with Max-Age=0", () => inTurn({
    "setSessionCookie omits Secure on localhost": () => {
      const local = setSessionCookie("tok", "localhost");
      expect(local).toContain("session=tok");
      expect(local).toContain("HttpOnly");
      expect(local).not.toContain("Secure");
    },
    "setSessionCookie includes Secure on remote host": () => {
      const remote = setSessionCookie("tok", "example.com");
      expect(remote).toContain("Secure");
    },
    "clearSessionCookie sets Max-Age=0": () => {
      expect(clearSessionCookie("localhost")).toContain("Max-Age=0");
    },
  }, async () => { await tearDown(); await setUp(); }));
});

describe("getRpConfig", () => {
  it("getRpConfig: the environment, else the request, else localhost", () => inTurn({
    "defaults to localhost when no request and no env": () => {
      testEnv.unset("RP_ID");
      testEnv.unset("WEBAUTHN_RP_ID");
      testEnv.unset("RP_ORIGIN");
      testEnv.unset("WEBAUTHN_ORIGIN");
      const c = getRpConfig();
      expect(c.rpID).toBe("localhost");
      expect(c.origin).toBe("http://localhost:3000");
    },
    "honors env overrides": () => {
      testEnv.set("RP_ID", "example.com");
      testEnv.set("RP_ORIGIN", "https://example.com");
      const c = getRpConfig();
      expect(c.rpID).toBe("example.com");
      expect(c.origin).toBe("https://example.com");
      testEnv.unset("RP_ID");
      testEnv.unset("RP_ORIGIN");
    },
    "derives from request url": () => {
      const req = new Request("https://foo.example.com/bar");
      const c = getRpConfig(req);
      expect(c.rpID).toBe("foo.example.com");
      expect(c.origin).toBe("https://foo.example.com");
    },
  }, async () => { await tearDown(); await setUp(); }));
});

describe("issue/verify session", () => {
  it("a session round-trips; a tampered or malformed token is refused", () => inTurn({
    "round trips a payload": async () => {
      const token = await issueSession("owner");
      const payload = await verifySession(token);
      expect(payload).not.toBeNull();
      expect(payload!.sub).toBe("owner");
      expect(typeof payload!.exp).toBe("number");
    },
    "rejects tampered token": async () => {
      const token = await issueSession("owner");
      const [header, payload, signature] = token.split(".");
      // The first base64 character is fully significant; the signature tail has
      // unused padding bits that can decode to the same bytes after tampering.
      const first = payload![0] === "a" ? "b" : "a";
      const tampered = `${header}.${first}${payload!.slice(1)}.${signature}`;
      expect(await verifySession(tampered)).toBeNull();
    },
    "rejects a readable payload under another one's signature": async () => {
      const [header, payload, signature] = (await issueSession("owner")).split(".");
      const forged = { ...JSON.parse(Buffer.from(payload!, "base64url").toString()), sub: "intruder" };
      expect(await verifySession(`${header}.${Buffer.from(JSON.stringify(forged)).toString("base64url")}.${signature}`)).toBeNull();
    },
    "rejects a session past its expiry": async () => {
      const { exp } = (await verifySession(await issueSession("owner")))!;
      const token = await issueSession("owner");
      const now = Date.now;
      try {
        Date.now = () => (exp + 60) * 1000;
        expect(await verifySession(token)).toBeNull();
      } finally {
        Date.now = now;
      }
    },
    "rejects null/empty/malformed": async () => {
      expect(await verifySession(null)).toBeNull();
      expect(await verifySession(undefined)).toBeNull();
      expect(await verifySession("")).toBeNull();
      expect(await verifySession("a.b")).toBeNull();
    },
  }, async () => { await tearDown(); await setUp(); }));
});

describe("requireAuth", () => {
  it("requireAuth", () => inTurn({
    "returns ok false without cookie": async () => {
      const req = new Request("http://localhost/my");
      const r = await requireAuth(req);
      expect(r.ok).toBe(false);
    },
    "returns ok true with valid session": async () => {
      const token = await issueSession("owner");
      const req = new Request("http://localhost/my", { headers: { Cookie: `${SESSION_COOKIE}=${token}` } });
      const r = await requireAuth(req);
      expect(r.ok).toBe(true);
      if (r.ok) expect(r.payload.sub).toBe("owner");
    },
  }, async () => { await tearDown(); await setUp(); }));
});
