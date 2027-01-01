import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  readFileSync,
  writeFileSync,
  appendFileSync,
  unlinkSync,
  existsSync,
  mkdirSync,
  openSync,
  closeSync,
  statSync,
} from "node:fs";
import { open, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { useCodeCliDir } from "./state-paths";
import scheduler from "../scripts/scheduler-second/auto-connect";
import { ownIntent, readTunnelIntent, writeTunnelIntent, type TunnelIntent } from "./tunnel-intent";
import { claimPrimaryServer, otherPrimaryServer, primaryServerNotice } from "./primary-server";
import { startScheduler as startCronScheduler } from "../runner/scheduler";
import { TUNNEL_ALIVE_GRACE_MS } from "../config/constants";
import {
  applyListResult,
  classifyRouteDnsResult,
  generateTunnelConfig,
  hasTunnelCredentials,
  isSafeTunnelId,
  localTunnelCredentialsPath,
  namedProcessSignature,
  resolveNamedSpec,
  resolveTunnelCollision,
  resolveTunnelMode,
  resolveTunnelTransportProtocol,
  type NamedTunnelSpec,
  tunnelConfigPath,
} from "./tunnel-named";
import { redactTunnelText } from "./tunnel-redact";
import { whichBinary } from "./whichBin";
const watchdogAction = scheduler.watchdogAction;

function tunnelStateDir(): string {
  // Shared with tunnel-named.ts, whose config path/process signature must
  // resolve to the same directory or adoption can never match.
  return useCodeCliDir();
}
function tunnelStateFile(): string {
  return join(tunnelStateDir(), "tunnel.json");
}
/** cloudflared's stdout/stderr land here instead of pipes (see launchTunnel). */
function tunnelLogFile(): string {
  return join(tunnelStateDir(), "tunnel.log");
}

// The URL extractor scans this log's tail, so a diagnostic line quoting a
// tunnel URL must not be extractable: a stale URL in a diagnostic would
// otherwise be picked up as a live tunnel and resurrect tunnel.json. Keep the
// subdomain readable, mangle the domain so TRYCLOUDFLARE_URL_RE cannot match.
export function redactTunnelUrl(text: string): string {
  return redactTunnelText(text);
}

/** Append one timestamped, pid-attributed diagnostics line to tunnel.log.
 * This module's tunnel.json decisions (probe results, grace-window checks,
 * deletions) are logged here so a deleted state file can always be explained
 * from the log alone — the pid matters because several processes (dev
 * servers, test workers) share one state dir and one log, and attribution is
 * what keeps the log self-sufficient instead of forensics. Best-effort:
 * logging must never break the tunnel it explains. */
function tunnelEvent(message: string, logFile: string = tunnelLogFile()): void {
  try {
    mkdirSync(tunnelStateDir(), { recursive: true });
    appendFileSync(logFile, `[tunnel ${new Date().toISOString()} pid ${process.pid}] ${redactTunnelUrl(message)}\n`);
  } catch {}
}

const PROBE_TIMEOUT_MS = 3_000;
const PROBE_RETRY_DELAY_MS = 5_000;
const CLOUDFLARED_COMMAND_TIMEOUT_MS = 30_000;
const fallbackInstanceId = randomUUID();
// One per evaluation of this module, independent of USE_CODE_CLI_INSTANCE_ID:
// bun --hot re-evaluates tunnel.ts inside the same process, and the older
// evaluation stays alive (its exit handlers still fire), so supervision is
// claimed by token in the durable intent record (OQ-22).
const supervisorToken = randomUUID();

/** Deterministic test seam; production defaults to probes 5s apart. */
function probeDelayMs(deps?: TunnelDeps): number {
  if (typeof deps?.probeDelayMs === "number" && deps.probeDelayMs >= 0) return deps.probeDelayMs;
  const fromEnv = Number(process.env.TUNNEL_PROBE_DELAY_MS);
  if (Number.isFinite(fromEnv) && fromEnv >= 0) return fromEnv;
  return PROBE_RETRY_DELAY_MS;
}

function currentInstanceId(deps?: TunnelDeps): string {
  return deps?.instanceId ?? process.env.USE_CODE_CLI_INSTANCE_ID ?? fallbackInstanceId;
}

function currentOwner(deps?: TunnelDeps): TunnelOwner {
  return {
    pid: process.pid,
    instanceId: currentInstanceId(deps),
    port: typeof localServer?.port === "number" ? String(localServer.port) : undefined,
  };
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  if (pid === process.pid) return true;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/** A state written by a different, still-running instance is not ours to adopt.
 * A dead owner's state is an orphan and may be reclaimed; ownerless files stay
 * adoptable. */
function hasForeignOwner(state: PersistedTunnelState | null, deps?: TunnelDeps): boolean {
  const owner = state?.owner;
  if (!owner) return false;
  if (owner.instanceId === currentInstanceId(deps)) return false;
  if (owner.port && typeof localServer?.port === "number" && owner.port !== String(localServer.port)) return true;
  return isPidAlive(owner.pid);
}

/** Why this server must not auto-connect the named tunnel, or null. A second
 * connector on the same named tunnel makes Cloudflare split requests between
 * both origins, so a test server on another port would answer (or 502) half of
 * the real traffic. Only a live, different owner blocks: a dead owner (normal
 * restart) is replaced. */
export function namedAutoConnectBlocker(state: PersistedTunnelState | null, deps?: TunnelDeps): string | null {
  const owner = state?.owner;
  if (!owner || owner.instanceId === currentInstanceId(deps)) return null;
  // bun --hot re-evaluates this module (new fallback instance id) in the same
  // process; that is still us.
  if (owner.pid === process.pid || !isPidAlive(owner.pid)) return null;
  return `named tunnel is owned by another running server (pid ${owner.pid}, port ${owner.port ?? "unknown"}) — not starting a second connector`;
}

// The log is append-only across launches and tail reads, so it needs a cap:
// any path that adopts or tails a tunnel starts fresh over an oversized log
// instead of growing it without bound.
const LOG_MAX_BYTES = 2_000_000;
/** Single authoritative size-cap enforcement for tunnel.log. Truncates the
 * whole file to empty and leaves a redacted diagnostic; tunnelEvent redacts any
 * URL it quotes, so the diagnostic cannot resurrect a stale tunnel URL. */
function enforceTunnelLogSizeCap(logFile: string = tunnelLogFile()): boolean {
  try {
    const size = statSync(logFile, { throwIfNoEntry: false })?.size ?? 0;
    if (size <= LOG_MAX_BYTES) return false;
    closeSync(openSync(logFile, "w"));
    tunnelEvent("tunnel.log exceeded the size cap — truncated at this launch", logFile);
    return true;
  } catch {
    return false;
  }
}
/** The detached cloudflared's pid, so a new server instance can stop an
 * adopted orphan it never spawned (see stopTunnel). */
function cloudflaredPidFile(): string {
  return join(tunnelStateDir(), "cloudflared.pid");
}

/** INFO: The pid in cloudflared.pid, or null without a usable one. The process may have ended. */
function filedConnectorPid(read: NonNullable<TunnelDeps["readFileSync"]> = readFileSync): number | null {
  try {
    const pid = Number.parseInt(read(cloudflaredPidFile(), "utf8").trim(), 10);
    return pid > 1 ? pid : null;
  } catch {
    return null;
  }
}

interface TunnelOwner {
  pid: number;
  instanceId: string;
  port?: string;
}

export interface PersistedTunnelState {
  url: string | null;
  autoReconnect?: boolean;
  active?: boolean;
  port?: string;
  lastAliveAt?: string; // ISO timestamp of the last time the tunnel was confirmed alive
  /** Which process/instance last wrote this state. Ownerless files stay adoptable. */
  owner?: TunnelOwner;
  /** Set by the periodic probe when the URL stopped answering; never reused blindly. */
  stale?: boolean;
  /** Named-mode tunnel id, so a restart can skip list/create. */
  tunnelId?: string;
}

interface TunnelSession {
  id: string;
  proc: Pick<Bun.Subprocess<"ignore", number, number>, "pid" | "exitCode" | "kill">;
  output: string[];
  done: boolean;
  exitCode: number | null;
  listeners: Set<(chunk: string) => void>;
}

interface TunnelStartResult {
  id: string;
  session: TunnelSession;
  reused: boolean;
  url: string | null;
}

// Shared trycloudflare quick-tunnel URL pattern (unanchored, case-insensitive).
const TRYCLOUDFLARE_URL_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i;

// Extract a trycloudflare tunnel URL from a streamed chunk, if present.
export function extractTunnelUrl(chunk: string): string | null {
  const m = chunk.match(TRYCLOUDFLARE_URL_RE);
  return m ? m[0] : null;
}

export type ProvisioningFailureKind =
  | "rate-limited"
  | "rejected"
  | "unreachable"
  | "invalid-credentials"
  | "missing-credentials"
  | "config-invalid";

export interface ProvisioningFailure {
  kind: ProvisioningFailureKind;
  status?: number;
  message: string;
}

/**
 * Translate cloudflared's provisioning output into a user-facing error.
 * A 429 here is Cloudflare limiting *new quick tunnel creation*, not the
 * 200-in-flight-request limit of an already-running tunnel; the wording must
 * not send the reader looking for a traffic spike on their own server.
 */
function lineMatching(chunk: string, pattern: RegExp): string {
  const line = chunk.split("\n").find((entry) => pattern.test(entry)) ?? "";
  return redactTunnelUrl(line.trim()).slice(0, 300);
}

export function classifyProvisioningFailure(chunk: string): ProvisioningFailure | null {
  // Named-mode pre-flight/spawn failures. Classified before quick parsing so a
  // bad credential/config never masquerades as a transient provisioning error.
  if (/\binvalid tunnel secret\b|\bunauthorized\b/i.test(chunk)) {
    const detail = lineMatching(chunk, /invalid tunnel secret|unauthorized/i);
    return {
      kind: "invalid-credentials",
      message: `Cloudflare rejected the tunnel credentials.${detail ? ` ${detail}` : ""}`,
    };
  }
  if (
    /(?:credentials?[\s-]*file|credentials?)[^\n]*(?:not found|no such file|does not exist|missing)/i.test(chunk) ||
    /no credentials file/i.test(chunk)
  ) {
    const detail = lineMatching(chunk, /credentials?[\s-]*file|credentials?/i);
    return {
      kind: "missing-credentials",
      message: `cloudflared could not find the tunnel credentials file.${detail ? ` ${detail}` : ""}`,
    };
  }
  if (
    /(?:failed to (?:parse|unmarshal|load|read)[^\n]*config|invalid (?:tunnel )?config|error (?:parsing|loading)[^\n]*config|yaml: )/i.test(chunk)
  ) {
    const detail = lineMatching(chunk, /config|yaml:/i);
    return {
      kind: "config-invalid",
      message: `cloudflared could not load the tunnel config.${detail ? ` ${detail}` : ""}`,
    };
  }

  const statusLine = chunk.match(/quick tunnel provisioning failed with status (\d+)(?::\s*([^\n]*))?/i);
  if (statusLine) {
    const status = Number.parseInt(statusLine[1] ?? "", 10);
    const detail = redactTunnelUrl((statusLine[2] ?? "").trim()).slice(0, 300);
    if (status === 429) {
      return {
        kind: "rate-limited",
        status,
        message: "Cloudflare is rate-limiting new quick tunnels from this network. Wait a few minutes before retrying. (HTTP 429)",
      };
    }
    return {
      kind: "rejected",
      status,
      message: `Cloudflare rejected the quick tunnel request (HTTP ${status}).${detail ? ` ${detail}` : ""}`,
    };
  }

  const requestLine = chunk.match(/failed to request quick Tunnel:\s*([^\n]+)/i);
  if (requestLine) {
    const detail = redactTunnelUrl((requestLine[1] ?? "").trim()).slice(0, 300);
    return {
      kind: "unreachable",
      message: `Could not reach Cloudflare's quick tunnel service: ${detail}`,
    };
  }

  return null;
}

const sessions = new Map<string, TunnelSession>();
let tunnelUrl: string | null = null;
let lastTunnelError: string | null = null;
let activeProc: Bun.Subprocess<"ignore", number, number> | null = null;

// The actual server this module tunnels for, registered by the runner right
// after Bun.serve (the mcp-qdrant getHonoUrl pattern: read the bind address
// from the live server instance instead of re-deriving it from env). Nothing
// is hardcoded — before registration there is no origin to tunnel to.
let localServer: { hostname?: string; port?: number } | null = null;

/** Register the live server instance so tunnels target its real bind address. */
export function registerLocalServer(server: { hostname?: string; port?: number } | null): void {
  localServer = server;
  tunnelDisabledReason = null;
}

/** INFO: Set by disableTunnel when cloudflared cannot reach this server, because it serves TLS. */
let tunnelDisabledReason: string | null = null;

/** INFO: Why this server has no tunnel: it serves TLS, or another running server has it. Null when it may have one. */
export async function tunnelUnavailableReason(): Promise<string | null> {
  if (tunnelDisabledReason) return tunnelDisabledReason;
  const other = await otherPrimaryServer();
  return other && primaryServerNotice(other);
}

/**
 * Bootstrap for a server cloudflared cannot reach (it serves TLS): register it,
 * refuse later starts with `reason`, and stop the tunnel a previous plain-http
 * run on this port left behind, which would otherwise keep proxying http into
 * the TLS listener (502s) while reading as live. Only state recorded for this
 * port and not held by another live server is touched: the state dir is shared.
 * Returns true when a leftover tunnel was stopped.
 */
export async function disableTunnel(
  server: { hostname?: string; port?: number },
  reason: string,
  deps?: TunnelDeps,
): Promise<boolean> {
  registerLocalServer(server);
  tunnelDisabledReason = reason;
  const port = typeof server.port === "number" ? String(server.port) : undefined;
  const state = readPersistedState();
  const statePort = state?.owner?.port ?? state?.port;
  if (!state || !port || statePort !== port || hasForeignOwner(state, deps)) return false;
  tunnelEvent(`disableTunnel: stopping the tunnel a previous run left on port ${port} (${reason})`);
  await stopTunnel(deps);
  return true;
}

/** The local origin cloudflared forwards to. Throws before registration —
 * guessing an address here would tunnel to the wrong server. */
export function getLocalProjectUrl(): string {
  if (!localServer) {
    throw new Error(
      "No local server registered: the server bootstrap must call registerLocalServer before launching a tunnel.",
    );
  }
  // Bun's Server types hostname/port as optional; the runner always provides
  // both. Mirror getHonoUrl's hostname coalesce for the degenerate unset case.
  if (typeof localServer.port !== "number" || !Number.isFinite(localServer.port)) {
    throw new Error("Registered local server has no usable port.");
  }
  // Bracket IPv6 literals — `http://::1:3000` is not a parsable URL.
  const hostname = localServer.hostname ?? "localhost";
  const host = hostname.includes(":") && !hostname.startsWith("[") ? `[${hostname}]` : hostname;
  return `http://${host}:${localServer.port}`;
}

let autoReconnectEnabled = false;
let manualStop = false;
let reconnectPending = false;
let reconnectAttempts = 0;
const MAX_RECONNECT_ATTEMPTS = scheduler.MAX_RECONNECT_ATTEMPTS;

// When the current launch started (0 = none). A process that stays alive but
// never produces a URL is hung: the watchdog kills and relaunches it after
// this deadline instead of waiting forever.
let launchUrlTimeoutMs = scheduler.LAUNCH_URL_TIMEOUT_MS;

/** Test seam so the hung-launch watchdog can be exercised without 60s waits. */
export function setLaunchTimeoutForTests(ms: number | undefined): void {
  launchUrlTimeoutMs = ms ?? scheduler.LAUNCH_URL_TIMEOUT_MS;
}

export function runWatchdogTickForTests(): void {
  runWatchdogTick();
}
let lastLaunchAt = 0;

/** The canonical persisted state for a tunnel this instance runs or adopts. */
function writeCurrentState(url: string, deps?: TunnelDeps, tunnelId?: string) {
  tunnelEvent(`persisting tunnel.json (url ${url}, port ${localServer?.port ?? "unknown"}, autoReconnect ${autoReconnectEnabled})`);
  writePersistedState({
    url,
    autoReconnect: autoReconnectEnabled,
    active: true,
    stale: false,
    port: typeof localServer?.port === "number" ? String(localServer.port) : undefined,
    owner: currentOwner(deps),
    lastAliveAt: new Date().toISOString(),
    tunnelId,
  });
}

/** Claim a probed-alive persisted URL for this instance. Used by both GET
 * adoption and the launch sweep so the two paths stamp ownership identically. */
function adoptPersistedState(state: PersistedTunnelState, deps?: TunnelDeps) {
  if (!state.url) return;
  tunnelUrl = state.url;
  if (typeof state.autoReconnect === "boolean") autoReconnectEnabled = state.autoReconnect;
  writePersistedState({
    ...state,
    active: true,
    stale: false,
    owner: currentOwner(deps),
    lastAliveAt: new Date().toISOString(),
  });
}

/** Refresh the persisted lastAliveAt marker, or — when the file still
 * describes an older tunnel kept through its liveness grace — replace it with
 * the tunnel actually running once the old marker times out. No-op without a
 * persisted URL. */
function touchLastAlive(deps?: TunnelDeps) {
  return withStateLock(() => {
    const state = readPersistedState();
    if (!state?.url || !tunnelUrl) return;
    if (state.url === tunnelUrl) {
      writePersistedState({
        ...state,
        active: true,
        stale: false,
        lastAliveAt: new Date().toISOString(),
      });
      return;
    }
    // Leave the older URL alone while its marker is fresh — so it never gets
    // refreshed by a different running tunnel — and replace it once the
    // marker times out.
    if (!shouldReplacePersistedUrl(state, tunnelUrl)) return;
    writeCurrentState(tunnelUrl, deps);
  });
}

let periodicProbeRunning = false;

/** While a child is alive, actually probe its URL each watchdog tick. A dead
 * endpoint is recorded as stale instead of refreshing lastAliveAt and hiding
 * the failure behind an alive process. */
export async function probeLiveTunnelUrl(deps?: TunnelDeps): Promise<void> {
  if (periodicProbeRunning || !tunnelUrl || !isTunnelAlive()) return;
  periodicProbeRunning = true;
  try {
    const url = tunnelUrl;
    const probe = await isUrlAlive(url, deps);
    await withStateLock(() => {
      const state = readPersistedState();
      if (!state || state.url !== url) return;
      if (probe.ok) {
        tunnelEvent(`periodic probe OK (${probe.detail}) — keeping tunnel.json alive`);
        writePersistedState({
          ...state,
          active: true,
          stale: false,
          owner: state.owner ?? currentOwner(),
          lastAliveAt: new Date().toISOString(),
        });
        return;
      }
      // A negative DNS answer for a just-created quick tunnel is common while
      // the hostname propagates or the local resolver holds a negative cache
      // entry. The process is still alive and the tunnel may already be
      // serving, so apply the same liveness grace as recovery: keep the state
      // fresh until the marker itself expires instead of raising a false
      // stale alert on the first failed probe.
      if (isRecentlyAlive(state.lastAliveAt)) {
        const ageSec = Math.round((Date.now() - Date.parse(state.lastAliveAt!)) / 1000);
        tunnelEvent(
          `periodic probe failed (${probe.detail}) — lastAliveAt is ${ageSec}s old, ` +
          `inside the ${TUNNEL_ALIVE_GRACE_MS / 1000}s grace window; keeping tunnel.json alive`,
        );
        return;
      }
      tunnelEvent(`periodic probe failed (${probe.detail}) — marking tunnel.json stale`);
      writePersistedState({ ...state, active: false, stale: true });
    });
  } finally {
    periodicProbeRunning = false;
  }
}

let watchdogDisabled = false;

function runWatchdogTick() {
  if (watchdogDisabled) return;
  if (reconnectPending && !manualStop && autoReconnectEnabled) {
    if (reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
      reconnectPending = false;
      autoReconnectEnabled = false;
      watchdogDisabled = true;
      tunnelEvent("reconnect attempts exhausted — auto-reconnect disabled");
      return;
    }
    reconnectPending = false;
    void launchTunnel(supervisorDeps).catch(() => {});
    return;
  }
    const launchTimedOut =
      !tunnelUrl && isTunnelAlive() && lastLaunchAt > 0 &&
      Date.now() - lastLaunchAt > launchUrlTimeoutMs;
    const action = watchdogAction({
      manualStop,
      processAlive: isTunnelAlive(),
      hasUrl: !!tunnelUrl,
      launchTimedOut,
      backoffPending: reconnectPending,
      autoReconnect: autoReconnectEnabled,
      attempts: reconnectAttempts,
      maxAttempts: MAX_RECONNECT_ATTEMPTS,
    });
    if (action === "touch") void probeLiveTunnelUrl().catch(() => {});
    else if (action === "relaunch") {
      if (launchTimedOut) {
        tunnelEvent(
          `watchdog: launch produced no URL within ${launchUrlTimeoutMs / 1000}s — ` +
          `killing the hung process and relaunching (attempt ${reconnectAttempts + 1}/${MAX_RECONNECT_ATTEMPTS})`,
        );
        if (activeProc && activeProc.exitCode === null) {
          try { activeProc.kill(); } catch {}
        }
        reconnectAttempts += 1;
        void launchTunnel(supervisorDeps).catch(() => {});
      } else {
        void (async () => {
          const url = tunnelUrl ?? readPersistedState()?.url ?? null;
          if (url && isPersistableTunnelUrl(url)) {
            const probe = await isUrlAlive(url);
            if (probe.ok) {
              tunnelEvent(`watchdog: adopted URL still answers (${probe.detail}) — keeping it`);
              touchLastAlive();
              return;
            }
            tunnelEvent(`watchdog: adopted URL probe failed (${probe.detail}) — scheduling reconnect`);
          }
          scheduleReconnect();
        })();
      }
    } else if (action === "stop") {
      tunnelEvent(
        `watchdog: stopping supervision ` +
        `(${launchTimedOut ? "launch-timeout cap reached" : manualStop ? "manual stop" : "reconnect cap reached"})`,
      );
      if (launchTimedOut && activeProc && activeProc.exitCode === null) {
        try { activeProc.kill(); } catch {}
      }
      watchdogDisabled = true;
    }
}

export function readPersistedState(): PersistedTunnelState | null {
  try {
    const file = tunnelStateFile();
    if (!existsSync(file)) return null;
    const v = JSON.parse(readFileSync(file, "utf8"));
    if (!v || typeof v !== "object") return null;
    return {
      url: typeof v.url === "string" ? v.url : null,
      autoReconnect: typeof v.autoReconnect === "boolean" ? v.autoReconnect : undefined,
      active: typeof v.active === "boolean" ? v.active : undefined,
      port: typeof v.port === "string" ? v.port : undefined,
      lastAliveAt: typeof v.lastAliveAt === "string" ? v.lastAliveAt : undefined,
      owner: v.owner && typeof v.owner === "object" && Number.isInteger(v.owner.pid) && typeof v.owner.instanceId === "string"
        ? {
          pid: v.owner.pid,
          instanceId: v.owner.instanceId,
          port: typeof v.owner.port === "string" ? v.owner.port : undefined,
        }
        : undefined,
      stale: typeof v.stale === "boolean" ? v.stale : undefined,
      tunnelId: typeof v.tunnelId === "string" ? v.tunnelId : undefined,
    };
  } catch { return null; }
}

function writePersistedUrl(url: string, deps?: TunnelDeps, tunnelId?: string) {
  // Serialize with the other persisted-state writers (touch/reconcile) so a
  // write for a newer URL can't be clobbered by an in-flight reconcile of an
  // older one.
  void withStateLock(() => {
    const existing = readPersistedState();
    // Keep a recently-alive persisted URL (e.g. an adopted orphan left behind
    // by a server restart) — only replace it once its marker times out.
    if (!shouldReplacePersistedUrl(existing, url)) {
      tunnelEvent(
        `not replacing persisted URL ${existing?.url} with ${url}: ` +
        `the existing tunnel's lastAliveAt is still inside the liveness grace window`,
      );
      return;
    }
    writeCurrentState(url, deps, tunnelId);
  });
}
export function writePersistedState(state: PersistedTunnelState) {
  try {
    mkdirSync(tunnelStateDir(), { recursive: true });
    writeFileSync(tunnelStateFile(), JSON.stringify(state), "utf8");
  } catch (e) {
    tunnelEvent(`failed to write tunnel.json: ${String(e)}`);
  }
}

/** Delete tunnel.json, recording why in tunnel.log — every removal decision
 * must be diagnosable from the log alone. No-op (and silent) when the file is
 * already gone. */
function removePersistedFile(reason: string, file: string = tunnelStateFile()) {
  try {
    if (existsSync(file)) {
      tunnelEvent(`deleting tunnel.json: ${reason}`);
      unlinkSync(file);
    }
  } catch {}
}

// Serialized persisted-state mutations: a read-modify-write (the watchdog's
// touch) must not interleave with a reconcile's write or removal, or one
// writer clobbers the other's fields.
let stateLock: Promise<unknown> = Promise.resolve();

/** Run `fn` after every previously queued state mutation completes. */
function withStateLock<T>(fn: () => T | Promise<T>): Promise<T> {
  const run = stateLock.then(fn);
  stateLock = run.catch(() => undefined);
  return run;
}

/** True when `lastAliveAt` falls inside the liveness grace window. */
export function isRecentlyAlive(lastAliveAt: string | undefined, graceMs: number = TUNNEL_ALIVE_GRACE_MS): boolean {
  if (!lastAliveAt) return false;
  const at = Date.parse(lastAliveAt);
  if (!Number.isFinite(at)) return false;
  const age = Date.now() - at;
  return age >= 0 && age <= graceMs;
}

/**
 * Decide whether a newly extracted tunnel URL may replace the persisted
 * state. A *different* URL whose liveness marker is still fresh is kept, so
 * a quick server restart does not drop the last known-good tunnel.json
 * before an adoption retry can use it; it is replaced once the marker times
 * out (or when there is no state, the URL is unchanged, or it is stale).
 */
export function shouldReplacePersistedUrl(existing: PersistedTunnelState | null, newUrl: string): boolean {
  if (!existing?.url) return true;
  if (existing.url === newUrl) return true;
  return !isRecentlyAlive(existing.lastAliveAt);
}

/**
 * INFO: True for exactly a trycloudflare URL in quick mode, or https:// plus namedTunnelHost in named mode.
 * REASON: Any other URL in the state file is corrupt or tampered, and a probe would make the server fetch any host.
 */
export function isPersistableTunnelUrl(url: string): boolean {
  const resolved = resolveTunnelMode();
  if (resolved.mode === "named") return url === `https://${resolved.hostname}`;
  if (resolved.mode === "named-error") return false;
  const m = url.match(TRYCLOUDFLARE_URL_RE);
  return !!m && m[0] === url;
}

// Probe a persisted tunnel URL once and reconcile the on-disk state:
//   alive          → refresh the liveness marker and keep the state
//   recently alive → keep it too (a failed probe is treated as transient)
//   otherwise      → delete the state
// Single source of truth for the adopt/keep/clear decision.
async function reconcilePersistedUrl(
  url: string,
  state: PersistedTunnelState | null,
  deps?: TunnelDeps,
): Promise<{ alive: boolean; removed: boolean }> {
  if (!isPersistableTunnelUrl(url)) {
    await withStateLock(() =>
      removePersistedFile(`persisted URL failed validation — not a trycloudflare quick-tunnel URL (${url})`));
    return { alive: false, removed: true };
  }
  const probe = await isUrlAlive(url, deps);
  if (probe.ok) {
    tunnelEvent(`liveness probe OK (${probe.detail}) — tunnel.json kept, lastAliveAt refreshed`);
    await withStateLock(() => {
      // Re-read inside the lock so a concurrent writer's fields survive.
      const fresh = readPersistedState();
      // A concurrent writer removed the file (explicit stop) or replaced it
      // with a different, still-fresh URL — either way their write wins.
      if (!fresh) return;
      if (fresh.url && fresh.url !== url && isRecentlyAlive(fresh.lastAliveAt)) return;
      const base = fresh.url === url ? fresh : state;
      writePersistedState({
        url,
        autoReconnect: base?.autoReconnect,
        active: true,
        stale: false,
        port: base?.port,
        owner: currentOwner(deps),
        lastAliveAt: new Date().toISOString(),
        tunnelId: base?.tunnelId,
      });
    });
    return { alive: true, removed: false };
  }
  tunnelEvent(`liveness probe failed (${probe.detail})`);
  if (isRecentlyAlive(state?.lastAliveAt)) {
    const ageSec = Math.round((Date.now() - Date.parse(state!.lastAliveAt!)) / 1000);
    tunnelEvent(
      `lastAliveAt is ${ageSec}s old, inside the ${TUNNEL_ALIVE_GRACE_MS / 1000}s grace window — ` +
      `tunnel.json kept despite the failed probe`,
    );
    return { alive: false, removed: false };
  }
  await withStateLock(() =>
    removePersistedFile(
      `liveness probe failed (${probe.detail}) and lastAliveAt outside the ${TUNNEL_ALIVE_GRACE_MS / 1000}s grace window`,
    ));
  return { alive: false, removed: true };
}

// Prune the persisted state: keep it while the tunnel URL still answers, and
// for a short grace window after the last confirmed-alive marker. Only delete
// once the URL is unresponsive and that marker has gone stale.
export async function prunePersistedUrl(deps?: TunnelDeps): Promise<boolean> {
  const state = readPersistedState();
  const url = state?.url ?? null;
  if (!url) {
    await withStateLock(() => removePersistedFile("no persisted URL to keep"));
    return true;
  }
  return (await reconcilePersistedUrl(url, state, deps)).removed;
}
// A tunnel URL is alive when its cloudflared endpoint answers at all: a 5xx
// from the origin behind a live tunnel (502 Bad Gateway while the local
// server is still binding its port after a restart) still proves the tunnel
// serves — it heals once the origin is up. Only a dead tunnel counts as
// gone: connection failure, or Cloudflare edge's 530 (tunnel unreachable).
// A first failure is retried once ~5s later so a slow start or a transient
// edge error cannot make us kill a live tunnel.
type ProbeResponse = { status: number };

async function probeUrlOnce(url: string, deps?: TunnelDeps): Promise<{ ok: boolean; detail: string }> {
  try {
    const r: ProbeResponse = await (deps?.fetch ?? globalThis.fetch)(url, {
      method: "HEAD",
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (r.status !== 530) return { ok: true, detail: `HTTP ${r.status}` };
    return { ok: false, detail: "HTTP 530 (tunnel unreachable at the Cloudflare edge)" };
  } catch (e) {
    return { ok: false, detail: `no response (${String(e)})` };
  }
}

async function isUrlAlive(url: string, deps?: TunnelDeps): Promise<{ ok: boolean; detail: string }> {
  const first = await probeUrlOnce(url, deps);
  if (first.ok) return first;
  await new Promise<void>((resolve) => (deps?.setTimeout ?? setTimeout)(resolve, probeDelayMs(deps)));
  const second = await probeUrlOnce(url, deps);
  if (second.ok) return second;
  return { ok: false, detail: `${first.detail}; retry: ${second.detail}` };
}

/** A cloudflared an earlier evaluation of this module spawned in this same process (bun --hot reload). */
let adoptedConnectorPid: number | null = null;

function isTunnelAlive(): boolean {
  if (activeProc && activeProc.exitCode === null) return true;
  return adoptedConnectorPid !== null && isPidAlive(adoptedConnectorPid);
}

/** Write this process's intent record and claim supervision for this evaluation. */
function recordIntent(patch: Partial<Pick<TunnelIntent, "connectorPid" | "stopped">> = {}): void {
  const dir = tunnelStateDir();
  const prev = ownIntent(dir);
  writeTunnelIntent(dir, {
    pid: process.pid,
    ...(typeof localServer?.port === "number" ? { port: localServer.port } : {}),
    supervisor: supervisorToken,
    connectorPid: prev?.connectorPid ?? null,
    stopped: prev?.stopped ?? false,
    ...patch,
  });
}

/** A newer evaluation of this module (bun --hot) supervises the tunnel now; this one must not act. */
function isStaleEvaluation(): boolean {
  const intent = ownIntent(tunnelStateDir());
  return !!intent && intent.supervisor !== supervisorToken;
}

/**
 * Run one short-lived process lookup without blocking the event loop.
 *
 * `ps`/`pgrep` normally answer in a few milliseconds, but a wedged one would
 * freeze the whole server while it hangs. The answer is still needed inline,
 * so these helpers await a Bun.spawn instead of blocking the event loop.
 */
async function runLookup(cmd: string, args: string[], deps?: TunnelDeps): Promise<string> {
  if (deps?.lookup) return deps.lookup(cmd, args);
  const proc = Bun.spawn([cmd, ...args], { stdin: "ignore", stdout: "pipe", stderr: "ignore", env: process.env });
  const out = await new Response(proc.stdout).text();
  await proc.exited;
  return out;
}

async function processCommand(pid: number, deps?: TunnelDeps): Promise<string> {
  try {
    return await runLookup("ps", ["-o", "command=", "-p", String(pid)], deps);
  } catch {
    return "";
  }
}

/** ppid + command in one ps call, or null when the row can't be read. */
async function processRow(pid: number, deps?: TunnelDeps): Promise<{ ppid: number; cmd: string } | null> {
  try {
    const row = await runLookup("ps", ["-o", "ppid=,command=", "-p", String(pid)], deps);
    const m = row.trim().match(/^(\d+)\s(.*)$/s);
    return m ? { ppid: Number.parseInt(m[1] ?? "", 10), cmd: m[2] ?? "" } : null;
  } catch {
    return null;
  }
}

/**
 * Reload adoption: a cold evaluation finds the connector an earlier evaluation
 * of this same process spawned (detached, but still our child: ppid is us)
 * still running with our spawn signature, and keeps it instead of starting a
 * second connector on the same tunnel. The candidate comes from the intent
 * record, else from cloudflared.pid, so the first reload after upgrading from
 * code that never wrote the record is covered too. After a real restart the
 * old connector's parent is gone, so restart adoption stays with the sweep.
 */
async function adoptReloadedConnector(prior: TunnelIntent | null, deps?: TunnelDeps): Promise<boolean> {
  const pid = prior?.connectorPid ?? filedConnectorPid();
  if (pid === null || !Number.isInteger(pid) || pid <= 1 || !isPidAlive(pid)) return false;
  const row = await processRow(pid, deps);
  const cmd = row?.cmd ?? "";
  const ours = resolveTunnelMode().mode === "named" ? isNamedCloudflaredSpawnSignature(cmd) : isCloudflaredSpawnSignature(cmd);
  if (!ours || row?.ppid !== process.pid) {
    tunnelEvent(`initTunnel: connector pid ${pid} is not our running child cloudflared (ppid ${row?.ppid ?? "?"}) — not adopting`);
    return false;
  }
  adoptedConnectorPid = pid;
  const state = readPersistedState();
  if (state?.url && isPersistableTunnelUrl(state.url)) {
    tunnelUrl = state.url;
    if (typeof state.autoReconnect === "boolean") autoReconnectEnabled = state.autoReconnect;
    // Ownership moves to this evaluation; liveness fields stay as the probe left them.
    writePersistedState({ ...state, owner: currentOwner(deps) });
  }
  recordIntent({ connectorPid: pid });
  tunnelEvent(`initTunnel: module reloaded — adopting our running cloudflared pid ${pid} instead of starting another connector`);
  return true;
}

/** Stop the adopted connector before a relaunch replaces it (the pid-recycling guard as in stopTunnel). */
async function stopAdoptedConnector(reason: string, deps?: TunnelDeps): Promise<void> {
  const pid = adoptedConnectorPid;
  adoptedConnectorPid = null;
  if (pid === null || !isPidAlive(pid)) return;
  const cmd = await processCommand(pid, deps);
  if (!cmd.includes("cloudflared")) return;
  tunnelEvent(`stopping adopted cloudflared pid ${pid} (${reason})`);
  try { (deps?.kill ?? process.kill)(pid, "SIGTERM"); } catch {}
}

// The orphan-kill signature: our spawned cloudflared always targets the local
// origin, but the hostname may drift across restarts (options.host), so any
// loopback target matches. A decoy pointing at a remote URL does not.
const LOCAL_TARGET_RE = /tunnel --url http:\/\/(localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[::1\]):/;

/** True when a command line carries our cloudflared spawn signature (binary
 * name + loopback tunnel target). Used by the launch sweep's orphan check;
 * stopTunnel's pid verification is deliberately relaxed (any cloudflared) —
 * an explicit stop means stop, so the two scopes must not drift into each
 * other's jobs. */
export function isCloudflaredSpawnSignature(cmd: string): boolean {
  return cmd.includes("cloudflared") && LOCAL_TARGET_RE.test(cmd);
}

/** True for a named launch carrying our stateDir config path. */
export function isNamedCloudflaredSpawnSignature(
  cmd: string,
  stateDir: string = tunnelStateDir(),
): boolean {
  if (!cmd.includes("cloudflared")) return false;
  try {
    return new RegExp(namedProcessSignature(stateDir)).test(cmd);
  } catch {
    return false;
  }
}

// Bound the per-session replay history: a late stream connection gets the
// recent tail only, but memory no longer grows with a long-running tunnel's
// log.
const MAX_SESSION_OUTPUT_CHUNKS = 500;

function notify(s: TunnelSession, chunk: string) {
  s.output.push(chunk);
  if (s.output.length > MAX_SESSION_OUTPUT_CHUNKS) {
    s.output.splice(0, s.output.length - MAX_SESSION_OUTPUT_CHUNKS);
  }
  for (const l of s.listeners) {
    try { l(chunk); } catch {}
  }
}

// Finished sessions stay in the map so a late stream connection can still
// replay their log — but only the most recent ones, or repeated relaunches
// would grow the map without bound. Evicted ids answer "session not found".
const MAX_DONE_SESSIONS = 20;

function pruneSessions() {
  const done = [...sessions.entries()].filter(([, s]) => s.done && s.listeners.size === 0);
  const excess = done.length - MAX_DONE_SESSIONS;
  if (excess > 0) {
    for (const [id] of done.slice(0, excess)) sessions.delete(id);
  }
}

/** A reused tunnel has no child process to stream. Give the API a finished
 * session so `?stream=<id>` answers once with a short message instead of
 * hanging forever waiting for an exit event that will never happen. */
function makeAdoptedSession(url: string): TunnelSession {
  const id = randomUUID();
  const s: TunnelSession = {
    id,
    proc: { pid: 0, exitCode: 0, kill: () => {} },
    output: [`Adopted existing tunnel (no new process started): ${url}\n`],
    done: true,
    exitCode: 0,
    listeners: new Set(),
  };
  sessions.set(id, s);
  pruneSessions();
  return s;
}

function clearReconnectTimer() {
  reconnectPending = false;
}

// Stale untracked cloudflared processes (orphans from a killed server run)
// are not covered by activeProc or the pid file — both only ever name the
// most recent launch, so several can pile up (observed 3 concurrent). Before
// spawning a new tunnel, sweep the process list for candidates carrying our
// spawn signature — a loopback tunnel target (LOCAL_TARGET_RE) — and stop
// them, so only one tunnel serves the origin. Unrelated processes and decoys
// pointing elsewhere survive: the sweep kills without an operator's intent,
// so its scope stays stricter than stopTunnel's relaxed explicit-stop check.
// Orphan-only scope: a reparented process (ppid 1 = launchd/init) is the
// fingerprint of a dead owner — its spawning server is gone. A cloudflared
// whose parent is still alive belongs to a LIVE instance (another server or
// this test/dev server), and sweeping it turns two coexisting instances into
// a mutual-kill loop: each launch kills the other's tunnel, whose watchdog
// relaunches and kills back (observed live: the dev server's sweep SIGTERMed
// test fakes ~1s after launch, before their delayed URL lines were written).
export async function killStaleCloudflared(
  keepPids: Iterable<number>,
  deps?: TunnelDeps,
): Promise<{ killed: number; adoptedUrl: string | null }> {
  let killed = 0;
  try {
    const keep = new Set(keepPids);
    keep.add(process.pid);
    const outputs: string[] = [];
    for (const pattern of [
      "cloudflared.*tunnel --url",
      "cloudflared.*--config .*tunnel-.*\\.yml",
    ]) {
      try {
        outputs.push(await runLookup("pgrep", ["-f", pattern], deps));
      } catch {}
    }
    const candidates = [...new Set(outputs.join("\n").split("\n")
      .map((line: string) => Number.parseInt(line.trim(), 10))
      .filter((pid: number) => Number.isInteger(pid) && pid > 1 && !keep.has(pid)))];

    // Before any SIGTERM, probe the URL the pid file owns. An answer proves
    // this is a live adopted tunnel, not an orphan to sweep; claiming it also
    // stops the mutual-kill loop between coexisting dev/test instances.
    if (!deps?.forceNew && candidates.length > 0) {
      const state = readPersistedState();
      const recordedPid = filedConnectorPid(deps?.readFileSync);
      if (
        state?.url && !state.stale && isPersistableTunnelUrl(state.url) &&
        recordedPid !== null && candidates.includes(recordedPid) &&
        !hasForeignOwner(state, deps)
      ) {
        // Named adoption is stricter: the process must carry OUR config path,
        // not merely be some cloudflared that happens to answer the URL.
        let signatureOk = true;
        if (resolveTunnelMode().mode === "named") {
          let recordedCmd = "";
          try {
            recordedCmd = await runLookup(
              "ps", ["-o", "command=", "-p", String(recordedPid)], deps,
            );
          } catch {}
          signatureOk = isNamedCloudflaredSpawnSignature(recordedCmd);
          if (!signatureOk) {
            tunnelEvent(
              `launchTunnel: pid ${recordedPid} answers but does not carry our named config signature — not adopting`,
            );
          }
        }
        if (signatureOk) {
          const probe = await isUrlAlive(state.url, deps);
          if (probe.ok) {
            tunnelEvent(`launchTunnel: pid-file URL still answers (${probe.detail}) — adopting pid ${recordedPid} and skipping the stale sweep`);
            adoptPersistedState(state, deps);
            return { killed: 0, adoptedUrl: state.url };
          }
        }
      }
    }

    for (const pid of candidates) {
      try {
        // One ps call carries both filters: ppid (orphan check) and command
        // (spawn signature). A parse failure reads as "no orphan evidence" —
        // the candidate is spared rather than guessed at.
        const row = await runLookup("ps", ["-o", "ppid=,command=", "-p", String(pid)], deps);
        const m = row.trim().match(/^(\d+)\s(.*)$/s);
        if (!m) continue;
        const ppid = Number.parseInt(m[1] ?? "", 10);
        const cmd = m[2] ?? "";
        if (!isCloudflaredSpawnSignature(cmd) && !isNamedCloudflaredSpawnSignature(cmd)) continue;
        if (Number.isInteger(ppid) && ppid > 1) continue;
        try { (deps?.kill ?? process.kill)(pid, "SIGTERM"); killed += 1; } catch {}
        tunnelEvent(`launchTunnel: killed stale untracked cloudflared pid ${pid} (${cmd.trim()})`);
      } catch {}
    }
  } catch {}
  return { killed, adoptedUrl: null };
}

// Keep the most recent supervisor deps so watchdog/backoff relaunches keep
// using the same spawn/runner seams as the original launch (production passes
// nothing; tests inject fakes).
let supervisorDeps: TunnelDeps | undefined;

// Shared by the exit handler and the watchdog so both reconnect paths follow
// the same backoff schedule with the same guards.
function scheduleReconnect() {
  scheduler.scheduleReconnect({
    getAttempts: () => reconnectAttempts,
    setAttempts: (n: number) => { reconnectAttempts = n; },
    getPending: () => reconnectPending,
    setPending: (v: boolean) => { reconnectPending = v; },
    isManualStop: () => manualStop,
    isAutoReconnectEnabled: () => autoReconnectEnabled,
    launch: () => { void launchTunnel(supervisorDeps); },
    tunnelEvent,
  });
}



export interface TunnelDeps {
  spawn?: (...args: any[]) => any;
  which?: (bin: string) => string | null | undefined;
  mkdirSync?: (...args: any[]) => any;
  statSync?: (...args: any[]) => any;
  openSync?: (...args: any[]) => any;
  closeSync?: (...args: any[]) => any;
  readFileSync?: (...args: any[]) => any;
  writeFileSync?: (...args: any[]) => any;
  existsSync?: (...args: any[]) => boolean;
  unlinkSync?: (...args: any[]) => any;
  fetch?: (input: any, init?: any) => Promise<any>;
  kill?: (pid: number, signal?: any) => boolean;
  setTimeout?: (...args: any[]) => any;
  setInterval?: (...args: any[]) => any;
  tailIntervalMs?: number;
  /** Process-lookup runner (`ps`/`pgrep`); tests inject a fake, production spawns. */
  lookup?: (cmd: string, args: string[]) => Promise<string>;
  /** Provisioning runner (list/create/route); tests inject a fake. */
  spawnSync?: (...args: any[]) => any;
  /** Test seam for the retry gap; production keeps PROBE_RETRY_DELAY_MS. */
  probeDelayMs?: number;
  /** Explicit owner for tests/workers; production uses process env or a per-process uuid. */
  instanceId?: string;
  /** Skip adoption so an explicit "new tunnel" request really spawns. */
  forceNew?: boolean;
}

interface CloudflaredCommandResult {
  status: number;
  stdout: string;
  stderr: string;
}

function runCloudflaredCommand(args: string[], deps?: TunnelDeps): CloudflaredCommandResult {
  const bin = process.env.CLOUDFLARED_BIN || "cloudflared";
  try {
    // spawnSync blocks the whole server event loop, so a wedged cloudflared
    // call must not be allowed to hang it forever.
    const result = (deps?.spawnSync ?? spawnSync)(bin, args, {
      encoding: "utf8",
      timeout: CLOUDFLARED_COMMAND_TIMEOUT_MS,
    });
    return {
      status: typeof result?.status === "number" ? result.status : 1,
      stdout: String(result?.stdout ?? ""),
      stderr: String(result?.stderr ?? result?.error ?? ""),
    };
  } catch (error) {
    return { status: 1, stdout: "", stderr: String(error) };
  }
}

function parseCreatedTunnelId(output: string): string | null {
  const trimmed = output.trim();
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed.id === "string" && parsed.id) return parsed.id;
  } catch {}
  const match = trimmed.match(
    /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i,
  );
  return match ? match[0] : null;
}

type NamedPreparation =
  | { ok: true; tunnelId: string }
  | { ok: false; error: string };

/**
 * Pre-flight for named mode: reuse a persisted tunnel+credentials pair, or
 * list/create and route DNS; then regenerate the config for the CURRENT port.
 * Any failure is terminal for this launch — never fall back to quick.
 */
function prepareNamedTunnel(spec: NamedTunnelSpec, deps?: TunnelDeps): NamedPreparation {
  const persisted = readPersistedState();
  let tunnelId: string | null = null;
  let tunnelReused = false;

  // REASON: The tunnel name and the DNS route come from the hostname, so a changed namedTunnelHost needs list/create
  // again. Otherwise the old tunnel would run.
  const persistedMatchesHost = persisted?.url === spec.expectedUrl;
  if (
    persistedMatchesHost &&
    persisted?.tunnelId &&
    isSafeTunnelId(persisted.tunnelId) &&
    hasTunnelCredentials(persisted.tunnelId)
  ) {
    tunnelId = persisted.tunnelId;
    tunnelReused = true;
    tunnelEvent(`named preflight: reusing persisted tunnel ${tunnelId} — skipping list/create`);
  } else {
    if (!spec.credentials.certReadable) {
      return {
        ok: false,
        error: `missing-credentials: ${spec.credentials.certPath} is missing or unreadable`,
      };
    }
    const listed = runCloudflaredCommand(["tunnel", "list", "--output", "json"], deps);
    if (listed.status !== 0) {
      const detail = redactTunnelUrl((listed.stderr || listed.stdout).trim()).slice(0, 300);
      return { ok: false, error: `cloudflared tunnel list failed${detail ? `: ${detail}` : ""}` };
    }
    const parsed = applyListResult(listed.stdout, spec.tunnelName);
    if (!parsed.ok) return { ok: false, error: parsed.error };

    const localCredentials = parsed.found && parsed.tunnelId
      ? hasTunnelCredentials(parsed.tunnelId)
      : false;
    const collision = resolveTunnelCollision(parsed.found, localCredentials);
    if (collision.action === "CREATE") {
      const created = runCloudflaredCommand(["tunnel", "create", spec.tunnelName], deps);
      if (created.status !== 0) {
        const detail = redactTunnelUrl((created.stderr || created.stdout).trim()).slice(0, 300);
        return { ok: false, error: `cloudflared tunnel create failed${detail ? `: ${detail}` : ""}` };
      }
      tunnelId = parseCreatedTunnelId(created.stdout);
      if (!tunnelId) {
        return { ok: false, error: "cloudflared tunnel create did not return a tunnel id" };
      }
    } else {
      tunnelId = parsed.tunnelId;
      if (!tunnelId) return { ok: false, error: "cloudflared list returned no tunnel id to reuse" };
      tunnelReused = true;
      if (collision.message) tunnelEvent(`named preflight: ${collision.message}`);
    }
  }

  const port = localServer?.port;
  if (typeof port !== "number" || !Number.isFinite(port)) {
    return { ok: false, error: "no registered local server port for the named tunnel config" };
  }

  if (spec.credentials.certReadable) {
    const route = runCloudflaredCommand(
      ["tunnel", "route", "dns", spec.tunnelName, spec.hostname], deps,
    );
    const classified = classifyRouteDnsResult(route);
    if (classified.level === "error") {
      // An existing tunnel usually already has its DNS record; a transient
      // route-dns failure must not stop a tunnel that can still serve.
      if (!tunnelReused) return { ok: false, error: `route dns failed: ${classified.message}` };
      tunnelEvent(
        `named preflight: route dns failed while reusing tunnel — continuing (${classified.message})`,
      );
    }
    if (classified.level === "warning") {
      tunnelEvent(`named preflight: ${classified.message}`);
    }
  } else {
    tunnelEvent("named preflight: cert.pem missing — skipping route-dns (using existing credentials)");
  }

  const credentialsFile = localTunnelCredentialsPath(tunnelId);
  const config = generateTunnelConfig({
    tunnelId,
    credentialsFile,
    hostname: spec.hostname,
    port,
  });
  try {
    mkdirSync(dirname(spec.configPath), { recursive: true });
    writeFileSync(spec.configPath, config, "utf8");
  } catch (error) {
    return {
      ok: false,
      error: `could not write tunnel config ${spec.configPath}: ${String(error)}`,
    };
  }
  return { ok: true, tunnelId };
}

export async function launchTunnel(deps?: TunnelDeps): Promise<TunnelStartResult | null> {
  if (deps) supervisorDeps = deps;
  // An explicit stop can race the watchdog's hung-launch relaunch: spawning
  // after the stop would leave an unadopted orphan cloudflared nobody stops.
  if (manualStop) return null;
  // A reconnect scheduled by a stale bun --hot evaluation must never spawn: the
  // current evaluation supervises (and may already run) the connector.
  if (isStaleEvaluation()) {
    tunnelEvent("launchTunnel: stale module evaluation (replaced by bun --hot) — not launching");
    return null;
  }
  // Resolve the transport before mode handling so an invalid value blocks both
  // quick and named paths with no spawn and no silent fallback.
  const transport = resolveTunnelTransportProtocol();
  if (!transport.ok) {
    lastTunnelError = `transport-error: ${transport.reason}`;
    tunnelEvent(`launch aborted: ${lastTunnelError}`);
    return null;
  }
  const mode = resolveTunnelMode();
  if (mode.mode === "named-error") {
    // REASON: A quick tunnel in place of an invalid namedTunnelHost would open an unexpected public address.
    lastTunnelError = `named-error: ${mode.reason}`;
    tunnelEvent(`launch aborted: named-error — ${mode.reason}`);
    return null;
  }
  const projectUrl = getLocalProjectUrl();
  // CLOUDFLARED_BIN overrides the binary (tests point it at a fake — Bun.which
  // and Bun.spawn do not see a runtime-modified PATH).
  const cloudflaredBin = process.env.CLOUDFLARED_BIN || "cloudflared";
  let args = [cloudflaredBin, "tunnel", "--url", projectUrl];
  // Flags remain valid after --url, and keeping "--url" adjacent preserves the
  // `cloudflared.*tunnel --url` orphan/stop signature used to adopt or kill us.
  if (transport.value !== null) args.push("--protocol", transport.value);

  // Sweep untracked stale processes first, keeping every tracked live proc
  // (the sessions map holds each launch's proc) so the explicit kill below is
  // the only signal they get.
  const keepPids = new Set<number>();
  for (const s of sessions.values()) {
    if (s.proc.exitCode === null) keepPids.add(s.proc.pid);
  }
  const sweep = await killStaleCloudflared(keepPids, deps);
  if (sweep.adoptedUrl) {
    // Adoption returns before the launch-time log setup below, so enforce the
    // cap here too: a reused tunnel must not keep an oversized log forever.
    enforceTunnelLogSizeCap();
    const session = makeAdoptedSession(sweep.adoptedUrl);
    return { id: session.id, session, reused: true, url: sweep.adoptedUrl };
  }

  if (activeProc && activeProc.exitCode === null) {
    try { activeProc.kill(); } catch {}
    activeProc = null;
  }
  await stopAdoptedConnector("replaced by a new launch", deps);

  let namedSpec: NamedTunnelSpec | null = null;
  let namedTunnelId: string | null = null;
  if (mode.mode === "named") {
    const port = localServer?.port;
    if (typeof port !== "number" || !Number.isFinite(port)) {
      lastTunnelError = "named-error: no registered local server port";
      tunnelEvent("launch aborted: named mode has no local server port");
      return null;
    }
    const resolved = resolveNamedSpec(port, mode, transport);
    if (resolved.mode !== "named") {
      lastTunnelError = `named-error: ${resolved.mode === "named-error" ? resolved.reason : "not a named spec"}`;
      tunnelEvent(`launch aborted: ${lastTunnelError}`);
      return null;
    }
    const prepared = prepareNamedTunnel(resolved, deps);
    if (!prepared.ok) {
      lastTunnelError = `named-error: ${prepared.error}`;
      tunnelEvent(`launch aborted: ${lastTunnelError}`);
      return null;
    }
    namedSpec = resolved;
    namedTunnelId = prepared.tunnelId;
    args = [cloudflaredBin, ...resolved.args];
  }

  // Bun.spawn fails asynchronously (the 'error' event), so probe the binary
  // up front to keep the synchronous "failed to spawn" contract.
  if (!cloudflaredBin.includes("/") && !(deps?.which ?? whichBinary)(cloudflaredBin)) {
    tunnelEvent(`launch aborted: ${cloudflaredBin} not found on PATH`);
    return null;
  }

  const id = randomUUID();
  let logFd: number;
  // The size the log had before this launch spawned anything: the tail reader
  // starts here, so nothing written after the spawn can fall outside the tail
  // window and older content (previous tunnels' URLs, diagnostics) never
  // feeds the extractor.
  let preLaunchSize = 0;
  try {
    mkdirSync(tunnelStateDir(), { recursive: true });
    // The log is append-only across launches so deletion-decision lines
    // written before this launch survive it; the tail reader below skips
    // straight to the pre-launch size instead of offset 0. A log grown past
    // the cap (many launches, many diagnostics) starts fresh.
    const logFile = tunnelLogFile();
    const truncated = enforceTunnelLogSizeCap(logFile);
    const size = statSync(logFile, { throwIfNoEntry: false })?.size ?? 0;
    if (!truncated) preLaunchSize = size;
    logFd = openSync(logFile, "a");
  } catch (e) {
    tunnelEvent(`launch aborted: cannot open ${tunnelLogFile()} (${String(e)})`);
    return null;
  }
  let proc: Bun.Subprocess<"ignore", number, number>;
  try {
    // Detached: cloudflared gets its own process group (setsid), so a dev
    // restart that signals the server's group leaves the tunnel running and
    // the next boot adopts it via the persisted URL.
    proc = (deps?.spawn ?? Bun.spawn)(args, { stdin: "ignore", stdout: logFd, stderr: logFd, detached: true });
    proc.unref();
  } catch (e) {
    closeSync(logFd);
    tunnelEvent(`launch failed: cloudflared could not spawn (${String(e)})`);
    return null;
  }
  closeSync(logFd);
  activeProc = proc;
  lastLaunchAt = Date.now();
  tunnelEvent(
    namedSpec
      ? `launched named cloudflared pid ${proc.pid} → ${namedSpec.configPath}`
      : `launched cloudflared pid ${proc.pid} → ${projectUrl}`,
  );
  try { writeFileSync(cloudflaredPidFile(), String(proc.pid)); } catch {}
  recordIntent({ connectorPid: proc.pid, stopped: false });
  const s: TunnelSession = { id, proc, output: [], done: false, exitCode: null, listeners: new Set() };
  pruneSessions();
  sessions.set(id, s);

  // The detached process writes to the log file the server tails. Pipes would
  // fill and block the orphan once the server that reads them dies.
  const LOG_TAIL_INTERVAL_MS = deps?.tailIntervalMs ?? 250;
  // Anchored to the size captured before the spawn (see preLaunchSize) —
  // capturing it after Bun.spawn could skip cloudflared's first startup burst.
  let tailPos = preLaunchSize;
  // A URL can straddle two tail reads (split log writes); a rolling window of
  // the recent tail keeps the extraction contiguous even when a startup burst
  // trails the URL line with more log output. Fresh per launch.
  let extractWindow = "";
  // Chars, not bytes: the window is a JS string slice (UTF-16 code units).
  const EXTRACT_WINDOW_CHARS = 1024;
  let provisioningErrorReported = false;
  let tailChain: Promise<void> = Promise.resolve();
  const readTail = () => {
    tailChain = tailChain
      .catch(() => {})
      .then(async () => {
        const logFile = tunnelLogFile();
        let size = (await stat(logFile)).size;
        // A long-lived cloudflared keeps appending after launch, so the cap
        // must be enforced while tailing too. On truncation, start over from
        // byte 0 and drop the old window: otherwise its pre-cap URL could pair
        // with the post-cap diagnostic and be persisted as a live tunnel.
        if (enforceTunnelLogSizeCap(logFile)) {
          tailPos = 0;
          extractWindow = "";
          size = (await stat(logFile)).size;
        }
        if (size === tailPos) return;
        const start = size < tailPos ? 0 : tailPos; // truncated → re-read from the top
        tailPos = size;
        const fh = await open(logFile, "r");
        try {
          const buf = Buffer.alloc(size - start);
          await fh.read(buf, 0, buf.length, start);
          const chunk = buf.toString("utf8");
          notify(s, chunk);
          if (!provisioningErrorReported) {
            // A log line can straddle two reads; classify across the rolling
            // window as well as the current chunk.
            const failure = classifyProvisioningFailure(extractWindow + chunk);
            if (failure) {
              provisioningErrorReported = true;
              lastTunnelError = failure.message;
              notify(s, `\n${failure.message}\n`);
            }
          }
          extractWindow = (extractWindow + chunk).slice(-EXTRACT_WINDOW_CHARS);
          // Named readiness is explicit: only cloudflared's registration line
          // promotes the expected hostname to the live URL. A quick URL found
          // in named output must never be trusted.
          if (namedSpec && !manualStop && !procExited) {
            if (!tunnelUrl && /Registered tunnel connection/i.test(extractWindow)) {
              tunnelUrl = namedSpec.expectedUrl;
              lastTunnelError = null;
              autoReconnectEnabled = true;
              reconnectAttempts = 0;
              writePersistedUrl(namedSpec.expectedUrl, deps, namedTunnelId ?? undefined);
            }
          } else {
            // Prefer this chunk itself: a burst longer than the window could
            // otherwise carry the URL out of its reach. The window still catches
            // a URL split across two reads.
            const m = extractTunnelUrl(chunk) ?? extractTunnelUrl(extractWindow);
            // manualStop: between stopTunnel's state removal and the exit
            // event. procExited: the exit path already pruned or re-scheduled
            // the state. A late tail read of a dead/dying session (its timer
            // outlives the kill) must not resurrect tunnel.json.
            if (m && !manualStop && !procExited) {
              tunnelUrl = m;
              lastTunnelError = null;
              autoReconnectEnabled = true;
              reconnectAttempts = 0;
              writePersistedUrl(m, deps);
            }
          }
        } finally {
          await fh.close();
        }
      });
    return tailChain;
  };
  const tailTimer = (deps?.setInterval ?? setInterval)(() => {
    void readTail().catch(() => {});
  }, LOG_TAIL_INTERVAL_MS);
  // Don't keep the process alive just for the tail after shutdown.
  tailTimer.unref?.();

  // Once the exit event lands, tail reads must not persist a URL: the exit
  // path has just pruned or re-scheduled the state, and the extract window
  // still holds the dead tunnel's URL.
  let procExited = false;
  (async () => {
    s.exitCode = await proc.exited;
    procExited = true;
    tunnelEvent(`cloudflared pid ${proc.pid} exited with code ${s.exitCode}`);
    if (activeProc === proc && isStaleEvaluation()) {
      // A newer evaluation adopted or replaced this connector: no reconnect and
      // no pruning of the tunnel.json it now owns.
      activeProc = null;
      tunnelEvent(`cloudflared pid ${proc.pid}: exit seen by a stale module evaluation — leaving it to the current one`);
    } else if (activeProc === proc) {
      activeProc = null;
      const shouldReconnect = autoReconnectEnabled && !manualStop && reconnectAttempts < MAX_RECONNECT_ATTEMPTS;
      if (shouldReconnect) {
        tunnelUrl = null;
        scheduleReconnect();
      } else {
        tunnelEvent(
          `not reconnecting (manualStop ${manualStop}, autoReconnect ${autoReconnectEnabled}, ` +
          `attempts ${reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS}) — pruning tunnel.json`,
        );
        tunnelUrl = null;
        await prunePersistedUrl();
        if (reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
          tunnelEvent("reconnect attempts exhausted — auto-reconnect disabled");
          autoReconnectEnabled = false;
        }
      }
    }
    // One final tail read after one tick so the last log lines reach the
    // stream before the session is marked done.
    await new Promise((r) => setTimeout(r, LOG_TAIL_INTERVAL_MS));
    await readTail();
    clearInterval(tailTimer);
    s.done = true;
    for (const l of s.listeners) { try { l(`\n[process exited with code ${s.exitCode}]\n`); } catch {} }
  })().catch((e) => {
    clearInterval(tailTimer);
    notify(s, `\nstream error: ${String(e)}\n`);
    s.exitCode = s.exitCode ?? 1;
    s.done = true;
    // The tail died without a clean exit event, so release the process —
    // otherwise isTunnelAlive() stays true forever and the watchdog keeps
    // refreshing the marker for a dead tunnel instead of relaunching.
    if (activeProc === proc) activeProc = null;
  });

  return { id, session: s, reused: false, url: tunnelUrl };
}

export function getSession(id: string): TunnelSession | undefined {
  return sessions.get(id);
}

// Clear a stale in-memory tunnel URL when its process is no longer alive.
// Kept separate from getTunnelStatus so it can run before persisted-URL recovery
// without the recovery being defeated by a subsequent status read.
export function clearStaleTunnelUrl() {
  if (tunnelUrl && !isTunnelAlive()) {
    tunnelUrl = null;
  }
}

// lastAliveAt lives in the persisted state and is refreshed only after a
// successful periodic probe; expose it only for the URL this instance runs —
// an older tunnel's marker kept through the grace window must not read as the
// current tunnel's liveness (same guard as touchLastAlive).
export function getTunnelStatus() {
  const persisted = readPersistedState();
  // A stale URL stays in memory for the watchdog but is not current liveness.
  const currentUrl = persisted?.stale === true && persisted.url === tunnelUrl ? null : tunnelUrl;
  // tunnelUrl must be non-null too: a normalized state file with url null
  // would otherwise satisfy both-null equality and read as current liveness.
  const lastAliveAt = currentUrl && persisted?.url === currentUrl ? persisted?.lastAliveAt ?? null : null;
  return { tunnelUrl: currentUrl, autoReconnectEnabled, isTunnelAlive: isTunnelAlive(), lastAliveAt, tunnelError: lastTunnelError };
}

/**
 * Reconcile the persisted tunnel with the live process: adopt a URL that still
 * answers, keep one that only recently went quiet, clear one that is gone.
 * Returns the persisted state that drove the decision.
 */
async function restoreTunnel(deps?: TunnelDeps): Promise<PersistedTunnelState | null> {
  const state = readPersistedState();
  if (tunnelUrl) return state;
  const persisted = state?.url ?? null;
  if (!state || !persisted || state.stale || hasForeignOwner(state, deps)) return state;
  if (resolveTunnelMode().mode === "named") {
    // Named adoption requires the recorded cloudflared to carry OUR config
    // path; a matching URL alone could belong to a foreign process.
    const recordedPid = filedConnectorPid(deps?.readFileSync);
    let recordedCmd = "";
    if (recordedPid !== null) {
      try {
        recordedCmd = await runLookup(
          "ps", ["-o", "command=", "-p", String(recordedPid)], deps,
        );
      } catch {}
    }
    if (!isNamedCloudflaredSpawnSignature(recordedCmd)) {
      tunnelEvent("restoreTunnel: not adopting named URL — recorded process lacks our config signature");
      return state;
    }
  }
  const { alive } = await reconcilePersistedUrl(persisted, state, deps);
  if (alive) {
    tunnelEvent("recovered persisted tunnel URL from tunnel.json — adopting the still-running tunnel");
    adoptPersistedState(state, deps);
  }
  return state;
}

export async function recoverPersistedUrl(deps?: TunnelDeps) {
  await restoreTunnel(deps);
  return tunnelUrl;
}

export async function startTunnel(deps?: TunnelDeps, options: { forceNew?: boolean } = {}): Promise<TunnelStartResult | null> {
  // A restart that adopts a persisted URL returns before launchTunnel, so the
  // cap must be enforced before recovery/adoption, not only on fresh launches.
  enforceTunnelLogSizeCap();
  tunnelEvent(`startTunnel: manual start requested (forceNew ${options.forceNew === true})`);
  const launchDeps: TunnelDeps = { ...deps, forceNew: options.forceNew === true || deps?.forceNew === true };
  manualStop = false;
  recordIntent({ stopped: false });
  autoReconnectEnabled = false;
  watchdogDisabled = false;
  clearReconnectTimer();
  reconnectAttempts = 0;
  lastTunnelError = null;
  // Adoption runs before launch so a second POST never spawns a second URL.
  if (!launchDeps.forceNew) {
    const state = readPersistedState();
    if (state?.stale && state.url === tunnelUrl) tunnelUrl = null;
    const url = await recoverPersistedUrl(launchDeps);
    if (url) {
      const session = makeAdoptedSession(url);
      return { id: session.id, session, reused: true, url };
    }
  }
  return launchTunnel(launchDeps);
}

export async function stopTunnel(deps?: TunnelDeps) {
  // Resolve every state path before the first await: withStateLock queues
  // this removal behind other writers, and $HOME must not be re-read after
  // that gap (a concurrent test or restart flipping it would otherwise land
  // this stop's deletion — and its log lines — on another state dir).
  const pidPath = cloudflaredPidFile();
  supervisorDeps = undefined;
  const stateFile = tunnelStateFile();
  const logFile = tunnelLogFile();
  tunnelEvent("stopTunnel: explicit stop requested", logFile);
  manualStop = true;
  // Survives a bun --hot reload (OQ-22 D4); the recorded daemon is stopped below via cloudflared.pid.
  adoptedConnectorPid = null;
  recordIntent({ stopped: true, connectorPid: null });
  autoReconnectEnabled = false;
  clearReconnectTimer();
  watchdogDisabled = true;
  reconnectAttempts = 0;
  lastTunnelError = null;
  if (activeProc) {
    try { activeProc.kill(); } catch {}
    activeProc = null;
  }
  for (const s of sessions.values()) {
    try { s.proc.kill(); } catch {}
  }
  // The pid file names a cloudflared this instance may not have spawned (an
  // adopted orphan from a previous server). An explicit stop intends to stop
  // the tunnel, so the recorded daemon is stopped unless the pid was recycled
  // by an unrelated process — the command still containing "cloudflared" is
  // that guard, regardless of which origin the daemon targets. Every branch
  // is logged so tunnel.log alone explains the stop.
  try {
    const raw = readFileSync(pidPath, "utf8").trim();
    const orphanPid = Number.parseInt(raw, 10);
    if (Number.isInteger(orphanPid) && orphanPid > 1) {
      let cmd = "";
      try { cmd = await runLookup("ps", ["-o", "command=", "-p", String(orphanPid)], deps); } catch {}
      if (cmd.includes("cloudflared")) {
        tunnelEvent(`stopTunnel: stopping recorded daemon cloudflared pid ${orphanPid} (${cmd.trim()})`, logFile);
        try { (deps?.kill ?? process.kill)(orphanPid, "SIGTERM"); } catch (e) {
          tunnelEvent(`stopTunnel: signalling pid ${orphanPid} failed (${String(e)})`, logFile);
        }
      } else {
        tunnelEvent(`stopTunnel: pid ${orphanPid} no longer runs cloudflared (${cmd.trim() || "no ps output"}) — not signalling (pid recycled?)`, logFile);
      }
    } else {
      tunnelEvent(`stopTunnel: cloudflared.pid holds no usable pid (${raw || "empty"})`, logFile);
    }
  } catch {
    tunnelEvent("stopTunnel: no cloudflared.pid — no recorded daemon to stop", logFile);
  }
  try { unlinkSync(pidPath); } catch {}
  sessions.clear();
  tunnelUrl = null;
  // Wait for any queued locked writes (touch/reconcile) to land first, then
  // remove the file — otherwise a pending write could resurrect tunnel.json
  // after an explicit stop.
  await withStateLock(() => removePersistedFile("explicit stop", stateFile));
  return true;
}

/** INFO: True for a cloudflared that a use-code-cli server on this port started. */
function isConnectorFor(cmd: string, port: number): boolean {
  const isQuick = isCloudflaredSpawnSignature(cmd) && new RegExp(`--url http://\\S+:${port}(\\s|$)`).test(cmd);
  return isQuick || (isNamedCloudflaredSpawnSignature(cmd) && cmd.includes(tunnelConfigPath(port)));
}

/** INFO: The pid of the recorded cloudflared for this port when it runs, with or without a server, else null. */
export async function findConnector(port: number, deps?: TunnelDeps): Promise<number | null> {
  for (const pid of [readTunnelIntent(tunnelStateDir())?.connectorPid, filedConnectorPid()]) {
    if (pid && isPidAlive(pid) && isConnectorFor(await processCommand(pid, deps), port)) return pid;
  }
  return null;
}

/** INFO: The user's Stop Tunnel while no server runs. Like Unlink on the page, it also forgets the address. */
export async function stopTunnelWithoutServer(port: number, deps?: TunnelDeps): Promise<void> {
  const other = await otherPrimaryServer();
  if (other) throw new Error("A server is still running and has the tunnel. Try again.");
  const pid = await findConnector(port, deps);
  if (pid === null) return;
  tunnelEvent(`the user stopped the tunnel while no server runs — stopping cloudflared pid ${pid}`);
  (deps?.kill ?? process.kill)(pid, "SIGTERM");
  // REASON: cloudflared needs a moment to end, and the app must not show it as running until then.
  const intent = readTunnelIntent(tunnelStateDir());
  if (intent) writeTunnelIntent(tunnelStateDir(), { ...intent, connectorPid: null });
  try { unlinkSync(cloudflaredPidFile()); } catch {}
  await withStateLock(() => removePersistedFile("explicit stop"));
}

/**
 * INFO: Ends the cloudflared of a stopped server whose port is no longer ours: the next server uses another port, or
 * another program took this one. Otherwise it keeps running, and the next server takes it over with its address.
 * REASON: Only a cloudflared that our own record names, whose server is gone and whose command line has the stopped
 * port, is ended. tunnel.json stays, so the next start opens the tunnel again.
 */
export async function stopConnectorOfStoppedServer(port: number, deps?: TunnelDeps): Promise<boolean> {
  const intent = readTunnelIntent(tunnelStateDir());
  const owner = readPersistedState()?.owner;
  let pid = intent && !isPidAlive(intent.pid) ? intent.connectorPid : null;
  if (pid === null && owner && !isPidAlive(owner.pid)) pid = filedConnectorPid();
  if (pid === null || !isPidAlive(pid)) return false;
  const cmd = await processCommand(pid, deps);
  if (!isConnectorFor(cmd, port)) return false;
  tunnelEvent(`no server uses port ${port} any more — stopping its cloudflared pid ${pid}`);
  try { (deps?.kill ?? process.kill)(pid, "SIGTERM"); } catch { return false; }
  return true;
}

// Server-side bootstrap entry: ensure module loaded and recover any persisted
// tunnel URL so status is accurate without requiring a web request.
export async function initTunnel(
  server?: { hostname?: string; port?: number } | null,
  deps?: TunnelDeps,
) {
  if (server) registerLocalServer(server);
  watchdogDisabled = false;
  scheduler.setWatchdogTick(runWatchdogTick);
  void startCronScheduler();
  // bun --hot re-runs server.ts (and this call) in the same process with a
  // fresh, cold module: the durable intent says what the previous evaluation
  // was doing. A different (restarted) process keeps today's semantics.
  const prior = ownIntent(tunnelStateDir());
  const other = await claimPrimaryServer(localServer?.port);
  if (other) {
    const notice = primaryServerNotice(other);
    tunnelEvent(`initTunnel: ${notice}`);
    console.log(notice);
    return;
  }
  const reloaded = !prior || prior.supervisor !== supervisorToken;
  if (prior && reloaded && prior.stopped) {
    manualStop = true;
    watchdogDisabled = true;
    recordIntent();
    tunnelEvent("initTunnel: module reloaded after an explicit stop — staying stopped");
    return;
  }
  if (reloaded && !isTunnelAlive() && !manualStop && (await adoptReloadedConnector(prior, deps))) return;
  recordIntent();
  const mode = resolveTunnelMode();
  if (mode.mode === "named-error") {
    lastTunnelError = `named-error: ${mode.reason}`;
    tunnelEvent(`initTunnel: named-error — ${mode.reason}; not spawning`);
    return;
  }
  if (mode.mode === "named") {
    // Mode B: a configured named host force-connects on every restart; there
    // is no "connected once" gate. launchTunnel handles adoption (with the
    // named process signature), pre-flight, config regeneration, and spawn.
    const blocker = namedAutoConnectBlocker(readPersistedState(), deps);
    if (blocker) {
      tunnelEvent(`initTunnel: ${blocker}`);
      return;
    }
    if (!isTunnelAlive() && !manualStop) {
      tunnelEvent("initTunnel: named mode configured — connecting automatically");
      await launchTunnel(deps);
    }
    return;
  }
  const state = await restoreTunnel(deps);
  // The detached cloudflared often outlives the server — restoreTunnel adopts
  // it when its URL still answers. Only when no URL survived (nothing to
  // adopt) relaunch automatically instead of leaving the tunnel down until a
  // manual click.
  if (state?.active && !tunnelUrl && !isTunnelAlive() && !manualStop) {
    tunnelEvent("initTunnel: nothing to adopt — relaunching the tunnel");
    await launchTunnel(deps);
  }
}

export async function checkCloudflared(): Promise<{ success: boolean; version?: string; error?: string }> {
  try {
    const bin = process.env.CLOUDFLARED_BIN || "cloudflared";
    const proc = Bun.spawn([bin, "--version"], { stdout: "pipe", stderr: "pipe" });
    const out = await new Response(proc.stdout).text();
    await proc.exited;
    return { success: proc.exitCode === 0, version: out.trim() };
  } catch (e) {
    return { success: false, error: String(e) };
  }
}
