import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DELETE, GET, POST } from "../route";
import { disableTunnel, tunnelUnavailableReason, getTunnelStatus, registerLocalServer, startTunnel, stopTunnel } from "../../../../../lib/tunnel";
import { setNamedTunnelHost } from "../../../../../lib/tunnel-named";
import { setUserConfigAsync } from "../../../../../lib/stores/user-config-store";
import { named } from "../../../../../lib/__tests__/named-cases";
import { scopedEnv } from "../../../../../lib/testing/scoped-env";

const testEnv = scopedEnv();

// Keep the two-probe retry deterministic and fast in route tests.
const ORIGINAL_PROBE_DELAY = process.env.TUNNEL_PROBE_DELAY_MS;
testEnv.set("TUNNEL_PROBE_DELAY_MS", "0");
afterAll(() => {
  if (ORIGINAL_PROBE_DELAY === undefined) testEnv.unset("TUNNEL_PROBE_DELAY_MS");
  else testEnv.set("TUNNEL_PROBE_DELAY_MS", ORIGINAL_PROBE_DELAY);
});

// HOME fixture: the tunnel lib resolves $HOME per call, so a temp home keeps
// this test's tunnel.json reads and writes off the real state dir (shared
// with dev servers and other test files).
let originalHome: string | undefined;
let originalBin: string | undefined;
let tmpHome: string;

async function setup() {
  originalHome = process.env.HOME;
  originalBin = process.env.CLOUDFLARED_BIN;
  tmpHome = mkdtempSync(join(tmpdir(), "use-code-cli-route-"));
  testEnv.set("HOME", tmpHome);
  // checkCloudflared spawns its binary to report a version; a nonexistent bin
  // keeps that out of the test without depending on what is installed here.
  testEnv.set("CLOUDFLARED_BIN", "/nonexistent-cloudflared-for-tests");
  setNamedTunnelHost();
  registerLocalServer({ hostname: "127.0.0.1", port: 3000 });
  // Reset module state (tunnelUrl, manualStop): another test file exercising
  // the tunnel lib with the real $HOME can leave a live URL in memory, which
  // would leak into this GET. Awaited while HOME still points at the fixture —
  // a stop's locked removal must not land after HOME is restored.
  await stopTunnel();
}

async function teardown() {
  await stopTunnel();
  setNamedTunnelHost();
  registerLocalServer(null);
  if (originalHome === undefined) testEnv.unset("HOME");
  else testEnv.set("HOME", originalHome);
  if (originalBin === undefined) testEnv.unset("CLOUDFLARED_BIN");
  else testEnv.set("CLOUDFLARED_BIN", originalBin);
  rmSync(tmpHome, { recursive: true, force: true });
}

/** Between the cases of one test. */
async function fresh() {
  await teardown();
  await setup();
}

beforeEach(setup);
afterEach(teardown);

function fakeProc(pid: number) {
  return {
    pid,
    exitCode: null as number | null,
    exited: new Promise<number>(() => {}),
    kill: () => true,
    unref: () => {},
  };
}

function createCert(home: string) {
  mkdirSync(join(home, ".cloudflared"), { recursive: true });
  writeFileSync(join(home, ".cloudflared", "cert.pem"), "test cert");
}

function quickDeps() {
  const spawnCalls: string[][] = [];
  const proc = fakeProc(12345);
  const url = `https://api-${Date.now()}.trycloudflare.com`;
  const deps: any = {
    spawn: (args: string[], opts: { stdout?: number }) => {
      spawnCalls.push(args);
      if (typeof opts.stdout === "number") writeSync(opts.stdout, `your url is ${url}\n`);
      return proc;
    },
    which: () => "/fake/cloudflared",
    tailIntervalMs: 1,
    setInterval: (fn: () => void) => { fn(); return 0; },
    lookup: async () => "cloudflared",
    kill: () => true,
  };
  return { deps, spawnCalls, url };
}

