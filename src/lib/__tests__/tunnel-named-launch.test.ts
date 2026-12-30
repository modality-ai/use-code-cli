import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  classifyProvisioningFailure,
  getTunnelStatus,
  isCloudflaredSpawnSignature,
  isNamedCloudflaredSpawnSignature,
  killStaleCloudflared,
  readPersistedState,
  registerLocalServer,
  runWatchdogTickForTests,
  setLaunchTimeoutForTests,
  startTunnel,
  stopTunnel,
  writePersistedState,
} from "../tunnel";
import { resolveNamedSpec } from "../tunnel-named";
import { ownIntent, readTunnelIntent, tunnelIntentFile, writeTunnelIntent } from "../tunnel-intent";
import { inTurn } from "./named-cases";
import { scopedEnv } from "../testing/scoped-env";

const testEnv = scopedEnv("CLOUDFLARED_BIN");

// S6: these are deleted outright in tests (not restored); the values they had
// (normally unset) come back after this file, also on a machine where they are set.


const PORT = 41234;
const HOST = "app.example.com";
const EXPECTED_URL = `https://${HOST}`;
const TUNNEL_NAME = "ucc-app-example-com";

async function waitFor<T>(
  read: () => T | null | undefined | false,
  what: string,
  timeoutMs = 5000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value) return value as T;
    if (Date.now() > deadline) throw new Error(`Timed out after ${timeoutMs}ms waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function makeFakeProc(pid = 22345) {
  let exitCode: number | null = null;
  let resolveExited!: (value: number) => void;
  const exited = new Promise<number>((resolve) => { resolveExited = resolve; });
  const kills: Array<number | undefined> = [];
  const proc: any = {
    pid,
    get exitCode() { return exitCode; },
    set exitCode(value: number | null) { exitCode = value; },
    exited,
    kill: () => {
      exitCode = 0;
      kills.push(pid);
      try { resolveExited(0); } catch {}
      return true;
    },
    unref: () => {},
  };
  return { proc, kills };
}

function createCert(home: string) {
  mkdirSync(join(home, ".cloudflared"), { recursive: true });
  writeFileSync(join(home, ".cloudflared", "cert.pem"), "test cert");
}

function createCredentials(home: string, tunnelId: string) {
  mkdirSync(join(home, ".cloudflared"), { recursive: true });
  writeFileSync(join(home, ".cloudflared", `${tunnelId}.json`), "{}");
}

let originalHome: string | undefined;
let tmpHome: string;

const setUp = () => {
  originalHome = process.env.HOME;
  tmpHome = mkdtempSync(join(tmpdir(), "use-code-cli-named-launch-"));
  testEnv.set("HOME", tmpHome);
  testEnv.unset("CLOUDFLARED_BIN");
  testEnv.unset("TUNNEL_HOST_NAME");
  registerLocalServer({ hostname: "127.0.0.1", port: PORT });
};
beforeEach(setUp);

const tearDown = async () => {
  setLaunchTimeoutForTests(undefined);
  await stopTunnel({
    lookup: async () => "",
    kill: () => true,
  });
  registerLocalServer(null);
  testEnv.unset("TUNNEL_HOST_NAME");
  if (originalHome === undefined) testEnv.unset("HOME");
  else testEnv.set("HOME", originalHome);
  rmSync(tmpHome, { recursive: true, force: true });
};
afterEach(tearDown);

describe("resolveNamedSpec", () => {
  it("the spec for a host: quick, named or named-error, with an explicit null transport", () => inTurn({
    "returns quick for an unset host, named for a valid one, and named-error otherwise": () => {
      expect(resolveNamedSpec(PORT, { mode: "quick", hostname: null }).mode).toBe("quick");

      const named = resolveNamedSpec(PORT, { mode: "named", hostname: HOST });
      expect(named.mode).toBe("named");
      if (named.mode === "named") {
        expect(named.expectedUrl).toBe(EXPECTED_URL);
        expect(named.tunnelName).toBe(TUNNEL_NAME);
        expect(named.configPath).toBe(join(tmpHome, ".use-code-cli", `tunnel-${PORT}.yml`));
        // Unset TUNNEL_TRANSPORT_PROTOCOL defaults to http2.
        expect(named.args).toEqual([
          "tunnel", "--protocol", "http2", "--config", named.configPath, "run",
        ]);
        expect(
          new RegExp(named.processSignature).test(`cloudflared --config ${named.configPath} tunnel run`),
        ).toBe(true);
        expect(named.credentials.dir).toBe(join(tmpHome, ".cloudflared"));
      }

      const bad = resolveNamedSpec(PORT, { mode: "named-error", hostname: null, reason: "bad host" });
      expect(bad).toEqual({ mode: "named-error", reason: "bad host" });
    },
    "honors an explicit null transport by omitting the flag": () => {
      const unset = resolveNamedSpec(
        PORT,
        { mode: "named", hostname: HOST },
        { ok: true, value: null },
      );
      expect(unset.mode).toBe("named");
      if (unset.mode === "named") {
        expect(unset.args).toEqual(["tunnel", "--config", unset.configPath, "run"]);
      }
    },
  }, async () => { await tearDown(); await setUp(); }));

  it("the resolved protocol reaches the arguments; an invalid one fails closed", () => inTurn({
    "inserts the resolved --protocol into the named args": () => {
      const http2 = resolveNamedSpec(
        PORT,
        { mode: "named", hostname: HOST },
        { ok: true, value: "http2" },
      );
      expect(http2.mode).toBe("named");
      if (http2.mode === "named") {
        expect(http2.args).toEqual([
          "tunnel", "--protocol", "http2", "--config", http2.configPath, "run",
        ]);
        // The named config signature still matches the launched command.
        expect(
          new RegExp(http2.processSignature).test(
            `cloudflared tunnel --protocol http2 --config ${http2.configPath} run`,
          ),
        ).toBe(true);
      }
    },
    "fails closed with named-error when the transport value is invalid": () => {
      expect(
        resolveNamedSpec(PORT, { mode: "named", hostname: HOST }, {
          ok: false,
          reason: "invalid TUNNEL_TRANSPORT_PROTOCOL",
        }),
      ).toEqual({ mode: "named-error", reason: "invalid TUNNEL_TRANSPORT_PROTOCOL" });
      expect(
        resolveNamedSpec(PORT, { mode: "quick", hostname: null }, {
          ok: false,
          reason: "invalid TUNNEL_TRANSPORT_PROTOCOL",
        }),
      ).toEqual({ mode: "named-error", reason: "invalid TUNNEL_TRANSPORT_PROTOCOL" });
    },
  }, async () => { await tearDown(); await setUp(); }));
});

describe("named launch readiness", () => {
  it("promotes the expected URL only after the registration line and persists tunnelId", async () => {
    testEnv.set("TUNNEL_HOST_NAME", HOST);
    createCert(tmpHome);

    const commands: string[][] = [];
    const { proc } = makeFakeProc();
    const spawnCalls: any[] = [];
    const deps: any = {
      spawn: (args: string[], opts: any) => {
        spawnCalls.push({ args, opts });
        if (typeof opts.stdout === "number") writeSync(opts.stdout, "Registered tunnel connection\n");
        return proc;
      },
      spawnSync: (_bin: string, args: string[]) => {
        commands.push(args);
        if (args[1] === "list") return { status: 0, stdout: "[]", stderr: "" };
        if (args[1] === "create") return { status: 0, stdout: '{"id":"tid-named"}', stderr: "" };
        if (args[1] === "route") {
          return { status: 1, stdout: "", stderr: `A DNS record for ${HOST} already exists` };
        }
        return { status: 0, stdout: "", stderr: "" };
      },
      which: () => "/fake/cloudflared",
      lookup: async () => "",
      kill: () => true,
      tailIntervalMs: 5,
      setInterval: (fn: () => void) => {
        const timer = setInterval(fn, 2);
        timer.unref?.();
        return timer;
      },
    };

    const started = await startTunnel(deps);
    expect(started).not.toBeNull();

    await waitFor(() => readPersistedState()?.url === EXPECTED_URL, "persisted named URL");
    expect(getTunnelStatus().tunnelUrl).toBe(EXPECTED_URL);
    expect(readPersistedState()?.tunnelId).toBe("tid-named");

    const configPath = join(tmpHome, ".use-code-cli", `tunnel-${PORT}.yml`);
    expect(existsSync(configPath)).toBe(true);
    const config = readFileSync(configPath, "utf8");
    expect(config).toContain("tunnel: tid-named");
    expect(config).toContain(`service: http://127.0.0.1:${PORT}`);

    expect(spawnCalls[0].args).toEqual([
      "cloudflared", "tunnel", "--protocol", "http2", "--config", configPath, "run",
    ]);
    expect(commands.map((args) => args[1])).toEqual(["list", "create", "route"]);

    await stopTunnel(deps);
  }, 10000);

  it("kills and relaunches a named process that never registers", async () => {
    testEnv.set("TUNNEL_HOST_NAME", HOST);
    createCert(tmpHome);
    setLaunchTimeoutForTests(0);

    const { proc, kills } = makeFakeProc();
    const spawnCalls: any[] = [];
    const deps: any = {
      spawn: (args: string[], opts: any) => {
        spawnCalls.push({ args, opts });
        if (typeof opts.stdout === "number") writeSync(opts.stdout, "Starting named tunnel...\n");
        return proc;
      },
      spawnSync: (_bin: string, args: string[]) => {
        if (args[1] === "list") return { status: 0, stdout: "[]", stderr: "" };
        if (args[1] === "create") return { status: 0, stdout: '{"id":"tid-named"}', stderr: "" };
        return { status: 0, stdout: "ok", stderr: "" };
      },
      which: () => "/fake/cloudflared",
      lookup: async () => "",
      kill: () => true,
      tailIntervalMs: 5,
      setInterval: (fn: () => void) => {
        const timer = setInterval(fn, 2);
        timer.unref?.();
        return timer;
      },
    };

    const started = await startTunnel(deps);
    expect(started).not.toBeNull();
    expect(getTunnelStatus().tunnelUrl).toBeNull();
    expect(spawnCalls).toHaveLength(1);

    await new Promise((resolve) => setTimeout(resolve, 10));
    runWatchdogTickForTests();

    await waitFor(() => spawnCalls.length >= 2, "watchdog relaunch");
    expect(kills.length).toBeGreaterThanOrEqual(1);
    expect(spawnCalls[1].args).toEqual(spawnCalls[0].args);

    await stopTunnel(deps);
  }, 10000);
});

