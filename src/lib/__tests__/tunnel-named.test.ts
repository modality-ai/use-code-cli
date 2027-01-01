import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  extractTunnelUrl,
  isPersistableTunnelUrl,
  namedAutoConnectBlocker,
  prunePersistedUrl,
  redactTunnelUrl,
  writePersistedState,
} from "../tunnel";
import {
  deriveTunnelName,
  loadNamedTunnelHost,
  resolveTunnelMode,
  resolveTunnelTransportProtocol,
  validateTunnelHostname,
  setNamedTunnelHost,
} from "../tunnel-named";
import { redactSecrets } from "../tunnel-redact";
import { inTurn } from "./named-cases";
import { scopedEnv } from "../testing/scoped-env";

const testEnv = scopedEnv();

const setUp = () => {
  setNamedTunnelHost();
};
beforeEach(setUp);

const tearDown = () => {
  setNamedTunnelHost();
};
afterEach(tearDown);

describe("validateTunnelHostname", () => {
  it("a valid hostname is normalized, an IDN punycoded", () => inTurn({
    "accepts a valid domain and normalizes case": () => {
      expect(validateTunnelHostname("code.example.com")).toEqual({
        ok: true,
        hostname: "code.example.com",
      });
      expect(validateTunnelHostname("Code.Example.COM")).toEqual({
        ok: true,
        hostname: "code.example.com",
      });
    },
    "punycodes an IDN and lowercases the rest": () => {
      expect(validateTunnelHostname("日本.example")).toEqual({
        ok: true,
        hostname: "xn--wgv71a.example",
      });
      expect(validateTunnelHostname("日本.Example")).toEqual({
        ok: true,
        hostname: "xn--wgv71a.example",
      });
    },
  }, async () => { await tearDown(); await setUp(); }));

  it("refuses anything that is not a plain public hostname, with a reason", () => inTurn({
    "rejects trycloudflare.com at any depth": () => {
      for (const hostname of [
        "trycloudflare.com",
        "x.trycloudflare.com",
        "a.b.trycloudflare.com",
        "X.TRYCLOUDFLARE.COM",
      ]) {
        expect(validateTunnelHostname(hostname).ok).toBe(false);
      }
    },
    "rejects wildcard hostnames": () => {
      for (const hostname of ["*.example.com", "*", "foo.*.example.com"]) {
        expect(validateTunnelHostname(hostname).ok).toBe(false);
      }
    },
    "rejects ports, paths, queries, fragments, and schemes": () => {
      for (const hostname of [
        "code.example.com:8443",
        "code.example.com/path",
        "code.example.com?x=1",
        "code.example.com#frag",
        "https://code.example.com",
      ]) {
        expect(validateTunnelHostname(hostname).ok).toBe(false);
      }
    },
    "rejects localhost and IP addresses": () => {
      for (const hostname of [
        "localhost",
        "LOCALHOST",
        "app.localhost",
        "127.0.0.1",
        "192.168.1.10",
        "::1",
        "[::1]",
      ]) {
        expect(validateTunnelHostname(hostname).ok).toBe(false);
      }
    },
    "rejects empty input, whitespace, and a trailing dot": () => {
      for (const hostname of ["", "   ", " code.example.com", "code example.com", "code.example.com."]) {
        expect(validateTunnelHostname(hostname).ok).toBe(false);
      }
    },
    "rejects invalid labels and single-label names": () => {
      for (const hostname of [
        "bad_host.example.com",
        "-bad.example.com",
        "bad-.example.com",
        "myserver",
      ]) {
        expect(validateTunnelHostname(hostname).ok).toBe(false);
      }
    },
    "returns a reason for invalid input": () => {
      const result = validateTunnelHostname("127.0.0.1");
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toBe("IP addresses are not allowed");
    },
  }, async () => { await tearDown(); await setUp(); }));
});

