import { accessSync, constants, existsSync, statSync } from "node:fs";
import { isIP } from "node:net";
import { join } from "node:path";
import { domainToASCII } from "node:url";
import { homeDir, useCodeCliDir } from "./state-paths";
import { userNamedTunnelHost } from "./stores/user-config-store";
import { redactSecrets } from "./tunnel-redact";

export type TunnelHostnameValidation =
  | { ok: true; hostname: string }
  | { ok: false; reason: string };

const HOSTNAME_RE =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

const CLOUDFLARED_DIR = ".cloudflared";
const CERT_FILE = "cert.pem";

const reject = (reason: string): TunnelHostnameValidation => ({ ok: false, reason });

/**
 * Validate a Cloudflare custom hostname. The caller may pass mixed case or an
 * IDN; the returned hostname is lowercase ASCII (punycoded).
 *
 * Quick tunnels (`*.trycloudflare.com`) are intentionally not valid named-mode
 * hostnames, and IPs/ports/paths/wildcards are rejected rather than guessed at.
 */
export function validateTunnelHostname(hostname: string): TunnelHostnameValidation {
  const input = String(hostname ?? "");
  if (input.trim() === "") return reject("hostname is required");
  if (/\s/.test(input)) return reject("hostname must not contain whitespace");
  if (input.endsWith(".")) return reject("hostname must not end with a dot");
  if (input.includes("*")) return reject("wildcard hostnames are not allowed");
  if (input.includes("://")) return reject("hostname must not include a scheme");
  if (/[/?#]/.test(input)) return reject("hostname must not include a path");
  if (input.includes(":")) return reject("hostname must not include a port");

  const ascii = domainToASCII(input);
  if (!ascii) return reject("hostname is not a valid domain");
  const normalized = ascii.toLowerCase();

  if (normalized.endsWith(".")) return reject("hostname must not end with a dot");
  if (isIP(normalized) !== 0) return reject("IP addresses are not allowed");
  if (normalized === "localhost" || normalized.endsWith(".localhost")) {
    return reject("localhost is not allowed");
  }
  if (
    normalized === "trycloudflare.com" ||
    normalized.endsWith(".trycloudflare.com")
  ) {
    return reject("trycloudflare.com hostnames are not allowed");
  }
  if (normalized.length > 253) return reject("hostname is too long");
  if (!HOSTNAME_RE.test(normalized)) {
    return reject("hostname must be a fully qualified domain name");
  }
  return { ok: true, hostname: normalized };
}

export type TunnelMode =
  | { mode: "quick"; hostname: null }
  | { mode: "named"; hostname: string }
  | { mode: "named-error"; hostname: null; reason: string };

let namedHost: string | undefined;

/** INFO: Sets the hostname of the named tunnel for this process; without one, the tunnel is a quick one. */
export function setNamedTunnelHost(host?: string): void {
  namedHost = host;
}

/**
 * INFO: Reads namedTunnelHost from config.json for this process; the server calls it once when it starts.
 * REASON: A running tunnel is recognised by the current mode, so a config change must wait for a restart. Otherwise the
 * server could lose track of a tunnel that it started in the other mode.
 */
export function loadNamedTunnelHost(): void {
  setNamedTunnelHost(userNamedTunnelHost());
}

/**
 * INFO: Resolves the tunnel mode from the configured namedTunnelHost (or an explicit value). A blank one means quick mode.
 * REASON: An invalid hostname is named-error and never spawns, because a quick tunnel in its place would open an
 * unexpected public address.
 */
export function resolveTunnelMode(host: string | undefined = namedHost): TunnelMode {
  const value = host ?? "";
  if (value.trim() === "") return { mode: "quick", hostname: null };
  const validated = validateTunnelHostname(value);
  if (validated.ok) return { mode: "named", hostname: validated.hostname };
  return { mode: "named-error", hostname: null, reason: validated.reason };
}

export type TunnelTransportProtocol = "auto" | "quic" | "http2";

/** Default transport when TUNNEL_TRANSPORT_PROTOCOL is unset. HTTP/2 over TCP
 * is reliable where UDP/7844 is blocked; users can opt back into `auto`/`quic`. */
export const DEFAULT_TUNNEL_TRANSPORT_PROTOCOL: TunnelTransportProtocol = "http2";

export type TunnelTransportResolution =
  | { ok: true; value: TunnelTransportProtocol | null }
  | { ok: false; reason: string };

/**
 * Resolve TUNNEL_TRANSPORT_PROTOCOL into a cloudflared `--protocol` value.
 *
 * Unset, empty, and whitespace-only fall back to the default (`http2`).
 * Values are case-insensitive and trimmed. Anything else is an error: unlike a
 * bad hostname, there is no safe fallback — a typo must never silently launch
 * over the transport the user explicitly tried to avoid.
 */
export function resolveTunnelTransportProtocol(
  env: string | undefined = process.env.TUNNEL_TRANSPORT_PROTOCOL,
): TunnelTransportResolution {
  const raw = env ?? "";
  const value = raw.trim().toLowerCase();
  if (value === "") return { ok: true, value: DEFAULT_TUNNEL_TRANSPORT_PROTOCOL };
  if (value === "auto" || value === "quic" || value === "http2") {
    return { ok: true, value };
  }
  return {
    ok: false,
    reason: `invalid TUNNEL_TRANSPORT_PROTOCOL "${raw.trim()}" (expected auto, quic, or http2)`,
  };
}

/** FNV-1a 32-bit, hex, stable across runs and platforms. */
function fnv1aHex(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index++) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/**
 * Derive a deterministic Cloudflare tunnel name from a validated hostname.
 * Cloudflare caps names at 63 characters; longer slugs are shortened and
 * disambiguated with an 8-hex FNV-1a hash of the full hostname.
 */
export function deriveTunnelName(hostname: string): string {
  const slug = hostname
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  const name = `ucc-${slug}`;
  if (name.length <= 63) return name;
  return `ucc-${slug.slice(0, 40)}-${fnv1aHex(hostname)}`;
}

export interface CloudflaredCredentialsCheck {
  dir: string;
  certPath: string;
  certExists: boolean;
  certReadable: boolean;
}

function isReadableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Check the local cloudflared login material. Only existence and readability
 * are inspected; cert.pem content is never read.
 */
export function resolveCredentialsDir(home: string = homeDir()): CloudflaredCredentialsCheck {
  const dir = join(home, CLOUDFLARED_DIR);
  const certPath = join(dir, CERT_FILE);
  return {
    dir,
    certPath,
    certExists: existsSync(certPath),
    certReadable: isReadableFile(certPath),
  };
}

/** Local credentials cloudflared writes for a created tunnel. */
export function localTunnelCredentialsPath(
  tunnelId: string,
  dir: string = join(homeDir(), CLOUDFLARED_DIR),
): string {
  return join(dir, `${tunnelId}.json`);
}

export function hasTunnelCredentials(tunnelId: string, dir?: string): boolean {
  return isReadableFile(localTunnelCredentialsPath(tunnelId, dir));
}

/** Config path convention: <stateDir>/tunnel-<port>.yml. */
export function tunnelConfigPath(port: number, stateDir: string = useCodeCliDir()): string {
  return join(stateDir, `tunnel-${port}.yml`);
}

export interface TunnelConfigInput {
  tunnelId: string;
  credentialsFile: string;
  hostname: string;
  port: number;
}

export function generateTunnelConfig(input: TunnelConfigInput): string {
  return [
    `tunnel: ${input.tunnelId}`,
    `credentials-file: ${input.credentialsFile}`,
    "ingress:",
    `  - hostname: ${input.hostname}`,
    `    service: http://127.0.0.1:${input.port}`,
    "  - service: http_status:404",
    "",
  ].join("\n");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function namedProcessSignature(stateDir: string = useCodeCliDir()): string {
  return `cloudflared.*--config\\s+${escapeRegExp(join(stateDir, "tunnel-"))}.*\\.yml`;
}

export interface NamedTunnelSpec {
  mode: "named";
  hostname: string;
  tunnelName: string;
  expectedUrl: string;
  args: string[];
  processSignature: string;
  configPath: string;
  credentials: CloudflaredCredentialsCheck;
}

export type TunnelSpec =
  | { mode: "quick"; expectedUrl: null; args: []; processSignature: string }
  | NamedTunnelSpec
  | { mode: "named-error"; reason: string };

/**
 * Compose mode resolution, name derivation, and credential checks into the
 * spec the launch path consumes. Quick keeps the existing launch shape; a
 * named-error spec must never spawn or fall back to quick.
 */
export function resolveNamedSpec(
  port: number,
  mode: TunnelMode = resolveTunnelMode(),
  transport: TunnelTransportResolution = resolveTunnelTransportProtocol(),
): TunnelSpec {
  // A bad transport value fails closed for every mode: never spawn over a
  // transport the user did not choose.
  if (!transport.ok) return { mode: "named-error", reason: transport.reason };
  if (mode.mode === "quick") {
    return {
      mode: "quick",
      expectedUrl: null,
      args: [],
      processSignature: "cloudflared.*tunnel --url",
    };
  }
  if (mode.mode === "named-error") return { mode: "named-error", reason: mode.reason };
  const configPath = tunnelConfigPath(port);
  const protocolArgs = transport.value ? ["--protocol", transport.value] : [];
  return {
    mode: "named",
    hostname: mode.hostname,
    tunnelName: deriveTunnelName(mode.hostname),
    expectedUrl: `https://${mode.hostname}`,
    args: ["tunnel", ...protocolArgs, "--config", configPath, "run"],
    processSignature: namedProcessSignature(),
    configPath,
    credentials: resolveCredentialsDir(),
  };
}

const SAFE_TUNNEL_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

/** Tunnel ids are interpolated into a credentials path and the config YAML,
 * so anything that could escape the directory or add a line is rejected. */
export function isSafeTunnelId(tunnelId: string): boolean {
  return SAFE_TUNNEL_ID_RE.test(tunnelId);
}

export type TunnelListResult =
  | { ok: true; found: boolean; tunnelId: string | null }
  | { ok: false; error: string };

/** Parse `cloudflared tunnel list --output json` for a same-name tunnel. */
export function applyListResult(json: string, tunnelName: string): TunnelListResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(json ?? ""));
  } catch (error) {
    return { ok: false, error: `invalid cloudflared tunnel list JSON: ${(error as Error).message}` };
  }
  if (!Array.isArray(parsed)) {
    return { ok: false, error: "cloudflared tunnel list JSON must be an array" };
  }
  for (const entry of parsed) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    if (record.name !== tunnelName) continue;
    if (typeof record.id !== "string" || record.id === "") {
      return { ok: false, error: `tunnel "${tunnelName}" in cloudflared list output has no id` };
    }
    if (!isSafeTunnelId(record.id)) {
      return { ok: false, error: `tunnel "${tunnelName}" in cloudflared list output has an unsafe id` };
    }
    return { ok: true, found: true, tunnelId: record.id };
  }
  return { ok: true, found: false, tunnelId: null };
}

