import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentLookup } from "../agent-lookup";
import { createAppService, isPortFree, launchAgentPlist, parseServiceInfo, type AppServiceDeps } from "../app-service";
import { fallbackPath, loginPath, pathFromShellOutput } from "../login-path";
import type { FoundServer } from "../server/find-servers";
import { readUserConfig, setUserConfigAsync, unsetUserConfigAsync } from "../stores/user-config-store";
import { scopedEnv } from "../testing/scoped-env";

const testEnv = scopedEnv();
const parent = mkdtempSync(join(tmpdir(), "ucc-app-service-"));
afterAll(() => rmSync(parent, { recursive: true, force: true }));

let home = "";
beforeEach(() => {
  home = mkdtempSync(join(parent, "home-"));
  testEnv.set("HOME", home);
});

const OTHER: FoundServer = { pid: 7, url: "http://127.0.0.1:3000" };

/** INFO: A launchd stand-in: bootstrap starts pid 100, 101, …, and the server answers unless `broken`. */
function fakeMac(options: { others?: FoundServer[]; busy?: number[]; broken?: boolean } = {}) {
  const { others = [], busy = [], broken = false } = options;
  const calls: string[] = [];
  const connectorsStopped: number[] = [];
  const tunnelsStopped: [number, string | undefined][] = [];
  const tunnel = { port: 0 };
  let pid: number | undefined;
  let nextPid = 100;
  let port = 0;
  const overrides: Partial<AppServiceDeps> = {
    launchctl: async ([verb, , path]) => {
      if (verb !== "print") calls.push(verb!);
      if (verb === "bootstrap") {
        pid = nextPid++;
        port = Number(/<key>PORT<\/key><string>(\d+)/.exec(readFileSync(path!, "utf8"))![1]);
      }
      if (verb === "bootout") pid = undefined;
      if (verb === "print" && pid === undefined) return { exitCode: 113, stdout: "", stderr: "" };
      const exit = broken ? "1" : "(never exited)";
      return { exitCode: 0, stdout: `x = {\n\truns = ${broken ? 4 : 1}\n\tpid = ${pid}\n\tlast exit code = ${exit}\n}`, stderr: "" };
    },
    servers: async () => [...others, ...(pid !== undefined && !broken ? [{ pid, url: `http://127.0.0.1:${port}` }] : [])],
    path: async () => "/opt/homebrew/bin:/usr/bin",
    portIsFree: async (wanted) => !busy.includes(wanted),
    stopConnector: async (stopped) => connectorsStopped.push(stopped),
    isTunnelRunning: async (wanted) => wanted === tunnel.port,
    stopTunnel: async (wanted, url) => { tunnelsStopped.push([wanted, url]); },
    program: "/A/use-code-cli",
    buildId: "one",
    uid: 501,
    startTimeoutMs: 20,
    stopTimeoutMs: 20,
  };
  return { calls, connectorsStopped, tunnelsStopped, tunnel, others, service: (more: Partial<AppServiceDeps> = {}) => createAppService("dev.test", { ...overrides, ...more }) };
}

