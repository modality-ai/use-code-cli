import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyListResult,
  classifyRouteDnsResult,
  generateTunnelConfig,
  hasTunnelCredentials,
  isSafeTunnelId,
  localTunnelCredentialsPath,
  resolveCredentialsDir,
  resolveTunnelCollision,
  tunnelConfigPath,
} from "../tunnel-named";

let originalHome: string | undefined;
let tmpHome: string;

beforeEach(() => {
  originalHome = process.env.HOME;
  tmpHome = mkdtempSync(join(tmpdir(), "use-code-cli-provision-"));
  process.env.HOME = tmpHome;
  delete process.env.TUNNEL_HOST_NAME;
});

afterEach(() => {
  delete process.env.TUNNEL_HOST_NAME;
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  rmSync(tmpHome, { recursive: true, force: true });
});

describe("resolveCredentialsDir", () => {
  it("reports a missing cert.pem", () => {
    const check = resolveCredentialsDir();
    expect(check.dir).toBe(join(tmpHome, ".cloudflared"));
    expect(check.certPath).toBe(join(tmpHome, ".cloudflared", "cert.pem"));
    expect(check.certExists).toBe(false);
    expect(check.certReadable).toBe(false);
  });

  it("reports a present readable cert.pem without needing valid content", () => {
    mkdirSync(join(tmpHome, ".cloudflared"), { recursive: true });
    writeFileSync(join(tmpHome, ".cloudflared", "cert.pem"), "not parsed as a certificate");
    const check = resolveCredentialsDir();
    expect(check.certExists).toBe(true);
    expect(check.certReadable).toBe(true);
  });
});

describe("local tunnel credentials", () => {
  it("finds <cloudflared>/<tunnelId>.json and reports missing ids", () => {
    mkdirSync(join(tmpHome, ".cloudflared"), { recursive: true });
    writeFileSync(join(tmpHome, ".cloudflared", "tid-1.json"), "{}");

    expect(localTunnelCredentialsPath("tid-1")).toBe(join(tmpHome, ".cloudflared", "tid-1.json"));
    expect(hasTunnelCredentials("tid-1")).toBe(true);
    expect(hasTunnelCredentials("tid-2")).toBe(false);
  });
});

describe("generateTunnelConfig", () => {
  it("renders the exact ingress YAML with a catch-all 404", () => {
    const config = generateTunnelConfig({
      tunnelId: "tid-1",
      credentialsFile: "/Users/x/.cloudflared/tid-1.json",
      hostname: "app.example.com",
      port: 3000,
    });
    expect(config).toBe(
      "tunnel: tid-1\n" +
        "credentials-file: /Users/x/.cloudflared/tid-1.json\n" +
        "ingress:\n" +
        "  - hostname: app.example.com\n" +
        "    service: http://127.0.0.1:3000\n" +
        "  - service: http_status:404\n",
    );
  });

  it("uses <stateDir>/tunnel-<port>.yml", () => {
    expect(tunnelConfigPath(3000)).toBe(join(tmpHome, ".use-code-cli", "tunnel-3000.yml"));
    expect(tunnelConfigPath(3000, "/tmp/state")).toBe("/tmp/state/tunnel-3000.yml");
  });
});

describe("applyListResult", () => {
  it("finds a same-name tunnel and returns its id", () => {
    const json = JSON.stringify([
      { id: "tid-other", name: "other" },
      { id: "tid-1", name: "ucc-app-example-com" },
    ]);
    expect(applyListResult(json, "ucc-app-example-com")).toEqual({
      ok: true,
      found: true,
      tunnelId: "tid-1",
    });
  });

  it("handles an empty list", () => {
    expect(applyListResult("[]", "ucc-app-example-com")).toEqual({
      ok: true,
      found: false,
      tunnelId: null,
    });
  });

  it("handles a list with no same-name tunnel", () => {
    const json = JSON.stringify([{ id: "tid-other", name: "other" }]);
    expect(applyListResult(json, "ucc-app-example-com")).toEqual({
      ok: true,
      found: false,
      tunnelId: null,
    });
  });

  it("reports malformed JSON and non-array JSON as errors", () => {
    expect(applyListResult("{not json", "x").ok).toBe(false);
    expect(applyListResult("", "x").ok).toBe(false);
    const nonArray = applyListResult("{}", "x");
    expect(nonArray.ok).toBe(false);
    if (!nonArray.ok) expect(nonArray.error).toContain("must be an array");
  });

  it("reports a same-name entry with no id as an error", () => {
    const result = applyListResult(JSON.stringify([{ name: "ucc-app-example-com" }]), "ucc-app-example-com");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("has no id");
  });

  it("rejects an id that could escape the credentials dir or inject YAML", () => {
    for (const id of ["../evil", "a/b", "a\nb", ""]) {
      const result = applyListResult(
        JSON.stringify([{ name: "ucc-app-example-com", id }]),
        "ucc-app-example-com",
      );
      expect(result.ok).toBe(false);
    }
  });
});

describe("isSafeTunnelId", () => {
  it("accepts cloudflared ids and rejects path/YAML-breaking values", () => {
    expect(isSafeTunnelId("6b2f6a3e-1f2a-4c3d-9a1b-2f3e4d5c6b7a")).toBe(true);
    expect(isSafeTunnelId("tid-existing")).toBe(true);
    for (const id of ["../x", "a/b", "a\\b", "a\nb", "a:", "a b", ""]) {
      expect(isSafeTunnelId(id)).toBe(false);
    }
  });
});

describe("resolveTunnelCollision", () => {
  it("creates when the name is not found", () => {
    expect(resolveTunnelCollision(false, false)).toEqual({ action: "CREATE", message: null });
  });

  it("reuses when the local credentials file exists", () => {
    expect(resolveTunnelCollision(true, true)).toEqual({ action: "REUSE", message: null });
  });

  it("reuses with a warning when local credentials are missing", () => {
    const resolution = resolveTunnelCollision(true, false);
    expect(resolution.action).toBe("REUSE_WITH_WARNING");
    expect(resolution.message).toContain("no local credentials");
    expect(resolution.message).toContain("another machine");
    expect(resolution.action).not.toBe("CREATE");
  });
});

describe("classifyRouteDnsResult", () => {
  it("treats a zero exit as success", () => {
    expect(classifyRouteDnsResult({ status: 0, stdout: "Created CNAME app.example.com" })).toEqual({
      level: "ok",
      message: "Created CNAME app.example.com",
    });
  });

  it("treats an already-existing DNS record as a warning, even on a non-zero exit", () => {
    const result = classifyRouteDnsResult({
      status: 1,
      stderr: "A DNS record for app.example.com already exists",
    });
    expect(result.level).toBe("warning");
    expect(result.message).toContain("already exists");
  });

  it("keeps other non-zero exits as errors", () => {
    const result = classifyRouteDnsResult({ status: 1, stderr: "permission denied" });
    expect(result.level).toBe("error");
    expect(result.message).toBe("permission denied");
  });
});

