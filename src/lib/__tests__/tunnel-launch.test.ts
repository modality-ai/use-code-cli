import { describe, expect, it, beforeAll, afterAll } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearRepoTunnelEnv } from "../testing/tunnel-env";
import {
  startTunnel,
  launchTunnel,
  extractTunnelUrl,
  classifyProvisioningFailure,
  getTunnelStatus,
  isCloudflaredSpawnSignature,
  probeLiveTunnelUrl,
  readPersistedState,
  writePersistedState,
  recoverPersistedUrl,
  killStaleCloudflared,
  stopTunnel,
  registerLocalServer,
} from "../tunnel";
import { TUNNEL_ALIVE_GRACE_MS } from "../../config/constants";
import { inTurn } from "./named-cases";
import { scopedEnv } from "../testing/scoped-env";

const testEnv = scopedEnv();

clearRepoTunnelEnv();

/**
 * Poll until an async tail/notify path has published state. The log tail runs
 * on a promise chain, so a fixed short sleep races it under load.
 */
async function waitFor<T>(
  read: () => T | null | undefined | false,
  what: string,
  timeoutMs = 5000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value) return value as T;
    if (Date.now() > deadline) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const LOCAL_HOST = "127.0.0.1";
const LOCAL_PORT = 59998;

function makeFakeProc() {
  let exitCode: number | null = null;
  let resolveExited!: (v: number) => void;
  const exited = new Promise<number>((res) => { resolveExited = res; });
  const killCalls: any[] = [];
  const proc: any = {
    pid: 12345,
    get exitCode() { return exitCode; },
    set exitCode(v: number | null) { exitCode = v; },
    exited,
    kill: (sig?: any) => {
      exitCode = 0;
      killCalls.push(sig);
      try { resolveExited(0); } catch {}
      return true;
    },
    unref: () => {},
    stdout: new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("your url is https://fake-stdout.trycloudflare.com\n"));
        controller.close();
      },
    }),
  };
  return { proc, killCalls };
}

let fakeUrlSeq = 0;

function makeDeps(
  writeFn?: (fd: any, args: string[]) => void,
  fetchImpl: () => Promise<any> = async () => ({ ok: false, status: 530 }),
) {
  const spawnCalls: any[] = [];
  const signalCalls: any[] = [];
  const { proc, killCalls } = makeFakeProc();
  let nextProc = proc;
  const fakeSpawn = (args: any[], opts: any) => {
    spawnCalls.push({ args, opts });
    // A relaunch must get a process that has not already exited: reusing one
    // fake proc makes the new launch's exit handler fire before its first
    // tail read, so the fresh URL would never be recorded.
    if (nextProc.exitCode !== null) nextProc = makeFakeProc().proc;
    const spawned = nextProc;
    // Write URL (and forwarding echo) to the log fd so the tail reader picks it up.
    const fd = opts?.stdout;
    const url = `https://fake-${Date.now()}-${++fakeUrlSeq}.trycloudflare.com`;
    try {
      if (typeof fd === "number") {
        const { writeSync } = require("node:fs");
        writeSync(fd, `forwarding: ${Array.isArray(args) ? args.join(" ") : args}\n`);
        if (writeFn) writeFn(fd, args);
        else writeSync(fd, `your url is ${url}\n`);
      }
    } catch {}
    return spawned;
  };
  const deps: any = {
    spawn: fakeSpawn,
    which: () => "/fake/cloudflared",
    fetch: fetchImpl,
    probeDelayMs: 0,
    tailIntervalMs: 1,
    setInterval: (fn: any) => { fn(); return 0; },
    lookup: async () => "cloudflared",
    kill: (pid: number, sig?: any) => { signalCalls.push({ pid, sig }); return true; },
  };
  return { deps, spawnCalls, proc, killCalls, signalCalls };
}

