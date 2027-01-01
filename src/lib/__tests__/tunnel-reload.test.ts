/**
 * OQ-22: `bun --hot` re-evaluates tunnel.ts in the same process. Each test
 * imports two fresh evaluations (`?eval=…`): A plays the module before the
 * save, B the one after it. A's cloudflared is a fake whose pid belongs to a
 * real sleeping process, so liveness checks see it.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearRepoTunnelEnv } from "../testing/tunnel-env";
import { stopScheduler } from "../../runner/scheduler";
import { setNamedTunnelHost } from "../tunnel-named";
import { inTurn } from "./named-cases";
import { scopedEnv } from "../testing/scoped-env";

const testEnv = scopedEnv();

clearRepoTunnelEnv();

type Tunnel = typeof import("../tunnel");

const PORT = 41299;
const HOST = "reload.example.com";
const NAMED_URL = `https://${HOST}`;
const QUICK_URL = "https://reload-test-abc.trycloudflare.com";

let tmpHome = "";
let originalHome: string | undefined;
let evalSeq = 0;
const sleepers: ReturnType<typeof Bun.spawn>[] = [];
const evaluations: Tunnel[] = [];

async function fresh(): Promise<Tunnel> {
  const mod = (await import(`../tunnel.ts?eval=${++evalSeq}`)) as Tunnel;
  evaluations.push(mod);
  mod.registerLocalServer({ hostname: "127.0.0.1", port: PORT });
  return mod;
}

/** A real process to stand in for cloudflared's pid (liveness = kill -0). */
function liveConnectorPid(): number {
  const p = Bun.spawn(["sleep", "60"], { stdout: "ignore", stderr: "ignore" });
  sleepers.push(p);
  return p.pid;
}

function fakeProc(pid: number) {
  let exitCode: number | null = null;
  let resolveExited!: (v: number) => void;
  const exited = new Promise<number>((r) => (resolveExited = r));
  return {
    pid,
    get exitCode() { return exitCode; },
    exited,
    kill: () => { exitCode = 0; resolveExited(0); return true; },
    unref: () => {},
  };
}

/** Launch deps for one evaluation; `spawns` counts real spawn attempts. */
function launchDeps(connectorPid: number, mode: "named" | "quick") {
  const spawns: string[][] = [];
  const signalled: number[] = [];
  const configPath = join(tmpHome, ".use-code-cli", `tunnel-${PORT}.yml`);
  const cmd = mode === "named"
    ? `cloudflared tunnel --protocol http2 --config ${configPath} run\n`
    : `cloudflared tunnel --url http://127.0.0.1:${PORT}\n`;
  const deps: any = {
    spawn: (args: string[], opts: any) => {
      spawns.push(args);
      if (typeof opts.stdout === "number") {
        writeSync(opts.stdout, mode === "named" ? "Registered tunnel connection\n" : `${QUICK_URL}\n`);
      }
      return fakeProc(connectorPid);
    },
    spawnSync: (_bin: string, args: string[]) => {
      if (args[1] === "list") return { status: 0, stdout: "[]", stderr: "" };
      if (args[1] === "create") return { status: 0, stdout: '{"id":"tid-reload"}', stderr: "" };
      return { status: 0, stdout: "ok", stderr: "" };
    },
    which: () => "/fake/cloudflared",
    fetch: async () => ({ status: 200 }),
    // Our connector's ppid is this (live) process, as under the dev server: never an orphan to sweep.
    lookup: (bin: string, args: string[]) => {
      if (bin === "pgrep") return "";
      if (bin === "ps") return args.includes("ppid=,command=") ? `${process.pid} ${cmd}` : cmd;
      return "";
    },
    kill: (pid: number) => { signalled.push(pid); return true; },
    tailIntervalMs: 5,
    setInterval: (fn: () => void) => { const t = setInterval(fn, 2); t.unref?.(); return t; },
  };
  return { deps, spawns, signalled };
}