describe("deriveTunnelName", () => {
  it("deriveTunnelName: as documented, at most 63 characters, always the same", () => inTurn({
    "derives the documented examples": () => {
      expect(deriveTunnelName("code.example.com")).toBe("ucc-code-example-com");
      expect(deriveTunnelName("dev.my-company.io")).toBe("ucc-dev-my-company-io");
    },
    "shortens long hostnames to 63 chars with an 8-hex hash": () => {
      const hostname = `${"a".repeat(60)}.example.com`;
      const name = deriveTunnelName(hostname);
      expect(name.length).toBeLessThanOrEqual(63);
      expect(name).toMatch(/^ucc-[a-z0-9-]{40}-[0-9a-f]{8}$/);
    },
    "is deterministic for the same input": () => {
      const hostname = `${"b".repeat(60)}.example.com`;
      expect(deriveTunnelName(hostname)).toBe(deriveTunnelName(hostname));
      expect(deriveTunnelName("code.example.com")).toBe(deriveTunnelName("code.example.com"));
    },
  }, async () => { await tearDown(); await setUp(); }));
});

describe("resolveTunnelMode", () => {
  it("the mode: quick when unset, named for a valid host, else named-error", () => inTurn({
    "resolves unset, empty, and whitespace-only to quick": () => {
      for (const value of [undefined, "", "   ", "\t\n"]) {
        expect(resolveTunnelMode(value)).toEqual({ mode: "quick", hostname: null });
      }
    },
    "resolves a valid hostname to named and normalizes it": () => {
      expect(resolveTunnelMode("App.Example.COM")).toEqual({
        mode: "named",
        hostname: "app.example.com",
      });
      expect(resolveTunnelMode("日本.example")).toEqual({
        mode: "named",
        hostname: "xn--wgv71a.example",
      });
    },
    "returns named-error with the validator reason for malformed values": () => {
      const cases: Array<[string, string]> = [
        ["app.example.com:8443", "hostname must not include a port"],
        ["*.example.com", "wildcard hostnames are not allowed"],
        ["x.trycloudflare.com", "trycloudflare.com hostnames are not allowed"],
        ["vibe.iioo.pw:8443", "hostname must not include a port"],
        ["not a host!", "hostname must not contain whitespace"],
      ];
      for (const [value, reason] of cases) {
        expect(resolveTunnelMode(value)).toEqual({ mode: "named-error", hostname: null, reason });
      }
    },
    "uses the configured hostname by default and is deterministic": () => {
      setNamedTunnelHost();
      expect(resolveTunnelMode()).toEqual({ mode: "quick", hostname: null });

      setNamedTunnelHost("app.example.com");
      const first = resolveTunnelMode();
      expect(first).toEqual({ mode: "named", hostname: "app.example.com" });
      expect(resolveTunnelMode()).toEqual(first);
    },
  }, async () => { await tearDown(); await setUp(); }));
});

describe("resolveTunnelTransportProtocol", () => {
  it("the transport: http2 by default, auto and quic allowed, else an error", () => inTurn({
    "defaults unset, empty, and whitespace-only to http2": () => {
      for (const value of [undefined, "", "   ", "\t\n"]) {
        expect(resolveTunnelTransportProtocol(value)).toEqual({ ok: true, value: "http2" });
      }
    },
    "accepts auto, quic, and http2 case-insensitively and trimmed": () => {
      const cases: Array<[string, "auto" | "quic" | "http2"]> = [
        ["auto", "auto"],
        ["AUTO", "auto"],
        ["Quic", "quic"],
        ["  http2  ", "http2"],
        ["HTTP2", "http2"],
      ];
      for (const [input, value] of cases) {
        expect(resolveTunnelTransportProtocol(input)).toEqual({ ok: true, value });
      }
    },
    "rejects anything else with a clear reason": () => {
      for (const value of ["bogus", "h2mux", "http", "http/2"]) {
        const result = resolveTunnelTransportProtocol(value);
        expect(result.ok).toBe(false);
        if (!result.ok) {
          expect(result.reason).toContain("TUNNEL_TRANSPORT_PROTOCOL");
          expect(result.reason).toContain("auto, quic, or http2");
        }
      }
    },
    "reads process.env.TUNNEL_TRANSPORT_PROTOCOL, defaulting to http2": () => {
      testEnv.unset("TUNNEL_TRANSPORT_PROTOCOL");
      expect(resolveTunnelTransportProtocol()).toEqual({ ok: true, value: "http2" });

      testEnv.set("TUNNEL_TRANSPORT_PROTOCOL", "QUIC");
      expect(resolveTunnelTransportProtocol()).toEqual({ ok: true, value: "quic" });
      testEnv.unset("TUNNEL_TRANSPORT_PROTOCOL");
    },
  }, async () => { await tearDown(); await setUp(); }));
});