function namedDeps() {
  const commands: string[][] = [];
  const spawnCalls: string[][] = [];
  const proc = fakeProc(22345);
  const deps: any = {
    spawn: (args: string[], opts: { stdout?: number }) => {
      spawnCalls.push(args);
      if (typeof opts.stdout === "number") writeSync(opts.stdout, "Registered tunnel connection\n");
      return proc;
    },
    spawnSync: (_bin: string, args: string[]) => {
      commands.push(args);
      if (args[1] === "list") return { status: 0, stdout: "[]", stderr: "" };
      if (args[1] === "create") return { status: 0, stdout: '{"id":"tid-api"}', stderr: "" };
      if (args[1] === "route") return { status: 0, stdout: "Created DNS record", stderr: "" };
      return { status: 0, stdout: "", stderr: "" };
    },
    which: () => "/fake/cloudflared",
    tailIntervalMs: 1,
    setInterval: (fn: () => void) => { fn(); return 0; },
    lookup: async () => "",
    kill: () => true,
  };
  return { deps, commands, spawnCalls };
}

describe("GET /my/api/tunnel", () => {
  it("passes getTunnelStatus()'s guarded lastAliveAt through — a fresh persisted marker with no running tunnel reads as null", async () => {
    // Composite regression for the route's lastAliveAt passthrough: wiring
    // the raw persisted marker instead of the guarded status would report
    // liveness for a tunnel nothing runs — the exact bug the getTunnelStatus
    // guard exists to prevent. A 530 probe with a fresh marker keeps
    // tunnel.json (grace window) while no tunnel is running, so the fixture
    // exercises the guarded branch without a live tunnel.
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(null, { status: 530 })) as any;
    mkdirSync(join(tmpHome, ".use-code-cli"), { recursive: true });
    writeFileSync(
      join(tmpHome, ".use-code-cli", "tunnel.json"),
      JSON.stringify({ url: "https://stale.trycloudflare.com", active: true, lastAliveAt: new Date().toISOString() }),
      "utf8",
    );
    try {
      const res = await GET(new Request("http://localhost/my/api/tunnel"));
      const d = await res.json();
      expect(Object.hasOwn(d, "lastAliveAt")).toBe(true);
      expect(d.lastAliveAt).toBeNull();
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("passes a provisioning failure through as tunnelError", async () => {
    const failure = "quick tunnel provisioning failed with status 429: [10000] Tunnelstore request failed";
    const proc = {
      pid: 12345,
      exitCode: null as number | null,
      exited: new Promise<number>(() => {}),
      kill: () => true,
      unref: () => {},
    };
    const deps = {
      spawn: (_args: unknown[], opts: { stdout?: number }) => {
        if (typeof opts.stdout === "number") writeSync(opts.stdout, `${failure}\n`);
        return proc;
      },
      which: () => "/fake/cloudflared",
      tailIntervalMs: 1,
      setInterval: (fn: () => void) => { fn(); return 0; },
      lookup: async () => "cloudflared",
    };
    expect(await startTunnel(deps as any, { forceNew: true })).not.toBeNull();
    await new Promise((r) => setTimeout(r, 10));

    const res = await GET(new Request("http://localhost/my/api/tunnel"));
    expect((await res.json()).tunnelError).toContain("rate-limiting new quick tunnels");
  });

  it("tells that the hostname is saved before the server uses it", async () => {
    const status = async () => {
      const { isHostSaved, savedHostname, mode } = await (await GET(new Request("http://localhost/my/api/tunnel"))).json();
      return [isHostSaved, savedHostname, mode];
    };
    expect(await status()).toEqual([false, null, "quick"]);
    await setUserConfigAsync("namedTunnelHost", "app.example.com");
    expect(await status()).toEqual([true, "app.example.com", "quick"]);
  });

  it("redacts tokens from the GET stream body while keeping the hostname", async () => {
    setNamedTunnelHost();
    const proc = {
      pid: 12346,
      exitCode: null as number | null,
      exited: new Promise<number>(() => {}),
      kill: () => true,
      unref: () => {},
    };
    const deps = {
      spawn: (_args: unknown[], opts: { stdout?: number }) => {
        if (typeof opts.stdout === "number") {
          writeSync(
            opts.stdout,
            "TUNNEL_TOKEN=streamsecret Authorization: Bearer bearer-secret https://app.example.com\n",
          );
        }
        return proc;
      },
      which: () => "/fake/cloudflared",
      tailIntervalMs: 1,
      setInterval: (fn: () => void) => { fn(); return 0; },
      lookup: async () => "cloudflared",
    };
    const started = await startTunnel(deps as any, { forceNew: true });
    expect(started).not.toBeNull();
    await new Promise((r) => setTimeout(r, 10));

    const controller = new AbortController();
    const res = await GET(new Request(`http://localhost/my/api/tunnel?stream=${started!.id}`, {
      signal: controller.signal,
    }));
    const reader = res.body!.getReader();
    const chunk = new TextDecoder().decode((await reader.read()).value);
    controller.abort();

    expect(chunk).not.toContain("streamsecret");
    expect(chunk).not.toContain("bearer-secret");
    expect(chunk).toContain("https://app.example.com");
  });

  it("named fields: no token shape leaks, and another hostname's tunnelId is hidden", async () => {
    await named("includes non-secret named fields and redacts token-shaped values", async () => {
      setNamedTunnelHost("app.example.com");
      createCert(tmpHome);
      mkdirSync(join(tmpHome, ".use-code-cli"), { recursive: true });
      writeFileSync(
        join(tmpHome, ".use-code-cli", "tunnel.json"),
        JSON.stringify({ url: "https://app.example.com", tunnelId: "TUNNEL_TOKEN=supersecret" }),
        "utf8",
      );

      const res = await GET(new Request("http://localhost/my/api/tunnel"));
      const text = await res.text();
      const d = JSON.parse(text);
      expect(d.mode).toBe("named");
      expect(d.hostname).toBe("app.example.com");
      expect(d.tunnelName).toBe("ucc-app-example-com");
      expect(d.tunnelId).toContain("<redacted>");
      expect(d.hasCert).toBe(true);
      expect(d.configPath).toBe(join(tmpHome, ".use-code-cli", "tunnel-3000.yml"));
      expect(Object.hasOwn(d, "tunnelError")).toBe(true);
      expect(Object.hasOwn(d, "lastAliveAt")).toBe(true);
      expect(Object.hasOwn(d, "tunnelAlive")).toBe(true);

      // Never leak a token shape through any field, including the new ones.
      expect(text).not.toContain("supersecret");
      expect(text).not.toMatch(/TUNNEL_TOKEN=(?!<redacted>)/);
      expect(text).not.toMatch(/Bearer\s+[A-Za-z0-9._-]{8,}/);
    });
    await fresh();
    await named("hides a persisted tunnelId that belongs to a different hostname", async () => {
      setNamedTunnelHost("app.example.com");
      mkdirSync(join(tmpHome, ".use-code-cli"), { recursive: true });
      writeFileSync(
        join(tmpHome, ".use-code-cli", "tunnel.json"),
        JSON.stringify({ url: "https://old.example.com", tunnelId: "tid-old" }),
        "utf8",
      );

      const res = await GET(new Request("http://localhost/my/api/tunnel"));
      const d = await res.json();
      expect(d.mode).toBe("named");
      expect(d.tunnelId).toBeNull();
    });
  });
});

describe("POST /my/api/tunnel", () => {
  it("reuses an adopted URL by default and streams a short message instead of hanging", async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(null, { status: 200 })) as any;
    mkdirSync(join(tmpHome, ".use-code-cli"), { recursive: true });
    writeFileSync(
      join(tmpHome, ".use-code-cli", "tunnel.json"),
      JSON.stringify({
        url: "https://adopted.trycloudflare.com",
        active: true,
        lastAliveAt: new Date().toISOString(),
      }),
      "utf8",
    );
    try {
      const res = await POST(new Request("http://localhost/my/api/tunnel", { method: "POST" }));
      const d = await res.json();
      expect(d.reused).toBe(true);
      expect(d.url).toBe("https://adopted.trycloudflare.com");
      expect(Object.hasOwn(d, "tunnelError")).toBe(true);

      const stream = await GET(new Request(`http://localhost/my/api/tunnel?stream=${d.sessionId}`));
      expect(await stream.text()).toContain("Adopted existing tunnel");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("keeps an empty-body POST on the quick path with the unchanged response shape", async () => {
    const { deps, spawnCalls } = quickDeps();
    const res = await POST(new Request("http://localhost/my/api/tunnel", { method: "POST" }), deps);
    const d = await res.json();

    expect(res.status).toBe(200);
    expect(d.success).toBe(true);
    expect(d.reused).toBe(false);
    expect(Object.keys(d).sort()).toEqual([
      "projectUrl", "reused", "sessionId", "success", "tunnelError", "url",
    ]);
    expect(spawnCalls[0]).toContain("--url");
    await stopTunnel(deps);
  });

  it("launches named mode from the configured hostname and ignores any body hostname", async () => {
    setNamedTunnelHost("app.example.com");
    createCert(tmpHome);
    const { deps, commands, spawnCalls } = namedDeps();

    const res = await POST(
      new Request("http://localhost/my/api/tunnel", {
        method: "POST",
        body: JSON.stringify({ mode: "named", hostname: "evil.example.net" }),
      }),
      deps,
    );
    const d = await res.json();

    expect(res.status).toBe(200);
    expect(d.success).toBe(true);
    expect(d.reused).toBe(false);
    expect(d.mode).toBe("named");
    expect(d.hostname).toBe("app.example.com");
    expect(d.tunnelName).toBe("ucc-app-example-com");
    expect(d.hasCert).toBe(true);
    expect(d.configPath).toBe(join(tmpHome, ".use-code-cli", "tunnel-3000.yml"));
    expect(commands.map((args) => args[1])).toEqual(["list", "create", "route"]);
    expect(spawnCalls[0]).toEqual([
      "/nonexistent-cloudflared-for-tests",
      "tunnel",
      "--protocol",
      "http2",
      "--config",
      d.configPath,
      "run",
    ]);
    await stopTunnel(deps);
  });

  it("named mode is refused before any spawn: 409 while a tunnel runs, 400 for a malformed hostname", async () => {
    await named("returns 409 when named mode is requested while a tunnel runs", async () => {
      const quick = quickDeps();
      expect(await startTunnel(quick.deps, { forceNew: true })).not.toBeNull();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(getTunnelStatus().isTunnelAlive).toBe(true);

      setNamedTunnelHost("app.example.com");
      const named = namedDeps();
      const res = await POST(
        new Request("http://localhost/my/api/tunnel", {
          method: "POST",
          body: JSON.stringify({ mode: "named" }),
        }),
        named.deps,
      );
      const d = await res.json();

      expect(res.status).toBe(409);
      expect(d.success).toBe(false);
      expect(d.error).toContain("Unlink");
      expect(named.spawnCalls).toHaveLength(0);
      expect(named.commands).toHaveLength(0);
      await stopTunnel(quick.deps);
    });
    await fresh();
    await named("returns 400 with the validator reason and no spawn for a malformed configured hostname", async () => {
      setNamedTunnelHost("not a host!");
      const named = namedDeps();

      const res = await POST(
        new Request("http://localhost/my/api/tunnel", {
          method: "POST",
          body: JSON.stringify({ mode: "named" }),
        }),
        named.deps,
      );
      const d = await res.json();

      expect(res.status).toBe(400);
      expect(d.success).toBe(false);
      expect(d.error).toContain("whitespace");
      expect(named.spawnCalls).toHaveLength(0);
      expect(named.commands).toHaveLength(0);
    });
  });

  it("surfaces a redacted pre-flight failure as the existing error field", async () => {
    setNamedTunnelHost("app.example.com");
    createCert(tmpHome);
    const named = namedDeps();
    named.deps.spawnSync = (_bin: string, args: string[]) => {
      named.commands.push(args);
      if (args[1] === "list") return { status: 0, stdout: "[]", stderr: "" };
      if (args[1] === "create") return { status: 0, stdout: '{"id":"tid-api"}', stderr: "" };
      return {
        status: 1,
        stdout: "",
        stderr: "TUNNEL_TOKEN=supersecret route dns failed: permission denied",
      };
    };

    const res = await POST(
      new Request("http://localhost/my/api/tunnel", {
        method: "POST",
        body: JSON.stringify({ mode: "named" }),
      }),
      named.deps,
    );
    const text = await res.text();

    expect(res.status).toBe(500);
    expect(JSON.parse(text).error).toContain("route dns failed");
    expect(text).not.toContain("supersecret");
    expect(named.spawnCalls).toHaveLength(0);
  });
});

describe("DELETE /my/api/tunnel", () => {
  it("stops the tunnel and clears runtime state while keeping a successful surface", async () => {
    const quick = quickDeps();
    expect(await startTunnel(quick.deps, { forceNew: true })).not.toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(getTunnelStatus().isTunnelAlive).toBe(true);

    const res = await DELETE(
      new Request("http://localhost/my/api/tunnel", { method: "DELETE" }),
      quick.deps,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true });
    expect(getTunnelStatus().tunnelUrl).toBeNull();
    expect(getTunnelStatus().isTunnelAlive).toBe(false);
  });
});

describe("tunnel disabled on a TLS server", () => {
  const REASON = "tunnel disabled: origin requires http but the server serves https (start without --https for tunnel mode)";
  // A pid no live process can hold: the previous run's owner is dead.
  const DEAD_PID = 2 ** 22 + 17;

  function leftoverTunnel(port: string) {
    const dir = join(tmpHome, ".use-code-cli");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "tunnel.json"),
      JSON.stringify({ url: "https://old.trycloudflare.com", active: true, port, owner: { pid: DEAD_PID, instanceId: "previous-run", port } }),
    );
    writeFileSync(join(dir, "cloudflared.pid"), "4242");
    return join(dir, "tunnel.json");
  }

  function killDeps() {
    const killed: number[] = [];
    const deps: any = {
      lookup: async () => "cloudflared tunnel --url http://127.0.0.1:3000",
      kill: (pid: number) => { killed.push(pid); return true; },
    };
    return { deps, killed };
  }

  it("a start answers 409 with the TLS reason and spawns nothing, until a plain registration", async () => {
    await named("POST /my/api/tunnel answers 409 with the TLS reason instead of spawning", async () => {
      const { deps, spawnCalls } = quickDeps();
      await disableTunnel({ hostname: "127.0.0.1", port: 3000 }, REASON);
      const res = await POST(new Request("http://localhost/my/api/tunnel", { method: "POST" }), deps);
      expect([res.status, await res.json(), spawnCalls.length]).toEqual([409, { success: false, error: REASON }, 0]);
    });
    await fresh();
    await named("a plain registration re-enables tunnel starts", async () => {
      await disableTunnel({ hostname: "127.0.0.1", port: 3000 }, REASON);
      registerLocalServer({ hostname: "127.0.0.1", port: 3000 });
      expect(await tunnelUnavailableReason()).toBeNull();
    });
  });

  it("stops the tunnel a previous run left on this port, never another port's", async () => {
    await named("stops the tunnel a previous run left on this port and clears its state", async () => {
      const stateFile = leftoverTunnel("3000");
      const { deps, killed } = killDeps();
      expect(await disableTunnel({ hostname: "127.0.0.1", port: 3000 }, REASON, deps)).toBe(true);
      expect([killed, existsSync(stateFile)]).toEqual([[4242], false]);
    });
    await fresh();
    await named("leaves another port's tunnel alone (the state dir is shared)", async () => {
      const stateFile = leftoverTunnel("3001");
      const { deps, killed } = killDeps();
      expect(await disableTunnel({ hostname: "127.0.0.1", port: 3000 }, REASON, deps)).toBe(false);
      expect([killed, existsSync(stateFile)]).toEqual([[], true]);
    });
  });
});