export type TunnelCollisionAction = "REUSE" | "REUSE_WITH_WARNING" | "CREATE";

export interface TunnelCollisionResolution {
  action: TunnelCollisionAction;
  message: string | null;
}

/**
 * Decide what to do when a same-name tunnel already exists. A missing local
 * credentials file is a warning, not permission to create a second tunnel:
 * another machine may own it.
 */
export function resolveTunnelCollision(
  found: boolean,
  localCredentialsExist: boolean,
): TunnelCollisionResolution {
  if (!found) return { action: "CREATE", message: null };
  if (localCredentialsExist) return { action: "REUSE", message: null };
  return {
    action: "REUSE_WITH_WARNING",
    message:
      "tunnel exists but no local credentials were found; another machine may be using it - reusing it without creating a second tunnel",
  };
}

export type RouteDnsLevel = "ok" | "warning" | "error";

export interface RouteDnsResult {
  status: number;
  stdout?: string;
  stderr?: string;
}

export interface RouteDnsClassification {
  level: RouteDnsLevel;
  message: string;
}

/**
 * `cloudflared tunnel route dns` exits non-zero when the record already exists.
 * That is a warning, not a provisioning failure.
 */
export function classifyRouteDnsResult(result: RouteDnsResult): RouteDnsClassification {
  const message = redactSecrets(`${result.stderr ?? ""}\n${result.stdout ?? ""}`).trim();
  if (/already exists|already configured|already in use/i.test(message)) {
    return { level: "warning", message: message || "DNS route already exists" };
  }
  if (result.status === 0) return { level: "ok", message: message || "DNS route created" };
  return {
    level: "error",
    message: message || `cloudflared exited with status ${result.status}`,
  };
}