describe("isPersistableTunnelUrl", () => {
  it("isPersistableTunnelUrl: the exact quick or configured URL and no other", () => inTurn({
    "keeps exact quick-tunnel matching when no named host is configured": () => {
      expect(isPersistableTunnelUrl("https://a.trycloudflare.com")).toBe(true);
      expect(isPersistableTunnelUrl("https://a.trycloudflare.com/path")).toBe(false);
      expect(isPersistableTunnelUrl("https://a.trycloudflare.com:443")).toBe(false);
    },
    "accepts exactly https:// plus the validated configured hostname": () => {
      setNamedTunnelHost("App.Example.COM");
      expect(isPersistableTunnelUrl("https://app.example.com")).toBe(true);
    },
    "rejects named URLs with a path, port, query, trailing slash, http, or userinfo": () => {
      setNamedTunnelHost("app.example.com");
      for (const url of [
        "https://app.example.com/",
        "https://app.example.com/health",
        "https://app.example.com:8443",
        "https://app.example.com?x=1",
        "http://app.example.com",
        "https://user:pass@app.example.com",
      ]) {
        expect(isPersistableTunnelUrl(url)).toBe(false);
      }
    },
    "rejects a tampered hostname": () => {
      setNamedTunnelHost("app.example.com");
      expect(isPersistableTunnelUrl("https://evil.example.com")).toBe(false);
      expect(isPersistableTunnelUrl("https://app.example.com.evil.example")).toBe(false);
    },
    "rejects quick URLs while named mode is configured": () => {
      setNamedTunnelHost("app.example.com");
      expect(isPersistableTunnelUrl("https://a.trycloudflare.com")).toBe(false);
    },
    "fails closed when the configured hostname is invalid": () => {
      setNamedTunnelHost("*.example.com");
      expect(isPersistableTunnelUrl("https://app.example.com")).toBe(false);
      expect(isPersistableTunnelUrl("https://a.trycloudflare.com")).toBe(false);
    },
    "treats whitespace-only config as quick mode": () => {
      setNamedTunnelHost("   ");
      expect(isPersistableTunnelUrl("https://a.trycloudflare.com")).toBe(true);
    },
  }, async () => { await tearDown(); await setUp(); }));
});

describe("tunnel redaction", () => {
  it("hostnames stay readable where they may; quick ones not in diagnostics", () => inTurn({
    "keeps named hostnames readable": () => {
      const line = "named tunnel live at https://app.example.com";
      expect(redactSecrets(line)).toBe(line);
      expect(redactTunnelUrl(line)).toBe(line);
    },
    "keeps quick hostnames readable in API payloads but not in diagnostics": () => {
      expect(redactSecrets("https://a.trycloudflare.com")).toContain("a.trycloudflare.com");
      expect(extractTunnelUrl(redactTunnelUrl("https://a.trycloudflare.com"))).toBeNull();
    },
  }, async () => { await tearDown(); await setUp(); }));

  it("secrets are masked in every form, and never reach tunnel.log", () => inTurn({
    "masks env, flag, query, auth, credentials, JWT, and userinfo secrets": () => {
      const cases = [
        "TUNNEL_TOKEN=supersecret1",
        "--token=supersecret2",
        "https://app.example.com/cb?token=supersecret3&x=1",
        "Authorization: Bearer supersecret4",
        "Bearer supersecret5",
        '{"TunnelSecret":"supersecret6","AccountTag":"acct"}',
        "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature",
        "https://user:pass@example.com",
      ];
      for (const input of cases) {
        const out = redactSecrets(input);
        expect(out).toContain("<redacted");
        expect(out).not.toContain("supersecret");
        expect(out).not.toContain("signature");
        expect(out).not.toContain("user:pass");
      }
    },
    "never writes a token to tunnel.log": async () => {
      const originalHome = process.env.HOME;
      const home = mkdtempSync(join(tmpdir(), "use-code-cli-named-log-"));
      testEnv.set("HOME", home);
      try {
        mkdirSync(join(home, ".use-code-cli"), { recursive: true });
        writePersistedState({
          url: "https://a.trycloudflare.com/?token=LOGSECRET",
          active: true,
          lastAliveAt: new Date().toISOString(),
        });
        expect(await prunePersistedUrl()).toBe(true);
        const log = readFileSync(join(home, ".use-code-cli", "tunnel.log"), "utf8");
        expect(log).not.toContain("LOGSECRET");
        expect(log).toContain("token=<redacted>");
      } finally {
        if (originalHome === undefined) testEnv.unset("HOME");
        else testEnv.set("HOME", originalHome);
        rmSync(home, { recursive: true, force: true });
      }
    },
  }, async () => { await tearDown(); await setUp(); }));
});

