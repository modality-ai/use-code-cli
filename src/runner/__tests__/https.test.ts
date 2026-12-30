import { afterAll, describe, expect, it, spyOn } from "bun:test";
import { X509Certificate } from "node:crypto";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spkiSha256 } from "../../lib/dev-cert";
import { buildServeOptions, createApp, listeningLines, resolveTls, SELF_SIGNED, tunnelBlockedByTls } from "../server";
import { httpsEnv } from "../../lib/server/launch";
import { inTurn } from "../../lib/__tests__/named-cases";
import { scopedEnv } from "../../lib/testing/scoped-env";

const testEnv = scopedEnv();

const handler = () => new Response("ok");
// Loopback default is dual-stack: the ::1 companion listener rides along.
const COMPANION = { hostname: "::1", ipv6Only: true } as const;
const PLAIN = { fetch: handler, port: 4000, hostname: "127.0.0.1", idleTimeout: 255, companion: COMPANION };
const opts = { fetch: handler, port: 4000, host: "127.0.0.1" };

describe("buildServeOptions", () => {
  it("plain http by default, with the ::1 companion for the loopback host only", () => inTurn({
    "is exactly the plain http config by default": () => {
      expect([buildServeOptions(opts, {}), buildServeOptions(opts, { HTTPS: "0" })]).toEqual([PLAIN, PLAIN]);
    },
    "adds the ::1 companion only for the loopback default": () => {
      expect(buildServeOptions(opts, {}).companion).toEqual(COMPANION);
      expect(buildServeOptions({ fetch: handler, host: "0.0.0.0" }, {}).companion).toBeUndefined();
      expect(buildServeOptions({ fetch: handler, host: "::" }, {}).companion).toBeUndefined();
    },
  }));

  it("--https / HTTPS=1|true|yes|on turns on the self-signed TLS intent plus http3, options beating env", () => {
    const secure = { ...PLAIN, tls: SELF_SIGNED, http3: true } as const;
    const fromEnv = ["1", "TRUE", "yes", " On "].map((HTTPS) => buildServeOptions(opts, { HTTPS }));
    expect(fromEnv).toEqual([secure, secure, secure, secure]);
    expect(buildServeOptions({ ...opts, https: true }, { HTTPS: "0" })).toEqual(secure);
    expect(["no", "off", "2", ""].map((HTTPS) => buildServeOptions(opts, { HTTPS }))).toEqual([PLAIN, PLAIN, PLAIN, PLAIN]);
    expect(buildServeOptions({ ...opts, https: false }, { HTTPS: "1" })).toEqual(PLAIN);
    // HOST and PORT come from env only when no option is given.
    expect(buildServeOptions({ fetch: handler }, { HOST: "::1", PORT: "4100" })).toEqual({ ...PLAIN, hostname: "::1", port: 4100, companion: undefined });
    expect(buildServeOptions(opts, { HOST: "::1", PORT: "4100" })).toEqual(PLAIN);
    expect("reusePort" in buildServeOptions(opts, { HTTPS: "1" })).toBe(false);
  });
});

describe("tunnelBlockedByTls", () => {
  it("lets the tunnel run on plain http and blocks it with one warning line under TLS", () => {
    expect([tunnelBlockedByTls({}), tunnelBlockedByTls({ tls: SELF_SIGNED })]).toEqual([
      null,
      "tunnel disabled: origin requires http but the server serves https (start without --https for tunnel mode)",
    ]);
  });
});

describe("start command --https flag", () => {
  it("maps the flag onto the HTTPS env var (absent flag leaves env alone)", () => {
    expect([httpsEnv({}), httpsEnv({ https: true }), httpsEnv({ https: false })]).toEqual([
      {},
      { HTTPS: "1" },
      { HTTPS: "0" },
    ]);
  });
});

describe("--https with the self-signed dev cert (live)", () => {
  // The dev cert lives under ~/.use-code-cli; point HOME at a throwaway dir.
  const home = mkdtempSync(join(tmpdir(), "tls-default-"));
  const originalHome = process.env.HOME;
  testEnv.set("HOME", home);
  afterAll(() => {
    testEnv.set("HOME", originalHome);
    rmSync(home, { recursive: true, force: true });
  });

  it("generates the cert once, serves https + h3 with it, and reuses it on the next start", async () => {
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      const intent = buildServeOptions({ fetch: createApp().fetch, port: 0, host: "127.0.0.1", https: true }, {});
      const first = await resolveTls(intent);
      const certPath = join(home, ".use-code-cli", "dev-cert", "cert.pem");
      const mtime = statSync(certPath).mtimeMs;
      expect(log.mock.calls.map(([line]) => line)).toEqual([
        `Generated self-signed dev cert: ${certPath}`,
        `Dev cert SPKI sha256: ${spkiSha256(first.tls!.cert)} (Chromium: --ignore-certificate-errors-spki-list=${spkiSha256(first.tls!.cert)})`,
      ]);
      expect(new X509Certificate(first.tls!.cert as string).subjectAltName).toBe(
        "DNS:localhost, IP Address:127.0.0.1, IP Address:0:0:0:0:0:0:0:1",
      );

      const server = Bun.serve(first);
      try {
        // Requested port 0: the startup lines must name the bound port.
        expect(listeningLines(first, server.port!)).toEqual([
          `use-code-cli server listening on https://127.0.0.1:${server.port}`,
          `HTTP/3 (QUIC) enabled on udp/127.0.0.1:${server.port} (experimental)`,
        ]);
        const url = `https://127.0.0.1:${server.port}/help`;
        const tcp = await fetch(url, { tls: { rejectUnauthorized: false } });
        const h3 = await fetch(url, { tls: { rejectUnauthorized: false }, protocol: "http3" });
        expect([tcp.status, tcp.headers.get("alt-svc")?.startsWith(`h3=":${server.port}"`), h3.status]).toEqual([
          200,
          true,
          200,
        ]);
      } finally {
        server.stop(true);
      }

      log.mockClear();
      const second = await resolveTls(intent);
      // Reuse: no "Generated" line, but the SPKI hash is printed on every https start.
      expect([second.tls, statSync(certPath).mtimeMs]).toEqual([first.tls, mtime]);
      expect(log.mock.calls.map(([line]) => line)).toEqual([
        `Dev cert SPKI sha256: ${spkiSha256(first.tls!.cert)} (Chromium: --ignore-certificate-errors-spki-list=${spkiSha256(first.tls!.cert)})`,
      ]);
    } finally {
      log.mockRestore();
    }
  });
});