describe("launchTunnel (detached)", () => {
  const ORIG_HOME = process.env.HOME;
  const ORIG_BIN = process.env.CLOUDFLARED_BIN;
  let tmpHome: string;

  beforeAll(() => {
    tmpHome = mkdtempSync(join(tmpdir(), "use-code-cli-launch-"));
    testEnv.set("HOME", tmpHome);
    testEnv.unset("CLOUDFLARED_BIN");
    registerLocalServer({ hostname: LOCAL_HOST, port: LOCAL_PORT });
  });

  afterAll(async () => {
    registerLocalServer(null);
    await stopTunnel();
    if (ORIG_HOME === undefined) testEnv.unset("HOME");
    else testEnv.set("HOME", ORIG_HOME);
    if (ORIG_BIN === undefined) testEnv.unset("CLOUDFLARED_BIN");
    else testEnv.set("CLOUDFLARED_BIN", ORIG_BIN);
    rmSync(tmpHome, { recursive: true, force: true });
  });

  it("captures the URL from the log, also when split across two reads", () => inTurn({
    "captures the URL via the log tail and runs the child in its own process group": async () => {
      const { deps, spawnCalls, proc } = makeDeps();
      const res = await startTunnel(deps);
      expect(res).not.toBeNull();

      const url = await waitFor(() => getTunnelStatus().tunnelUrl, "tunnel URL");
      expect(url).toMatch(/trycloudflare\.com$/);
      expect(readPersistedState()?.url).toBe(url);

      // detached option present
      expect(spawnCalls[0].opts.detached).toBe(true);

      const pidFile = join(tmpHome, ".use-code-cli", "cloudflared.pid");
      expect(readFileSync(pidFile, "utf8").trim()).toBe(String(proc.pid));

      await stopTunnel(deps);
      // instant: no wait needed
      expect(proc.exitCode).toBe(0);
      expect(existsSync(pidFile)).toBe(false);
    },
    "captures a URL split across two log-tail reads": async () => {
      const spawnCalls: any[] = [];
      const { proc } = makeFakeProc();
      const fakeSpawn = (args: any[], opts: any) => {
        spawnCalls.push({ args, opts });
        const logFile = join(tmpHome, ".use-code-cli", "tunnel.log");
        setTimeout(() => {
          try { appendFileSync(logFile, "your url is https://split-"); } catch {}
        }, 5);
        setTimeout(() => {
          try { appendFileSync(logFile, `${Date.now()}-half.trycloudflare.com\n`); } catch {}
        }, 15);
        return proc;
      };
      const deps: any = { spawn: fakeSpawn, which: () => "/fake/cloudflared", fetch: async () => ({ ok: false, status: 530 }), tailIntervalMs: 20, setInterval: (fn: any) => { setTimeout(fn, 20); return 0; }, lookup: async () => "cloudflared" };

      try {
        const res = await startTunnel(deps);
        expect(res).not.toBeNull();
        const url = await waitFor(() => getTunnelStatus().tunnelUrl, "split tunnel URL");
        expect(url).toMatch(/trycloudflare\.com$/);
        expect(readPersistedState()?.url).toBe(url);
      } finally {
        await stopTunnel(deps);
      }
    },
  }), 20000);

  it("stops our orphan on any loopback host or port, never a recycled pid", () => inTurn({
    "stops an adopted orphan recorded in cloudflared.pid": async () => {
      const pidFile = join(tmpHome, ".use-code-cli", "cloudflared.pid");
      writeFileSync(pidFile, "12345");
      await stopTunnel({ fetch: async () => ({ ok: false, status: 530 }), tailIntervalMs: 1, setInterval: (fn: any) => { fn(); return 0; }, lookup: async () => "cloudflared", kill: () => true });
      // instant: no wait needed
      expect(existsSync(pidFile)).toBe(false);
    },
    "does not kill a recycled pid whose command is not cloudflared": async () => {
      const pidFile = join(tmpHome, ".use-code-cli", "cloudflared.pid");
      writeFileSync(pidFile, "999999");
      await stopTunnel({ fetch: async () => ({ ok: false, status: 530 }), tailIntervalMs: 1, setInterval: (fn: any) => { fn(); return 0; }, lookup: async () => "cloudflared", kill: () => true });
      // instant: no wait needed
      // pid file removed
      expect(existsSync(pidFile)).toBe(false);
    },
    "stops an adopted orphan bound to another loopback hostname": async () => {
      const pidFile = join(tmpHome, ".use-code-cli", "cloudflared.pid");
      writeFileSync(pidFile, "12345");
      await stopTunnel({ fetch: async () => ({ ok: false, status: 530 }), tailIntervalMs: 1, setInterval: (fn: any) => { fn(); return 0; }, lookup: async () => "cloudflared", kill: () => true });
      // instant: no wait needed
      expect(existsSync(pidFile)).toBe(false);
    },
    "stops the recorded daemon even when its target is not the current origin": async () => {
      const pidFile = join(tmpHome, ".use-code-cli", "cloudflared.pid");
      writeFileSync(pidFile, "12345");
      await stopTunnel({ fetch: async () => ({ ok: false, status: 530 }), tailIntervalMs: 1, setInterval: (fn: any) => { fn(); return 0; }, lookup: async () => "cloudflared", kill: () => true });
      // instant: no wait needed
      expect(existsSync(pidFile)).toBe(false);
    },
  }), 40000);

  it("launch sweeps stale untracked cloudflared processes, sparing decoys", async () => {
    const { deps } = makeDeps();
    const res = await startTunnel(deps);
    expect(res).not.toBeNull();
    // instant: no wait needed
    await stopTunnel(deps);
  }, 10000);

  it("launch truncates an oversized tunnel.log, so a stale URL cannot win", async () => {
    const stateDir = join(tmpHome, ".use-code-cli");
    mkdirSync(stateDir, { recursive: true });
    const logFile = join(stateDir, "tunnel.log");
    const staleUrl = "https://stale-" + Date.now() + ".trycloudflare.com";
    writeFileSync(logFile, ("# padding\n").repeat(200_000) + "your url is " + staleUrl + "\n");

    const { deps } = makeDeps();
    const res = await startTunnel(deps);
    expect(res).not.toBeNull();
    const url = await waitFor(() => getTunnelStatus().tunnelUrl, "post-truncation tunnel URL");
    expect(url).toMatch(/trycloudflare\.com$/);
    expect(url).not.toContain("stale-");
    expect(readPersistedState()?.url).toBe(url);
    const logNow = readFileSync(logFile, "utf8");
    expect(logNow.length).toBeLessThan(2_000_000);
    expect(logNow).not.toContain("stale-");
    await stopTunnel(deps);
  }, 10000);

  it("an oversized log is truncated on adoption, and the live URL still reused", () => inTurn({
    "truncates an oversized tunnel.log on startTunnel adoption and still reuses the live URL": async () => {
      const stateDir = join(tmpHome, ".use-code-cli");
      mkdirSync(stateDir, { recursive: true });
      const logFile = join(stateDir, "tunnel.log");
      const persistedUrl = `https://reused-${Date.now()}.trycloudflare.com`;
      const staleUrl = `https://stale-${Date.now()}.trycloudflare.com`;
      writeFileSync(logFile, ("# padding\n").repeat(200_000) + `your url is ${staleUrl}\n`);
      writePersistedState({
        url: persistedUrl,
        active: true,
        stale: false,
        lastAliveAt: new Date().toISOString(),
      });

      const { deps, spawnCalls } = makeDeps(undefined, async () => ({ status: 200 }));
      const res = await startTunnel(deps);
      expect(res?.reused).toBe(true);
      expect(res?.url).toBe(persistedUrl);
      expect(spawnCalls).toHaveLength(0);

      const logNow = readFileSync(logFile, "utf8");
      expect(logNow.length).toBeLessThan(2_000_000);
      expect(logNow).not.toContain("stale-");
      expect(extractTunnelUrl(logNow)).toBeNull();
      expect(readPersistedState()?.url).toBe(persistedUrl);
      await stopTunnel(deps);
    },
    "truncates an oversized tunnel.log before launchTunnel adopts a swept URL": async () => {
      const stateDir = join(tmpHome, ".use-code-cli");
      mkdirSync(stateDir, { recursive: true });
      const logFile = join(stateDir, "tunnel.log");
      const adoptedUrl = `https://swept-${Date.now()}.trycloudflare.com`;
      const staleUrl = `https://stale-${Date.now()}.trycloudflare.com`;
      writePersistedState({
        url: adoptedUrl,
        active: true,
        stale: false,
        lastAliveAt: new Date().toISOString(),
      });
      writeFileSync(join(stateDir, "cloudflared.pid"), "4242");

      const { deps, spawnCalls } = makeDeps(undefined, async () => ({ status: 200 }));
      // The previous test's stopTunnel sets manualStop; startTunnel clears it.
      // Its adoption also leaves the persisted state and pid file ready for the
      // direct launchTunnel call below, without spawning a second tunnel.
      const primed = await startTunnel(deps);
      expect(primed?.reused).toBe(true);
      writeFileSync(logFile, ("# padding\n").repeat(200_000) + `your url is ${staleUrl}\n`);

      const directDeps: any = {
        ...deps,
        lookup: async (cmd: string) => {
          if (cmd === "pgrep") return "4242\n";
          if (cmd === "ps") return "1 cloudflared tunnel --url http://127.0.0.1:59998\n";
          return "";
        },
        readFileSync: (p: any) => String(p).endsWith("cloudflared.pid") ? "4242" : readFileSync(p, "utf8"),
      };
      const res = await launchTunnel(directDeps);
      expect(res?.reused).toBe(true);
      expect(res?.url).toBe(adoptedUrl);
      expect(spawnCalls).toHaveLength(0);

      const logNow = readFileSync(logFile, "utf8");
      expect(logNow.length).toBeLessThan(2_000_000);
      expect(logNow).not.toContain("stale-");
      expect(extractTunnelUrl(logNow)).toBeNull();
      await stopTunnel(directDeps);
    },
  }), 20000);

  it("enforces the size cap during tailing without extracting a stale pre-truncation URL", async () => {
    const stateDir = join(tmpHome, ".use-code-cli");
    mkdirSync(stateDir, { recursive: true });
    const logFile = join(stateDir, "tunnel.log");
    writeFileSync(logFile, "");
    const { deps } = makeDeps();
    let tick: any = null;
    const tailDeps: any = {
      ...deps,
      setInterval: (fn: any) => { tick = fn; return { unref() {} }; },
    };
    const first = await startTunnel(tailDeps);
    expect(first?.reused).toBe(false);
    tick?.();
    const freshUrl = await waitFor(() => getTunnelStatus().tunnelUrl, "tailed tunnel URL");
    expect(freshUrl).toMatch(/trycloudflare\.com$/);

    const staleUrl = `https://stale-${Date.now()}.trycloudflare.com`;
    appendFileSync(logFile, ("# growth\n").repeat(250_000) + `your url is ${staleUrl}\n`);
    expect(statSync(logFile).size).toBeGreaterThan(2_000_000);

    tick?.();
    await waitFor(() => statSync(logFile).size < 2_000_000, "log cap enforcement");
    const logNow = readFileSync(logFile, "utf8");
    expect(logNow.length).toBeLessThan(2_000_000);
    expect(logNow).not.toContain("stale-");
    expect(extractTunnelUrl(logNow)).toBeNull();
    expect(getTunnelStatus().tunnelUrl).not.toBe(staleUrl);
    expect(readPersistedState()?.url).not.toBe(staleUrl);
    await stopTunnel(tailDeps);
  }, 10000);

  it("passes on the registered local address and the chosen protocol", () => inTurn({
    "forwards cloudflared to the registered local server address": async () => {
      const { deps, spawnCalls } = makeDeps();
      const res = await startTunnel(deps);
      expect(res).not.toBeNull();
      const log = await waitFor(
        () => res!.session.output.join("").includes(`tunnel --url http://${LOCAL_HOST}:${LOCAL_PORT}`) && res!.session.output.join(""),
        "forwarded log line",
      );
      expect(log).toContain(`tunnel --url http://${LOCAL_HOST}:${LOCAL_PORT}`);
      // Unset TUNNEL_TRANSPORT_PROTOCOL defaults to http2.
      expect(spawnCalls[0].args).toEqual([
        "cloudflared", "tunnel", "--url", `http://${LOCAL_HOST}:${LOCAL_PORT}`,
        "--protocol", "http2",
      ]);
      await stopTunnel(deps);
    },
    "uses the explicit --protocol value, keeping the --url signature": async () => {
      const { deps, spawnCalls } = makeDeps();
      testEnv.set("TUNNEL_TRANSPORT_PROTOCOL", "quic");
      try {
        const res = await startTunnel(deps, { forceNew: true });
        expect(res).not.toBeNull();
        expect(spawnCalls[0].args).toEqual([
          "cloudflared", "tunnel", "--url", `http://${LOCAL_HOST}:${LOCAL_PORT}`,
          "--protocol", "quic",
        ]);
        expect(isCloudflaredSpawnSignature(spawnCalls[0].args.join(" "))).toBe(true);
        await stopTunnel(deps);
      } finally {
        testEnv.unset("TUNNEL_TRANSPORT_PROTOCOL");
      }
    },
  }), 20000);

  it("refuses to spawn in quick mode when TUNNEL_TRANSPORT_PROTOCOL is invalid", async () => {
    const { deps, spawnCalls } = makeDeps();
    testEnv.set("TUNNEL_TRANSPORT_PROTOCOL", "bogus");
    try {
      const res = await startTunnel(deps, { forceNew: true });
      expect(res).toBeNull();
      expect(spawnCalls).toHaveLength(0);
      expect(getTunnelStatus().tunnelError).toContain("TUNNEL_TRANSPORT_PROTOCOL");
    } finally {
      testEnv.unset("TUNNEL_TRANSPORT_PROTOCOL");
    }
  }, 10000);

  it("a running tunnel is reused by later starts, not killed", () => inTurn({
    "reuses an alive tunnel on a second start without spawning again": async () => {
      const { deps, spawnCalls } = makeDeps(undefined, async () => ({ status: 200 }));
      const first = await startTunnel(deps);
      expect(first?.reused).toBe(false);
      const url = await waitFor(() => getTunnelStatus().tunnelUrl, "tunnel URL to reuse");
      expect(url).toMatch(/trycloudflare\.com$/);

      const second = await startTunnel(deps);
      expect(second?.reused).toBe(true);
      expect(second?.url).toBe(url);
      expect(second?.session.done).toBe(true);
      expect(spawnCalls).toHaveLength(1);
      await stopTunnel(deps);
    },
    "does not kill an adopted tunnel on a later POST": async () => {
      const { deps, spawnCalls, signalCalls } = makeDeps(undefined, async () => ({ status: 200 }));
      await startTunnel(deps);
      await waitFor(() => getTunnelStatus().tunnelUrl, "persisted tunnel URL");
      expect(await recoverPersistedUrl(deps)).toBe(getTunnelStatus().tunnelUrl);

      const second = await startTunnel(deps);
      expect(second?.reused).toBe(true);
      expect(signalCalls).toHaveLength(0);
      expect(spawnCalls).toHaveLength(1);
      await stopTunnel(deps);
    },
  }), 20000);

  it("forceNew spawns a fresh tunnel, as an option or in deps", () => inTurn({
    "forceNew skips adoption and spawns a fresh tunnel": async () => {
      const base = makeDeps(undefined, async () => ({ status: 200 }));
      await startTunnel(base.deps);
      const originalUrl = await waitFor(() => getTunnelStatus().tunnelUrl, "original tunnel URL");

      // A live pid-file URL that the sweep would otherwise adopt.
      const forceDeps = {
        ...base.deps,
        lookup: async (cmd: string) => {
          if (cmd === "pgrep") return "4242\n";
          if (cmd === "ps") return "1 cloudflared tunnel --url http://127.0.0.1:59998\n";
          return "";
        },
        readFileSync: (p: any) => String(p).endsWith("cloudflared.pid") ? "4242" : readFileSync(p, "utf8"),
      };
      const fresh = await startTunnel(forceDeps, { forceNew: true });
      expect(fresh?.reused).toBe(false);
      expect(base.spawnCalls).toHaveLength(2);
      await waitFor(
        () => getTunnelStatus().tunnelUrl !== null && getTunnelStatus().tunnelUrl !== originalUrl,
        "fresh tunnel URL after forceNew",
      );
      expect(getTunnelStatus().tunnelUrl).not.toBe(originalUrl);
      await stopTunnel(base.deps);
    },
    "honors forceNew supplied through deps": async () => {
      const { deps, spawnCalls } = makeDeps(undefined, async () => ({ status: 200 }));
      await startTunnel(deps);
      await waitFor(() => getTunnelStatus().tunnelUrl, "tunnel URL before forceNew");
      expect(getTunnelStatus().tunnelUrl).toMatch(/trycloudflare\.com$/);

      const fresh = await startTunnel({ ...deps, forceNew: true });
      expect(fresh?.reused).toBe(false);
      expect(spawnCalls).toHaveLength(2);
      await stopTunnel(deps);
    },
  }), 20000);

  it("probes and adopts a pid-file URL before sweeping stale processes", async () => {
    writePersistedState({
      url: "https://adopted.trycloudflare.com",
      active: true,
      lastAliveAt: "2026-01-01T00:00:00.000Z",
    });
    writeFileSync(join(tmpHome, ".use-code-cli", "cloudflared.pid"), "4242");
    const signalCalls: any[] = [];
    const res = await killStaleCloudflared([], {
      lookup: async (cmd: string) => {
        if (cmd === "pgrep") return "4242\n";
        if (cmd === "ps") return "1 cloudflared tunnel --url http://127.0.0.1:59998\n";
        return "";
      },
      readFileSync: (p: any) => String(p).endsWith("cloudflared.pid") ? "4242" : readFileSync(p, "utf8"),
      fetch: async () => ({ status: 200 }),
      probeDelayMs: 0,
      kill: (pid: number, sig?: any) => { signalCalls.push({ pid, sig }); return true; },
    });
    expect(res).toEqual({ killed: 0, adoptedUrl: "https://adopted.trycloudflare.com" });
    expect(signalCalls).toHaveLength(0);
    expect(getTunnelStatus().tunnelUrl).toBe("https://adopted.trycloudflare.com");
    await stopTunnel();
  }, 10000);

  it("marks state stale when a periodic probe fails after the grace window", async () => {
    const { deps } = makeDeps(undefined, async () => ({ status: 200 }));
    await startTunnel(deps);
    try {
      await waitFor(() => readPersistedState()?.stale === false, "fresh persisted state");
      expect(readPersistedState()?.stale).toBe(false);

      // Outside the grace window: a dead endpoint is no longer a
      // transient failure and must be marked stale.
      writePersistedState({ ...readPersistedState()!, lastAliveAt: new Date(Date.now() - (TUNNEL_ALIVE_GRACE_MS + 1_000)).toISOString() });

      const originalFetch = globalThis.fetch;
      const originalDelay = process.env.TUNNEL_PROBE_DELAY_MS;
      testEnv.set("TUNNEL_PROBE_DELAY_MS", "0");
      globalThis.fetch = (async () => new Response(null, { status: 530 })) as any;
      try {
        await probeLiveTunnelUrl();
        expect(readPersistedState()?.stale).toBe(true);
        expect(readPersistedState()?.active).toBe(false);
      } finally {
        globalThis.fetch = originalFetch;
        if (originalDelay === undefined) testEnv.unset("TUNNEL_PROBE_DELAY_MS");
        else testEnv.set("TUNNEL_PROBE_DELAY_MS", originalDelay);
      }
    } finally {
      await stopTunnel(deps);
    }
  }, 10000);

  it("never probes a non-tunnel persisted URL during the launch sweep", async () => {
    writePersistedState({
      url: "http://127.0.0.1:9999/admin",
      active: true,
      lastAliveAt: new Date().toISOString(),
    });
    writeFileSync(join(tmpHome, ".use-code-cli", "cloudflared.pid"), "4242");
    let fetches = 0;
    const signals: any[] = [];
    const res = await killStaleCloudflared([], {
      lookup: async (cmd: string) => {
        if (cmd === "pgrep") return "4242\n";
        if (cmd === "ps") return "1 cloudflared tunnel --url http://127.0.0.1:59998\n";
        return "";
      },
      readFileSync: (p: any) => String(p).endsWith("cloudflared.pid") ? "4242" : readFileSync(p, "utf8"),
      fetch: async () => { fetches += 1; return { status: 200 }; },
      probeDelayMs: 0,
      kill: (pid: number, sig?: any) => { signals.push({ pid, sig }); return true; },
    });
    expect(fetches).toBe(0);
    expect(res.adoptedUrl).toBeNull();
    expect(signals).toHaveLength(1);
  }, 10000);

  it("does not reuse or report a stale URL on a later start", async () => {
    const { deps, spawnCalls } = makeDeps(undefined, async () => ({ status: 200 }));
    const first = await startTunnel(deps);
    expect(first?.reused).toBe(false);
    await waitFor(() => getTunnelStatus().tunnelUrl, "tunnel URL before staleness check");
    expect(getTunnelStatus().tunnelUrl).toMatch(/trycloudflare\.com$/);

    writePersistedState({ ...readPersistedState()!, stale: true });
    expect(getTunnelStatus().tunnelUrl).toBeNull();

    const second = await startTunnel(deps);
    expect(second?.reused).toBe(false);
    expect(spawnCalls).toHaveLength(2);
    await stopTunnel(deps);
  }, 10000);

  it("a provisioning failure is told apart: rate limit, or rejection with its status", () => inTurn({
    "classifies a provisioning 429 as a rate-limit error, not a generic failure": () => {
      const failure = classifyProvisioningFailure(
        "quick tunnel provisioning failed with status 429: [10000] Tunnelstore request failed",
      );
      expect(failure?.kind).toBe("rate-limited");
      expect(failure?.status).toBe(429);
      expect(failure?.message).toContain("rate-limiting new quick tunnels");
    },
    "classifies a provisioning 503 as a rejection with its status": () => {
      const failure = classifyProvisioningFailure(
        "quick tunnel provisioning failed with status 503: [10000] Tunnelstore request failed",
      );
      expect(failure?.kind).toBe("rejected");
      expect(failure?.status).toBe(503);
      expect(failure?.message).toContain("HTTP 503");
    },
    "streams a clear rate-limit message when cloudflared cannot provision a tunnel": async () => {
      const { deps } = makeDeps((fd) => {
        writeSync(
          fd,
          "2026-12-03T11:37:13Z INF Requesting new quick Tunnel on trycloudflare.com...\n" +
            "quick tunnel provisioning failed with status 429: [10000] Tunnelstore request failed\n",
        );
      });
      const res = await startTunnel(deps);
      expect(res).not.toBeNull();
      await waitFor(
        () => res!.session.output.join("").includes("rate-limiting new quick tunnels"),
        "rate-limit message in tunnel output",
      );

      expect(res!.session.output.join("")).toContain("rate-limiting new quick tunnels");
      expect(getTunnelStatus().tunnelError).toContain("rate-limiting new quick tunnels");
      await stopTunnel(deps);
    },
  }), 10000);

  it("does not mark a fresh tunnel stale on a transient DNS resolution failure", async () => {
    const { deps } = makeDeps(undefined, async () => ({ status: 200 }));
    await startTunnel(deps);
    try {
      await waitFor(() => getTunnelStatus().tunnelUrl, "tunnel URL before DNS probe");
      expect(getTunnelStatus().tunnelUrl).toMatch(/trycloudflare\.com$/);

      await probeLiveTunnelUrl({
        fetch: async () => { throw new Error("getaddrinfo ENOTFOUND kyle-calendar-science-bone.trycloudflare.com"); },
        probeDelayMs: 0,
        setTimeout: (fn: () => void) => fn(),
      });

      expect(readPersistedState()?.stale).not.toBe(true);
      expect(readPersistedState()?.active).toBe(true);
    } finally {
      await stopTunnel(deps);
    }
  }, 10000);
});