describe("namedAutoConnectBlocker", () => {
  const state = (owner?: { pid: number; instanceId: string; port?: string }) =>
    ({ url: "https://app.example.com", active: true, ...(owner ? { owner } : {}) }) as any;
  // A real, live pid that is not this process: the test runner's parent.
  const otherLivePid = process.ppid;

  it("blocks only when a different instance in another live process owns the tunnel", () => {
    expect(namedAutoConnectBlocker(state({ pid: otherLivePid, instanceId: "other", port: "3000" }), { instanceId: "me" })).toBe(
      `named tunnel is owned by another running server (pid ${otherLivePid}, port 3000) — not starting a second connector`,
    );
    expect([
      namedAutoConnectBlocker(null, { instanceId: "me" }),
      namedAutoConnectBlocker(state(), { instanceId: "me" }),
      namedAutoConnectBlocker(state({ pid: otherLivePid, instanceId: "me", port: "3000" }), { instanceId: "me" }),
      // bun --hot: same process, fresh instance id.
      namedAutoConnectBlocker(state({ pid: process.pid, instanceId: "old", port: "3000" }), { instanceId: "me" }),
      // Dead owner (normal restart): take over.
      namedAutoConnectBlocker(state({ pid: 2 ** 22 + 12345, instanceId: "other", port: "3000" }), { instanceId: "me" }),
    ]).toEqual([null, null, null, null, null]);
  });
});

describe("namedTunnelHost from config.json", () => {
  const home = mkdtempSync(join(tmpdir(), "ucc-tunnel-host-"));
  const configure = (config: object) => {
    mkdirSync(join(home, ".use-code-cli"), { recursive: true });
    writeFileSync(join(home, ".use-code-cli", "config.json"), JSON.stringify(config));
  };
  beforeEach(() => testEnv.set("HOME", home));
  afterEach(() => {
    configure({});
    loadNamedTunnelHost();
  });
  afterAll(() => {
    testEnv.restore();
    rmSync(home, { recursive: true, force: true });
  });

  it("is used from the next load; the old tunnelHost key and the TUNNEL_HOST_NAME variable are ignored", () => {
    configure({ namedTunnelHost: "app.example.com" });
    expect(resolveTunnelMode().mode).toBe("quick");
    loadNamedTunnelHost();
    expect(resolveTunnelMode()).toEqual({ mode: "named", hostname: "app.example.com" });
    expect(isPersistableTunnelUrl("https://app.example.com")).toBe(true);

    configure({ namedTunnelHost: "later.example.com" });
    expect(resolveTunnelMode()).toEqual({ mode: "named", hostname: "app.example.com" });

    testEnv.set("TUNNEL_HOST_NAME", "env.example.com");
    configure({ tunnelHost: "old.example.com" });
    loadNamedTunnelHost();
    expect(resolveTunnelMode().mode).toBe("quick");
  });

  it("an invalid hand-edited value is an error, not a random address", () => {
    configure({ namedTunnelHost: "bad host" });
    loadNamedTunnelHost();
    expect(resolveTunnelMode().mode).toBe("named-error");
  });
});