describe("the app's background server", () => {
  it("starts once, and a second start keeps the same server", async () => {
    const mac = fakeMac();
    expect(await mac.service().status()).toEqual({ state: "stopped" });
    const running = { state: "running" as const, url: "http://127.0.0.1:3000", owned: true };
    expect(await mac.service().start()).toEqual(running);
    expect(await mac.service().start()).toEqual(running);
    expect(mac.calls).toEqual(["bootstrap"]);
  });

  it("attaches to another server of this home folder and never stops it", async () => {
    const mac = fakeMac({ others: [OTHER] });
    const attached = { state: "running" as const, url: OTHER.url, owned: false };
    expect(await mac.service().start()).toEqual(attached);
    expect(await mac.service().stop()).toEqual(attached);
    expect(mac.calls).toEqual([]);
  });

  it("stop unregisters the service", async () => {
    const mac = fakeMac();
    await mac.service().start();
    expect(await mac.service().stop()).toEqual({ state: "stopped" });
    expect(mac.calls).toEqual(["bootstrap", "bootout"]);
  });

  it("Stop Server and an update keep the tunnel; Stop Tunnel ends it, with and without a server", async () => {
    const mac = fakeMac();
    mac.tunnel.port = 3005;
    const running = await mac.service().start(3005);
    await mac.service({ buildId: "two" }).start();
    expect(await mac.service().checkTunnel(running)).toBe(true);
    await mac.service().stopTunnel();
    const stopped = await mac.service().stop();
    expect(await mac.service().checkTunnel(stopped)).toBe(true);
    await mac.service().stopTunnel();
    expect(mac.connectorsStopped).toEqual([]);
    expect(mac.tunnelsStopped).toEqual([[3005, "http://127.0.0.1:3005"], [3005, undefined]]);
  });

  it("ends the tunnel of a stopped server only when another program uses its port", async () => {
    const mac = fakeMac({ busy: [3000] });
    mac.tunnel.port = 3000;
    expect(await mac.service().checkTunnel({ state: "starting" })).toBe(true);
    expect(mac.connectorsStopped).toEqual([]);
    expect(await mac.service().checkTunnel({ state: "stopped" })).toBe(false);
    expect(mac.connectorsStopped).toEqual([3000]);
    mac.others.push(OTHER);
    expect(await mac.service().checkTunnel({ state: "stopped" })).toBe(true);
    expect(mac.connectorsStopped).toEqual([3000]);
  });

  it("finds claude with the PATH of our server, and does not judge a server from a terminal", async () => {
    const bin = join(home, "bin");
    mkdirSync(bin);
    const mac = fakeMac();
    const service = mac.service({ path: async () => bin });
    const state = await service.start();
    expect(await service.isAgentMissing(state)).toBe(true);
    expect(await service.isAgentMissing({ ...state, owned: false } as typeof state)).toBe(false);
    writeFileSync(join(bin, "claude"), "#!/bin/sh\n", { mode: 0o755 });
    expect(await service.isAgentMissing(state)).toBe(false);
  });

  it("Check Again restarts our server when claude is in a folder that it does not know", async () => {
    const mac = fakeMac();
    await mac.service({ path: async () => "/nowhere" }).start();
    const bin = join(home, "bin");
    const service = mac.service({ path: async () => bin });
    expect(await service.isAgentMissing(await service.checkAgentAgain())).toBe(true);
    expect(mac.calls).toEqual(["bootstrap"]);
    mkdirSync(bin);
    writeFileSync(join(bin, "claude"), "#!/bin/sh\n", { mode: 0o755 });
    expect(await service.isAgentMissing(await service.checkAgentAgain())).toBe(false);
    expect(mac.calls).toEqual(["bootstrap", "bootout", "bootstrap"]);
  });

  it("saves a chosen claude only when it runs", async () => {
    const service = fakeMac().service({ path: async () => "/nowhere" });
    const state = await service.start();
    const [works, broken, text] = ["works", "broken", "text"].map((name) => join(home, name)) as [string, string, string];
    writeFileSync(works, '#!/bin/sh\ntest "$1" = --version\n', { mode: 0o755 });
    writeFileSync(broken, "#!/bin/sh\nexit 3\n", { mode: 0o755 });
    writeFileSync(text, "hello");
    for (const file of [broken, text, home]) await expect(service.chooseAgent(file)).rejects.toThrow("does not work as claude");
    expect(readUserConfig().agentBin).toBeUndefined();
    await service.chooseAgent(works);
    expect(readUserConfig().agentBin).toBe(works);
    expect(await service.isAgentMissing(state)).toBe(false);
  });

  it("asks the shell about an alias once, and again after a change or on Check Again", async () => {
    const asked: string[] = [];
    let answer: AgentLookup = "missing";
    const service = fakeMac().service({
      path: async () => "/nowhere",
      askShell: async (name) => { asked.push(name); return answer; },
    });
    const state = await service.start();
    await setUserConfigAsync("agentBin", "open-yolo");
    for (let check = 0; check < 3; check++) expect(await service.isAgentMissing(state)).toBe(true);
    expect(asked).toEqual(["open-yolo"]);
    answer = "unknown";
    expect(await service.isAgentMissing(await service.checkAgentAgain())).toBe(false);
    answer = "found";
    expect(await service.isAgentMissing(state, true)).toBe(false);
    expect(await service.isAgentMissing(state, true)).toBe(false);
    expect(asked).toHaveLength(3);
    await setUserConfigAsync("agentBin", "other");
    await service.isAgentMissing(state);
    expect(asked.at(-1)).toBe("other");
  });

  it("replaces an agentBin only after the user agreed to replace that one", async () => {
    const service = fakeMac().service();
    await service.start();
    await setUserConfigAsync("agentBin", "open-yolo");
    const file = join(home, "claude");
    writeFileSync(file, "#!/bin/sh\n", { mode: 0o755 });
    await expect(service.chooseAgent(file)).rejects.toThrow('"open-yolo"');
    expect(readUserConfig().agentBin).toBe("open-yolo");
    await service.chooseAgent(file, "open-yolo");
    expect(readUserConfig().agentBin).toBe(file);
  });

  it("a taken port is reported with a free one, and the chosen port is remembered", async () => {
    const mac = fakeMac({ busy: [3000, 3001] });
    expect(await mac.service().start()).toEqual({ state: "port-in-use", port: 3000, freePort: 3002 });
    expect(mac.calls).toEqual([]);
    expect(await mac.service().start(3002)).toMatchObject({ url: "http://127.0.0.1:3002" });
    await mac.service().stop();
    expect(await mac.service().start()).toMatchObject({ url: "http://127.0.0.1:3002" });
  });

  it("a changed port setting moves the server on the next start, and a chosen port stays until then", async () => {
    const mac = fakeMac({ busy: [4000] });
    await mac.service().start();
    await setUserConfigAsync("port", "4000");
    expect(await mac.service().start()).toEqual({ state: "port-in-use", port: 4000, freePort: 4001 });
    expect(mac.connectorsStopped).toEqual([3000]);
    mac.connectorsStopped.length = 0;
    await mac.service().start(4001);
    expect(await mac.service().start()).toMatchObject({ url: "http://127.0.0.1:4001" });
    expect(mac.calls).toEqual(["bootstrap", "bootout", "bootstrap"]);

    await setUserConfigAsync("port", "4100");
    expect(await mac.service().start()).toMatchObject({ url: "http://127.0.0.1:4100", owned: true });
    await unsetUserConfigAsync("port");
    expect(await mac.service().start()).toMatchObject({ url: "http://127.0.0.1:3000", owned: true });
    expect(mac.connectorsStopped).toEqual([3000, 4001, 4100]);
  });

  it("another build or a moved app restarts the service", async () => {
    const mac = fakeMac();
    await mac.service().start();
    await mac.service({ buildId: "two" }).start();
    await mac.service({ buildId: "two", program: "/B/use-code-cli" }).start();
    expect(mac.calls).toEqual(["bootstrap", "bootout", "bootstrap", "bootout", "bootstrap"]);
  });

  it("a server that keeps exiting is failing, not starting", async () => {
    const mac = fakeMac({ broken: true });
    expect((await mac.service().start()).state).toBe("failing");
    expect((await mac.service().status()).state).toBe("failing");
  });

  it("a server that was ended from outside is stopped, and one that has not answered yet is starting", async () => {
    const registered = (fields: string) => fakeMac().service({ launchctl: async () => ({ exitCode: 0, stdout: `s = {\n\truns = 1\n${fields}}`, stderr: "" }) });
    expect(await registered("\tlast exit code = 0\n").status()).toEqual({ state: "stopped" });
    expect(await registered("\tpid = 42\n\tlast exit code = 0\n").status()).toEqual({ state: "starting" });
    expect(await registered("\tlast exit code = (never exited)\n").status()).toEqual({ state: "starting" });
  });

  it("start at login is only a file, off by default", async () => {
    const service = fakeMac().service();
    const file = join(home, "Library", "LaunchAgents", "dev.test.server.plist");
    await expect(service.setStartAtLogin(true)).rejects.toThrow("Start the server");
    await service.start();
    expect(service.startsAtLogin()).toBe(false);
    await service.setStartAtLogin(true);
    expect(service.startsAtLogin()).toBe(true);
    expect(readFileSync(file, "utf8")).toContain("<string>__server</string>");
    await service.setStartAtLogin(false);
    expect(existsSync(file)).toBe(false);
  });
});