describe("named restart force-reconnect", () => {
  it("a restart reuses its own tunnel, and creates again for another hostname", () => inTurn({
    "skips list/create, reuses persisted id, and regenerates config for the current port": async () => {
      testEnv.set("TUNNEL_HOST_NAME", HOST);
      createCert(tmpHome);
      createCredentials(tmpHome, "tid-existing");
      writePersistedState({
        url: EXPECTED_URL,
        active: true,
        autoReconnect: true,
        lastAliveAt: new Date().toISOString(),
        tunnelId: "tid-existing",
      });

      const commands: string[][] = [];
      const { proc } = makeFakeProc();
      const spawnCalls: any[] = [];
      const deps: any = {
        spawn: (args: string[], opts: any) => {
          spawnCalls.push({ args, opts });
          if (typeof opts.stdout === "number") writeSync(opts.stdout, "Registered tunnel connection\n");
          return proc;
        },
        spawnSync: (_bin: string, args: string[]) => {
          commands.push(args);
          return { status: 0, stdout: "Created DNS record", stderr: "" };
        },
        which: () => "/fake/cloudflared",
        lookup: async () => "",
        kill: () => true,
        tailIntervalMs: 5,
        setInterval: (fn: () => void) => {
          const timer = setInterval(fn, 2);
          timer.unref?.();
          return timer;
        },
      };

      const started = await startTunnel(deps);
      expect(started).not.toBeNull();
      await waitFor(() => getTunnelStatus().tunnelUrl === EXPECTED_URL, "named reconnect URL");

      expect(commands).toEqual([["tunnel", "route", "dns", TUNNEL_NAME, HOST]]);

      const configPath = join(tmpHome, ".use-code-cli", `tunnel-${PORT}.yml`);
      const config = readFileSync(configPath, "utf8");
      expect(config).toContain("tunnel: tid-existing");
      expect(config).toContain(`service: http://127.0.0.1:${PORT}`);
      expect(spawnCalls[0].args).toContain(configPath);

      await stopTunnel(deps);
    },
    "re-runs list/create when the persisted tunnel belongs to a different hostname": async () => {
      testEnv.set("TUNNEL_HOST_NAME", HOST);
      createCert(tmpHome);
      createCredentials(tmpHome, "tid-old");
      writePersistedState({
        url: "https://old.example.com",
        active: true,
        tunnelId: "tid-old",
      });

      const commands: string[][] = [];
      const { proc } = makeFakeProc();
      const deps: any = {
        spawn: (_args: string[], opts: any) => {
          if (typeof opts.stdout === "number") writeSync(opts.stdout, "Registered tunnel connection\n");
          return proc;
        },
        spawnSync: (_bin: string, args: string[]) => {
          commands.push(args);
          if (args[1] === "list") return { status: 0, stdout: "[]", stderr: "" };
          if (args[1] === "create") return { status: 0, stdout: '{"id":"tid-new"}', stderr: "" };
          return { status: 0, stdout: "ok", stderr: "" };
        },
        which: () => "/fake/cloudflared",
        lookup: async () => "",
        kill: () => true,
        tailIntervalMs: 5,
        setInterval: (fn: () => void) => {
          const timer = setInterval(fn, 2);
          timer.unref?.();
          return timer;
        },
      };

      const started = await startTunnel(deps);
      expect(started).not.toBeNull();
      await waitFor(() => getTunnelStatus().tunnelUrl === EXPECTED_URL, "named reconnect URL");

      expect(commands.map((args) => args[1])).toEqual(["list", "create", "route"]);
      const config = readFileSync(join(tmpHome, ".use-code-cli", `tunnel-${PORT}.yml`), "utf8");
      expect(config).toContain("tunnel: tid-new");

      await stopTunnel(deps);
    },
  }, async () => { await tearDown(); await setUp(); }), 20000);

  it("continues when route-dns fails while reusing an existing tunnel", async () => {
    testEnv.set("TUNNEL_HOST_NAME", HOST);
    createCert(tmpHome);
    createCredentials(tmpHome, "tid-existing");
    writePersistedState({
      url: EXPECTED_URL,
      active: true,
      tunnelId: "tid-existing",
    });

    const { proc } = makeFakeProc();
    const spawnCalls: string[][] = [];
    const deps: any = {
      spawn: (args: string[], opts: any) => {
        spawnCalls.push(args);
        if (typeof opts.stdout === "number") writeSync(opts.stdout, "Registered tunnel connection\n");
        return proc;
      },
      spawnSync: (_bin: string, args: string[]) => {
        if (args[1] === "route") {
          return { status: 1, stdout: "", stderr: "permission denied" };
        }
        return { status: 0, stdout: "", stderr: "" };
      },
      which: () => "/fake/cloudflared",
      lookup: async () => "",
      kill: () => true,
      tailIntervalMs: 5,
      setInterval: (fn: () => void) => {
        const timer = setInterval(fn, 2);
        timer.unref?.();
        return timer;
      },
    };

    const started = await startTunnel(deps);
    expect(started).not.toBeNull();
    await waitFor(() => getTunnelStatus().tunnelUrl === EXPECTED_URL, "reused named URL");

    expect(spawnCalls).toHaveLength(1);
    const config = readFileSync(join(tmpHome, ".use-code-cli", `tunnel-${PORT}.yml`), "utf8");
    expect(config).toContain("tunnel: tid-existing");

    await stopTunnel(deps);
  }, 10000);

  it("no spawn without credentials, or with an invalid transport", () => inTurn({
    "fails pre-flight into named-error with no spawn when credentials are missing": async () => {
      testEnv.set("TUNNEL_HOST_NAME", HOST);
      // No ~/.cloudflared/cert.pem and no persisted credentials.
      const spawnCalls: any[] = [];
      const runnerCalls: string[][] = [];
      const deps: any = {
        spawn: (args: string[]) => {
          spawnCalls.push(args);
          return makeFakeProc().proc;
        },
        spawnSync: (_bin: string, args: string[]) => {
          runnerCalls.push(args);
          return { status: 0, stdout: "[]", stderr: "" };
        },
        which: () => "/fake/cloudflared",
        lookup: async () => "",
        kill: () => true,
        tailIntervalMs: 5,
      };

      const started = await startTunnel(deps);
      expect(started).toBeNull();
      expect(spawnCalls).toHaveLength(0);
      expect(runnerCalls).toHaveLength(0);
      const error = getTunnelStatus().tunnelError ?? "";
      expect(error).toContain("named-error");
      expect(error).toContain("missing-credentials");

      await stopTunnel(deps);
    },
    "refuses to spawn in named mode when TUNNEL_TRANSPORT_PROTOCOL is invalid": async () => {
      testEnv.set("TUNNEL_HOST_NAME", HOST);
      testEnv.set("TUNNEL_TRANSPORT_PROTOCOL", "bogus");
      const spawnCalls: string[][] = [];
      const runnerCalls: string[][] = [];
      const deps: any = {
        spawn: (args: string[]) => {
          spawnCalls.push(args);
          return makeFakeProc().proc;
        },
        spawnSync: (_bin: string, args: string[]) => {
          runnerCalls.push(args);
          return { status: 0, stdout: "[]", stderr: "" };
        },
        which: () => "/fake/cloudflared",
        lookup: async () => "",
        kill: () => true,
        tailIntervalMs: 5,
      };

      try {
        const started = await startTunnel(deps);
        expect(started).toBeNull();
        expect(spawnCalls).toHaveLength(0);
        expect(runnerCalls).toHaveLength(0);
        expect(getTunnelStatus().tunnelError).toContain("TUNNEL_TRANSPORT_PROTOCOL");
      } finally {
        testEnv.unset("TUNNEL_TRANSPORT_PROTOCOL");
      }
    },
  }, async () => { await tearDown(); await setUp(); }), 20000);

  it("rejects a foreign cloudflared for adoption instead of reusing its URL", async () => {
    testEnv.set("TUNNEL_HOST_NAME", HOST);
    createCert(tmpHome);
    writePersistedState({
      url: EXPECTED_URL,
      active: true,
      autoReconnect: true,
      lastAliveAt: new Date().toISOString(),
    });
    writeFileSync(join(tmpHome, ".use-code-cli", "cloudflared.pid"), "4242");

    const { proc } = makeFakeProc();
    const spawnCalls: any[] = [];
    const signalCalls: number[] = [];
    const deps: any = {
      spawn: (args: string[], opts: any) => {
        spawnCalls.push({ args, opts });
        if (typeof opts.stdout === "number") writeSync(opts.stdout, "Registered tunnel connection\n");
        return proc;
      },
      spawnSync: (_bin: string, args: string[]) => {
        if (args[1] === "list") return { status: 0, stdout: "[]", stderr: "" };
        if (args[1] === "create") return { status: 0, stdout: '{"id":"tid-new"}', stderr: "" };
        return { status: 0, stdout: "ok", stderr: "" };
      },
      which: () => "/fake/cloudflared",
      fetch: async () => ({ status: 200 }),
      lookup: (cmd: string, args: string[]) => {
        if (cmd === "pgrep") return "4242\n";
        if (cmd === "ps") {
          return args.includes("ppid=,command=")
            ? "1 cloudflared tunnel --url http://127.0.0.1:59998\n"
            : "cloudflared tunnel --url http://127.0.0.1:59998\n";
        }
        return "";
      },
      kill: (pid: number) => { signalCalls.push(pid); return true; },
      tailIntervalMs: 5,
      setInterval: (fn: () => void) => {
        const timer = setInterval(fn, 2);
        timer.unref?.();
        return timer;
      },
    };

    const started = await startTunnel(deps);
    expect(started?.reused).toBe(false);
    expect(spawnCalls).toHaveLength(1);
    expect(signalCalls).toContain(4242);

    await stopTunnel(deps);
  }, 10000);
});