async function waitFor(read: () => unknown, what: string, ms = 3000) {
  const end = Date.now() + ms;
  while (!read()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

async function init(mod: Tunnel, deps: unknown) {
  await mod.initTunnel({ hostname: "127.0.0.1", port: PORT }, deps as any);
  stopScheduler();
}

const intent = () => JSON.parse(readFileSync(join(tmpHome, ".use-code-cli", "tunnel-intent.json"), "utf8"));
const log = () => readFileSync(join(tmpHome, ".use-code-cli", "tunnel.log"), "utf8");

const setUp = () => {
  originalHome = process.env.HOME;
  tmpHome = mkdtempSync(join(tmpdir(), "use-code-cli-reload-"));
  testEnv.set("HOME", tmpHome);
  mkdirSync(join(tmpHome, ".cloudflared"), { recursive: true });
  writeFileSync(join(tmpHome, ".cloudflared", "cert.pem"), "test cert");
  writeFileSync(join(tmpHome, ".cloudflared", "tid-reload.json"), "{}");
  setNamedTunnelHost();
};
beforeEach(setUp);

const tearDown = async () => {
  const quiet: any = { lookup: () => "", kill: () => true };
  for (const mod of evaluations.splice(0)) {
    await mod.stopTunnel(quiet).catch(() => {});
    mod.registerLocalServer(null);
  }
  stopScheduler();
  for (const p of sleepers.splice(0)) p.kill();
  setNamedTunnelHost();
  if (originalHome === undefined) testEnv.unset("HOME");
  else testEnv.set("HOME", originalHome);
  rmSync(tmpHome, { recursive: true, force: true });
};
afterEach(tearDown);

describe("a second server of the same home folder", () => {
  it("leaves the tunnel alone, says why, and may open one after the first server ended", async () => {
    setNamedTunnelHost(HOST);
    // INFO: A process whose command line looks like a server.
    const first = Bun.spawn(["/bin/bash", "-c", "sleep 60; :", "runner/server.ts"]);
    sleepers.push(first);
    const record = { pid: first.pid, port: 3000, supervisor: "first", connectorPid: 42, stopped: false };
    mkdirSync(join(tmpHome, ".use-code-cli"), { recursive: true });
    writeFileSync(join(tmpHome, ".use-code-cli", "tunnel-intent.json"), JSON.stringify(record));

    const second = await fresh();
    const { deps, spawns, signalled } = launchDeps(liveConnectorPid(), "named");
    await init(second, deps);
    expect([spawns, signalled]).toEqual([[], []]);
    expect(intent()).toEqual(record);
    expect(await second.tunnelUnavailableReason()).toContain("on port 3000 is already running");

    first.kill();
    await first.exited;
    expect(await second.tunnelUnavailableReason()).toBeNull();
    await init(second, deps);
    expect(spawns).toHaveLength(1);
    expect(intent()).toMatchObject({ pid: process.pid, port: PORT });
  });
});

describe("bun --hot reload keeps one connector (OQ-22)", () => {
  it("named: reloads adopt our running connector and never spawn", () => inTurn({
    "named: a reload with our connector still running adopts it — no second spawn": async () => {
      setNamedTunnelHost(HOST);
      const pid = liveConnectorPid();
      const a = await fresh();
      const before = launchDeps(pid, "named");
      await a.startTunnel(before.deps);
      await waitFor(() => a.getTunnelStatus().tunnelUrl, "A's named URL");
      expect(before.spawns).toHaveLength(1);

      const b = await fresh();
      const after = launchDeps(pid, "named");
      await init(b, after.deps);
      expect(after.spawns).toHaveLength(0);
      expect(after.signalled).toHaveLength(0);
      const status = b.getTunnelStatus();
      expect(status.isTunnelAlive).toBe(true);
      expect(status.tunnelUrl).toBe(NAMED_URL);
      expect(intent()).toMatchObject({ pid: process.pid, connectorPid: pid, stopped: false });
      expect(log()).toContain(`adopting our running cloudflared pid ${pid}`);
    },
    "named: several reloads in a row still never spawn": async () => {
      setNamedTunnelHost(HOST);
      const pid = liveConnectorPid();
      const a = await fresh();
      await a.startTunnel(launchDeps(pid, "named").deps);
      await waitFor(() => a.getTunnelStatus().tunnelUrl, "A's named URL");
      for (let k = 0; k < 3; k++) {
        const next = launchDeps(pid, "named");
        await init(await fresh(), next.deps);
        expect(next.spawns).toHaveLength(0);
      }
    },
  }, async () => { await tearDown(); await setUp(); }), 20000);

  it("a stale evaluation's reconnect and exit handler are harmless", async () => {
    setNamedTunnelHost(HOST);
    const pid = liveConnectorPid();
    const a = await fresh();
    const before = launchDeps(pid, "named");
    const started = await a.startTunnel(before.deps);
    await waitFor(() => a.getTunnelStatus().tunnelUrl, "A's named URL");
    const b = await fresh();
    await init(b, launchDeps(pid, "named").deps);

    // The stale evaluation's queued reconnect fires: it must not spawn.
    expect(await a.launchTunnel(before.deps)).toBeNull();
    expect(before.spawns).toHaveLength(1);
    // Its connector handle exits (e.g. B replaced it): no prune of B's tunnel.json.
    started!.session.proc.kill();
    await waitFor(() => log().includes("exit seen by a stale module evaluation"), "stale exit line");
    expect(log()).not.toContain("pruning tunnel.json");
    expect(b.readPersistedState()?.url).toBe(NAMED_URL);
  }, 10000);

  it("named: spawns when no connector of ours is alive, whatever holds the pid", () => inTurn({
    "named: no live connector after the reload → spawns as today": async () => {
      setNamedTunnelHost(HOST);
      const a = await fresh();
      const deadPid = liveConnectorPid();
      await a.startTunnel(launchDeps(deadPid, "named").deps);
      await waitFor(() => a.getTunnelStatus().tunnelUrl, "A's named URL");
      sleepers.at(-1)!.kill();
      await sleepers.at(-1)!.exited;

      const b = await fresh();
      const after = launchDeps(liveConnectorPid(), "named");
      await init(b, after.deps);
      expect(after.spawns).toHaveLength(1);
    },
    "a pid that is alive but not our cloudflared is never adopted": async () => {
      setNamedTunnelHost(HOST);
      const pid = liveConnectorPid();
      const a = await fresh();
      await a.startTunnel(launchDeps(pid, "named").deps);
      await waitFor(() => a.getTunnelStatus().tunnelUrl, "A's named URL");

      const b = await fresh();
      const after = launchDeps(liveConnectorPid(), "named");
      after.deps.lookup = (bin: string) => (bin === "ps" ? "sleep 60\n" : "");
      await init(b, after.deps);
      expect(after.spawns).toHaveLength(1);
      expect(log()).toContain("is not our running child cloudflared");
    },
  }, async () => { await tearDown(); await setUp(); }), 20000);

  it("an explicit stop survives the reload (connector gone, no reconnect); a manual start clears it", async () => {
    setNamedTunnelHost(HOST);
    const pid = liveConnectorPid();
    const a = await fresh();
    const before = launchDeps(pid, "named");
    await a.startTunnel(before.deps);
    await waitFor(() => a.getTunnelStatus().tunnelUrl, "A's named URL");
    await a.stopTunnel(before.deps);
    expect(intent()).toMatchObject({ stopped: true, connectorPid: null });

    const b = await fresh();
    const after = launchDeps(liveConnectorPid(), "named");
    await init(b, after.deps);
    expect(after.spawns).toHaveLength(0);
    expect(b.getTunnelStatus().isTunnelAlive).toBe(false);
    expect(log()).toContain("module reloaded after an explicit stop — staying stopped");

    await b.startTunnel(after.deps);
    expect(after.spawns).toHaveLength(1);
    expect(intent().stopped).toBe(false);
  }, 10000);

  it("a restarted server (different pid) keeps today's semantics: the record is not trusted", async () => {
    setNamedTunnelHost(HOST);
    mkdirSync(join(tmpHome, ".use-code-cli"), { recursive: true });
    writeFileSync(
      join(tmpHome, ".use-code-cli", "tunnel-intent.json"),
      JSON.stringify({ pid: 2 ** 22 + 4321, supervisor: "previous-process", connectorPid: null, stopped: true }),
    );
    const b = await fresh();
    const after = launchDeps(liveConnectorPid(), "named");
    await init(b, after.deps);
    // Named mode force-connects on every restart, as before OQ-22.
    expect(after.spawns).toHaveLength(1);
    expect(intent().pid).toBe(process.pid);
  }, 10000);

  it("quick: a reload adopts the running quick tunnel and keeps its URL", async () => {
    const pid = liveConnectorPid();
    const a = await fresh();
    const before = launchDeps(pid, "quick");
    await a.startTunnel(before.deps);
    await waitFor(() => a.getTunnelStatus().tunnelUrl, "A's quick URL");

    const b = await fresh();
    const after = launchDeps(pid, "quick");
    await init(b, after.deps);
    expect(after.spawns).toHaveLength(0);
    expect(b.getTunnelStatus().tunnelUrl).toBe(QUICK_URL);
    expect(existsSync(join(tmpHome, ".use-code-cli", "tunnel-intent.json"))).toBe(true);
  }, 10000);
  it("first reload after upgrading (no intent record yet): our child in cloudflared.pid is adopted", async () => {
    setNamedTunnelHost(HOST);
    const pid = liveConnectorPid();
    mkdirSync(join(tmpHome, ".use-code-cli"), { recursive: true });
    writeFileSync(join(tmpHome, ".use-code-cli", "cloudflared.pid"), String(pid));
    const b = await fresh();
    b.writePersistedState({ url: NAMED_URL, active: true, autoReconnect: true, lastAliveAt: new Date().toISOString() });
    const after = launchDeps(pid, "named");
    await init(b, after.deps);
    expect(after.spawns).toHaveLength(0);
    expect(b.getTunnelStatus().tunnelUrl).toBe(NAMED_URL);
    expect(intent()).toMatchObject({ connectorPid: pid });
  }, 10000);

  it("a connector whose parent is not this process (restart orphan) is left to today's restart path", async () => {
    setNamedTunnelHost(HOST);
    const pid = liveConnectorPid();
    mkdirSync(join(tmpHome, ".use-code-cli"), { recursive: true });
    writeFileSync(join(tmpHome, ".use-code-cli", "cloudflared.pid"), String(pid));
    const b = await fresh();
    const after = launchDeps(liveConnectorPid(), "named");
    const configPath = join(tmpHome, ".use-code-cli", `tunnel-${PORT}.yml`);
    after.deps.lookup = (bin: string, args: string[]) =>
      bin === "ps" && args.includes("ppid=,command=") ? `1 cloudflared tunnel --protocol http2 --config ${configPath} run\n` : "";
    await init(b, after.deps);
    expect(log()).toContain(`connector pid ${pid} is not our running child cloudflared (ppid 1)`);
    expect(after.spawns).toHaveLength(1);
  }, 10000);
});