describe("launchd files and output", () => {
  it("the agent restarts after a crash, keeps jobs, and escapes its values", () => {
    const plist = launchAgentPlist({ appId: "dev.test", label: "dev.test.server", program: "/A & B/use-code-cli", port: 3000, path: "/it's", home: "/h", log: "/l" });
    expect(plist).toContain("<string>/A &amp; B/use-code-cli</string>");
    expect(plist).toContain("<string>/it's</string>");
    expect(plist).toContain("<key>SuccessfulExit</key><false/>");
    expect(plist).toContain("<key>AbandonProcessGroup</key><true/>");
  });

  it("reads only the service's own fields from launchctl print", () => {
    expect(parseServiceInfo("s = {\n\truns = 3\n\tpid = 42\n\tlast exit code = 78: EX_CONFIG\n\tx = {\n\t\tpid = 9\n\t}\n}")).toEqual({ pid: 42, runs: 3, exitCode: 78 });
    expect(parseServiceInfo("s = {\n\truns = 1\n\tlast exit code = (never exited)\n}")).toEqual({ pid: undefined, runs: 1, exitCode: undefined });
  });

  it("isPortFree sees a listener on all addresses", async () => {
    const server = createServer().listen(0, "0.0.0.0");
    await new Promise((resolve) => server.once("listening", resolve));
    const { port } = server.address() as { port: number };
    expect(await isPortFree(port)).toBe(false);
    await new Promise((resolve) => server.close(resolve));
    expect(await isPortFree(port)).toBe(true);
  });
});

describe("loginPath", () => {
  it("takes the PATH between the marks, else the usual places", async () => {
    const mark = "__USE_CODE_CLI_PATH__";
    expect(pathFromShellOutput(`hello\n${mark}/a:/b\n${mark}bye`)).toBe("/a:/b");
    expect(pathFromShellOutput("no answer")).toBeUndefined();
    expect(await loginPath("/no/such/shell")).toBe(fallbackPath(home));
  });
});