describe("orphan sweep and stop", () => {
  it("matches our named config signature and leaves foreign configs alone", async () => {
    const stateDir = join(tmpHome, ".use-code-cli");
    const namedCmd = `cloudflared --config ${join(stateDir, "tunnel-3000.yml")} tunnel run`;
    const foreignCmd = "cloudflared --config /tmp/elsewhere/tunnel-3000.yml tunnel run";
    const quickCmd = "cloudflared tunnel --url http://127.0.0.1:59998";
    const commands: Record<number, string> = { 111: quickCmd, 222: namedCmd, 333: foreignCmd };
    const killed: number[] = [];

    const deps: any = {
      lookup: (cmd: string, args: string[]) => {
        if (cmd === "pgrep") return "111\n222\n333\n";
        if (cmd === "ps") {
          const pid = Number(args[args.length - 1]);
          return `1 ${commands[pid]}\n`;
        }
        return "";
      },
      kill: (pid: number) => { killed.push(pid); return true; },
      fetch: async () => ({ status: 200 }),
    };

    expect(isCloudflaredSpawnSignature(quickCmd)).toBe(true);
    expect(isNamedCloudflaredSpawnSignature(namedCmd)).toBe(true);
    expect(isNamedCloudflaredSpawnSignature(foreignCmd)).toBe(false);

    const result = await killStaleCloudflared([], deps);
    expect(result.killed).toBe(2);
    expect(killed).toEqual(expect.arrayContaining([111, 222]));
    expect(killed).not.toContain(333);
  });

  it("stop clears runtime state but leaves the config and cloudflared assets", async () => {
    testEnv.set("TUNNEL_HOST_NAME", HOST);
    createCert(tmpHome);
    createCredentials(tmpHome, "tid-existing");
    const stateDir = join(tmpHome, ".use-code-cli");
    mkdirSync(stateDir, { recursive: true });
    const configPath = join(stateDir, `tunnel-${PORT}.yml`);
    writeFileSync(configPath, "tunnel: tid-existing\n");
    writePersistedState({ url: EXPECTED_URL, active: true, tunnelId: "tid-existing" });
    writeFileSync(join(stateDir, "cloudflared.pid"), "4242");

    const killed: number[] = [];
    await stopTunnel({
      lookup: async (cmd: string) => cmd === "ps" ? "cloudflared --config x tunnel run" : "",
      kill: (pid: number) => { killed.push(pid); return true; },
    });

    expect(existsSync(configPath)).toBe(true);
    expect(existsSync(join(tmpHome, ".cloudflared", "cert.pem"))).toBe(true);
    expect(existsSync(join(tmpHome, ".cloudflared", "tid-existing.json"))).toBe(true);
    expect(existsSync(join(stateDir, "tunnel.json"))).toBe(false);
    expect(existsSync(join(stateDir, "cloudflared.pid"))).toBe(false);
    expect(killed).toContain(4242);
  });
});

describe("named early-failure classification", () => {
  it("classifies invalid credentials, missing credentials, and config parse failures", () => {
    expect(classifyProvisioningFailure("ERR Invalid tunnel secret")?.kind).toBe("invalid-credentials");
    expect(classifyProvisioningFailure("Unauthorized")?.kind).toBe("invalid-credentials");
    expect(classifyProvisioningFailure("credentials file /x/tid.json does not exist")?.kind).toBe(
      "missing-credentials",
    );
    const config = classifyProvisioningFailure("failed to parse tunnel config: yaml: line 2: bad");
    expect(config?.kind).toBe("config-invalid");
    expect(config?.message).toContain("yaml");
  });
});

const dir = () => mkdtempSync(join(tmpdir(), "tunnel-intent-"));
const writeRaw = (stateDir: string, raw: string) => {
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(tunnelIntentFile(stateDir), raw);
};

describe("durable tunnel intent (OQ-22)", () => {
  it("the intent record is trusted for this pid only, and never when malformed", () => inTurn({
    "round-trips this process's record and trusts it only when pid matches": () => {
      const stateDir = dir();
      writeTunnelIntent(stateDir, { pid: process.pid, supervisor: "sup", connectorPid: 42, stopped: true });
      expect(readTunnelIntent(stateDir)).toEqual({ pid: process.pid, supervisor: "sup", connectorPid: 42, stopped: true });
      expect(ownIntent(stateDir)?.supervisor).toBe("sup");
      // A restarted server (different pid) keeps today's semantics: the record is not ours.
      writeTunnelIntent(stateDir, { pid: process.pid + 1, supervisor: "old", connectorPid: null, stopped: false });
      expect(readTunnelIntent(stateDir)?.supervisor).toBe("old");
      expect(ownIntent(stateDir)).toBeNull();
    },
    "rejects a malformed record and coerces missing optional fields": () => {
      const stateDir = dir();
      writeRaw(stateDir, "{not json");
      expect(readTunnelIntent(stateDir)).toBeNull();
      writeRaw(stateDir, JSON.stringify({ pid: process.pid }));
      expect(readTunnelIntent(stateDir)).toBeNull();
      writeRaw(stateDir, JSON.stringify({ pid: process.pid, supervisor: "s", connectorPid: "9", stopped: "yes" }));
      expect(readTunnelIntent(stateDir)).toEqual({ pid: process.pid, supervisor: "s", connectorPid: null, stopped: false });
    },
  }, async () => { await tearDown(); await setUp(); }));
});
