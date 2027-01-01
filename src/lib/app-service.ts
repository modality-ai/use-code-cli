import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, connect } from "node:net";
import { dirname, join } from "node:path";
import { LAUNCHCTL_BIN } from "../config/macos-bins";
import { buildId } from "./app-root";
import { runCaptured } from "./desktop-capture";
import { fallbackPath, loginPath } from "./login-path";
import { findServers, type FoundServer } from "./server/find-servers";
import { DEFAULT_PORT } from "./server/server-port";
import { homeDir, useCodeCliDir } from "./state-paths";
import { askShell, lookUpAgent, type AgentLookup } from "./agent-lookup";
import { configString } from "./stores/helper/config-string";
import { readUserConfig, setUserConfigAsync, userPort } from "./stores/user-config-store";
import { asJsonObject, createJsonStore } from "./stores/helper/json-store";
import { issueSession, SESSION_COOKIE } from "./web/auth";

/**
 * INFO: The Mac app's background server: a LaunchAgent that runs `use-code-cli __server`, so macOS owns the process
 * and it stays after the app quits. The Swift shell only shows what these functions return.
 */

const START_TIMEOUT_MS = 15_000;
const STOP_TIMEOUT_MS = 30_000;
const POLL_MS = 150;
const LOG_LIMIT_BYTES = 5_000_000;
const LOG_TAIL_BYTES = 1200;
const AGENT_CHECK_MS = 15_000;
const TUNNEL_STOP_MS = 15_000;
const TUNNEL_TOKEN_SECONDS = 30;

type AppServerState =
  | { state: "running"; url: string; /** INFO: False for a server that the app did not start. */ owned: boolean }
  | { state: "starting" }
  | { state: "stopped" }
  | { state: "failing"; log: string; logPath: string }
  | { state: "port-in-use"; port: number; freePort: number };

/** INFO: What launchd knows about the registered service. */
interface ServiceInfo {
  pid?: number;
  runs: number;
  exitCode?: number;
}

export interface AppServiceDeps {
  launchctl: (args: string[]) => Promise<{ exitCode: number; stdout: string; stderr: string }>;
  servers: () => Promise<FoundServer[]>;
  path: () => Promise<string>;
  portIsFree: (port: number) => Promise<boolean>;
  askShell: (name: string, path: string) => Promise<AgentLookup>;
  /** INFO: Ends the cloudflared that the server on this port left running; the next server opens the tunnel again. */
  stopConnector: (port: number) => Promise<unknown>;
  isTunnelRunning: (port: number) => Promise<boolean>;
  /** INFO: The user's Stop Tunnel: asks the running server at `url`, or ends the tunnel itself without one. */
  stopTunnel: (port: number, url?: string) => Promise<void>;
  program: string;
  buildId: string;
  uid: number;
  startTimeoutMs: number;
  stopTimeoutMs: number;
}

/** INFO: True when nothing accepts connections on the port and we can listen there. */
export async function isPortFree(port: number): Promise<boolean> {
  // REASON: macOS lets a program listen on 127.0.0.1 while another holds the same port on all addresses, so a
  // successful listen alone does not prove that the port is free.
  const answered = await new Promise<boolean>((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    const finish = (value: boolean) => {
      socket.destroy();
      resolve(value);
    };
    socket.once("connect", () => finish(true)).once("error", () => finish(false));
    socket.setTimeout(1000, () => finish(true));
  });
  if (answered) return false;
  return new Promise((resolve) => {
    const server = createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });
}

const defaultAppServiceDeps: AppServiceDeps = {
  launchctl: (args) => runCaptured([LAUNCHCTL_BIN, ...args]),
  servers: () => findServers(),
  path: () => loginPath(),
  portIsFree: isPortFree,
  askShell,
  // REASON: tunnel.ts is large, so it is loaded only when it is needed.
  stopConnector: async (port) => (await import("./tunnel")).stopConnectorOfStoppedServer(port),
  isTunnelRunning: async (port) => (await (await import("./tunnel")).findConnector(port)) !== null,
  stopTunnel: async (port, url) => {
    if (!url) return (await import("./tunnel")).stopTunnelWithoutServer(port);
    const response = await fetch(new URL("/my/api/tunnel", url), {
      method: "DELETE",
      headers: { cookie: `${SESSION_COOKIE}=${await issueSession("owner", TUNNEL_TOKEN_SECONDS)}` },
      signal: AbortSignal.timeout(TUNNEL_STOP_MS),
    });
    const answer = (await response.json()) as { success?: boolean; error?: string };
    if (!answer.success) throw new Error(answer.error ?? "The server did not stop the tunnel");
  },
  program: process.execPath,
  buildId: buildId(),
  uid: process.getuid?.() ?? 0,
  startTimeoutMs: START_TIMEOUT_MS,
  stopTimeoutMs: STOP_TIMEOUT_MS,
};

/** INFO: What the app remembers: the port in use, the configured port at that time, and which program and build the service was registered with. */
const appStore = createJsonStore<Record<string, unknown>>({
  name: "app.json",
  lock: "app.lock",
  parse: asJsonObject,
  empty: () => ({}),
  expected: "a JSON object",
});

/** INFO: Parses `launchctl print`; the fields that are wanted are indented by exactly one tab. */
export function parseServiceInfo(output: string): ServiceInfo {
  const field = (name: string) => new RegExp(`^\\t${name} = (-?\\d+)`, "m").exec(output)?.[1];
  const pid = field("pid");
  const exitCode = field("last exit code");
  return { pid: pid ? Number(pid) : undefined, runs: Number(field("runs") ?? 0), exitCode: exitCode ? Number(exitCode) : undefined };
}

type PlistValue = string | boolean | string[] | { [key: string]: PlistValue };

function plistXml(value: PlistValue): string {
  if (typeof value === "boolean") return value ? "<true/>" : "<false/>";
  if (typeof value === "string") return `<string>${Bun.escapeHTML(value).replaceAll("&#x27;", "'")}</string>`;
  if (Array.isArray(value)) return `<array>${value.map(plistXml).join("")}</array>`;
  const entries = Object.entries(value).map(([key, item]) => `<key>${Bun.escapeHTML(key)}</key>${plistXml(item)}\n`);
  return `<dict>\n${entries.join("")}</dict>`;
}

interface AgentOptions {
  appId: string;
  label: string;
  program: string;
  port: number;
  path: string;
  home: string;
  log: string;
}

export function launchAgentPlist({ appId, label, program, port, path, home, log }: AgentOptions): string {
  const agent: PlistValue = {
    Label: label,
    ProgramArguments: [program, "__server"],
    // INFO: System Settings then lists the service under the app's name.
    AssociatedBundleIdentifiers: appId,
    EnvironmentVariables: { HOME: home, PATH: path, PORT: String(port), HOST: "127.0.0.1" },
    WorkingDirectory: home,
    RunAtLoad: true,
    // INFO: macOS starts the server again after a crash or a kill. Only `launchctl bootout` stops it.
    KeepAlive: { SuccessfulExit: false },
    // REASON: Otherwise macOS also ends the jobs that the server started.
    AbandonProcessGroup: true,
    // REASON: The default for a background service is throttled, and a person waits for these pages.
    ProcessType: "Interactive",
    StandardOutPath: log,
    StandardErrorPath: log,
  };
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
${plistXml(agent)}
</plist>
`;
}

function tail(path: string, bytes: number): string {
  try {
    const file = openSync(path, "r");
    try {
      const size = fstatSync(file).size;
      const buffer = Buffer.alloc(Math.min(size, bytes));
      readSync(file, buffer, 0, buffer.length, size - buffer.length);
      return buffer.toString("utf8").trim();
    } finally {
      closeSync(file);
    }
  } catch {
    return "";
  }
}

/** INFO: The agentBin that the user saved for the whole Mac. */
export const configuredAgent = (): string | undefined => configString(readUserConfig().agentBin);

/** INFO: `appId` is the app's bundle id; a test build has its own, and so its own service. */
export function createAppService(appId: string, overrides: Partial<AppServiceDeps> = {}) {
  const deps = { ...defaultAppServiceDeps, ...overrides };
  const label = `${appId}.server`;
  const target = `gui/${deps.uid}/${label}`;
  const agentPath = () => join(useCodeCliDir(), "app", `${label}.plist`);
  const loginAgentPath = () => join(homeDir(), "Library", "LaunchAgents", `${label}.plist`);
  const logPath = () => join(useCodeCliDir(), "app", "server.log");

  async function inspect(): Promise<ServiceInfo | undefined> {
    const result = await deps.launchctl(["print", target]);
    return result.exitCode === 0 ? parseServiceInfo(result.stdout) : undefined;
  }

  async function waitFor<T>(timeoutMs: number, check: () => Promise<T | undefined>): Promise<T | undefined> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const value = await check();
      if (value !== undefined || Date.now() >= deadline) return value;
      await Bun.sleep(POLL_MS);
    }
  }

  async function unregister(): Promise<void> {
    await deps.launchctl(["bootout", target]);
    const gone = await waitFor(deps.stopTimeoutMs, async () => ((await inspect()) ? undefined : true));
    if (!gone) throw new Error("macOS did not remove the background server");
  }

  const savedPort = (): number => {
    const { port } = appStore.read();
    return typeof port === "number" ? port : DEFAULT_PORT;
  };

  /** REASON: A port that the user chose because the configured one was taken stays, until the setting itself changes. */
  const isPortSettingUnchanged = (): boolean => appStore.read().configuredPort === userPort();

  /** INFO: The PATH that our server was started with. */
  const serverPath = (): string => {
    const { path } = appStore.read();
    return typeof path === "string" ? path : fallbackPath(homeDir());
  };

  const failing = (): AppServerState => ({ state: "failing", log: tail(logPath(), LOG_TAIL_BYTES), logPath: logPath() });

  /** INFO: Our own server when it runs, else any other server of this home folder. */
  function runningState(servers: FoundServer[], service: ServiceInfo | undefined): AppServerState | undefined {
    const own = service?.pid === undefined ? undefined : servers.find((server) => server.pid === service.pid);
    const server = own ?? servers[0];
    return server && { state: "running", url: server.url, owned: server === own };
  }

  async function status(): Promise<AppServerState> {
    const [servers, service] = await Promise.all([deps.servers(), inspect()]);
    const running = runningState(servers, service);
    if (running) return running;
    // REASON: The server exits with 0 on SIGTERM, and launchd does not start it again after a clean exit.
    const hasEnded = service?.pid === undefined && service?.exitCode === 0;
    if (!service || hasEnded) return { state: "stopped" };
    return service.runs > 1 && service.exitCode ? failing() : { state: "starting" };
  }

  function writeAgent(path: string, content: string): void {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content, { mode: 0o600 });
  }

  function rotateLog(): void {
    if (existsSync(logPath()) && statSync(logPath()).size > LOG_LIMIT_BYTES) renameSync(logPath(), `${logPath()}.1`);
  }

  async function register(port: number): Promise<void> {
    const path = await deps.path();
    const content = launchAgentPlist({
      appId, label, port, path, program: deps.program, home: homeDir(), log: logPath(),
    });
    writeAgent(agentPath(), content);
    rotateLog();
    if (existsSync(loginAgentPath())) writeAgent(loginAgentPath(), content);
    await appStore.update((saved) => ({ ...saved, port, configuredPort: userPort(), path, program: deps.program, buildId: deps.buildId }));
    const result = await deps.launchctl(["bootstrap", `gui/${deps.uid}`, agentPath()]);
    if (result.exitCode !== 0) throw new Error(`macOS did not start the background server: ${result.stderr.trim() || `launchctl exit ${result.exitCode}`}`);
  }

  async function freePortAfter(port: number): Promise<number> {
    for (let next = port + 1; next < port + 100; next++) if (await deps.portIsFree(next)) return next;
    throw new Error(`No free port was found after ${port}`);
  }

  /**
   * INFO: Attaches to a running server of this home folder, or registers ours and waits until it answers.
   * REASON: Two servers would share ~/.use-code-cli and the tunnel, so ours never starts beside another one.
   */
  async function start(chosenPort?: number): Promise<AppServerState> {
    const service = await inspect();
    let servers = await deps.servers();
    // REASON: After a crash or a login, macOS may have started our server moments ago.
    if (service?.pid !== undefined && !servers.some((server) => server.pid === service.pid)) {
      servers = (await waitFor(deps.startTimeoutMs, async () => {
        const found = await deps.servers();
        return found.length || (await inspect())?.pid !== service.pid ? found : undefined;
      })) ?? [];
    }
    const current = await inspect();
    const running = runningState(servers, current);
    const saved = appStore.read();
    const isCurrentBuild = saved.program === deps.program && saved.buildId === deps.buildId;
    if (running?.state === "running" && running.owned && isCurrentBuild && isPortSettingUnchanged()) return running;
    // INFO: What is left of our service is an older build, a moved app, a server on an older port setting or a server that keeps failing.
    if (current) await unregister();
    if (running?.state === "running" && !running.owned) return running;

    const port = chosenPort ?? (isPortSettingUnchanged() ? savedPort() : (userPort() ?? DEFAULT_PORT));
    // REASON: The running cloudflared points at the old port, so a server on a new port cannot take it over.
    if (typeof saved.port === "number" && port !== saved.port) await deps.stopConnector(saved.port);
    if (!(await deps.portIsFree(port))) return { state: "port-in-use", port, freePort: await freePortAfter(port) };
    await register(port);
    const started = await waitFor(deps.startTimeoutMs, async () => {
      const state = await status();
      return state.state === "running" ? state : undefined;
    });
    return started ?? failing();
  }

  /**
   * INFO: Removes only our own service; a server that the app did not start is left alone. The tunnel keeps running, so
   * that its address still works after the next start.
   */
  async function stop(): Promise<AppServerState> {
    if (await inspect()) await unregister();
    return status();
  }

  const portOf = (state: AppServerState): number => (state.state === "running" ? Number(new URL(state.url).port) : savedPort());

  /** INFO: True when a tunnel runs. */
  async function checkTunnel(state: AppServerState): Promise<boolean> {
    const port = portOf(state);
    if (!(await deps.isTunnelRunning(port))) return false;
    // REASON: The tunnel still points at the port of the stopped server. Another program that now uses this port would
    // be open to the internet.
    const isServerStopped = state.state === "stopped" || state.state === "port-in-use";
    if (!isServerStopped || (await deps.portIsFree(port)) || (await deps.servers()).length) return true;
    await deps.stopConnector(port);
    return false;
  }

  async function stopTunnel(): Promise<AppServerState> {
    const state = await status();
    await deps.stopTunnel(portOf(state), state.state === "running" ? state.url : undefined);
    return state;
  }

  /**
   * INFO: Looks for the agent with the PATH of our server. The answer of the shell is remembered until agentBin or PATH
   * changes; `retry` asks again unless the shell knew the name.
   * REASON: The shell loads the user's whole profile, and the app checks the status every 30 seconds.
   */
  const lookUp = (retry: boolean): Promise<AgentLookup> =>
    lookUpAgent(serverPath(), async (bin, path) => {
      const known = appStore.read().agentLookup as { bin?: string; path?: string; result?: AgentLookup } | undefined;
      if (known?.result && known.bin === bin && known.path === path && (!retry || known.result === "found")) return known.result;
      const result = await deps.askShell(bin, path);
      await appStore.update((saved) => ({ ...saved, agentLookup: { bin, path, result } }));
      return result;
    });

  /** INFO: True when our server cannot start the agent. A server from a terminal has that terminal's own settings. */
  const isAgentMissing = async (state: AppServerState, retry = false): Promise<boolean> =>
    state.state === "running" && state.owned && (await lookUp(retry)) === "missing";

  /** INFO: "Check Again": a claude that was installed in a new folder needs a server with the new PATH. */
  async function checkAgentAgain(): Promise<AppServerState> {
    if ((await lookUp(true)) !== "missing") return status();
    const path = await deps.path();
    if (path === serverPath() || (await lookUpAgent(path)) === "missing") return status();
    if (await inspect()) await unregister();
    return start();
  }

  /**
   * INFO: Saves the chosen file as agentBin when it runs. Otherwise it throws the reason in plain words.
   * `agreedCurrent` is the old setting that the user agreed to replace.
   */
  async function chooseAgent(file: string, agreedCurrent?: string): Promise<AppServerState> {
    const current = configuredAgent();
    if (current !== agreedCurrent) throw new Error(`Your settings use "${current ?? "claude"}" to start Claude Code. Nothing was replaced.`);
    let exitCode: number | null = null;
    try {
      const proc = Bun.spawn([file, "--version"], {
        stdin: "ignore", stdout: "ignore", stderr: "ignore", timeout: AGENT_CHECK_MS, killSignal: "SIGKILL",
        env: { ...process.env, PATH: serverPath() },
      });
      exitCode = await proc.exited;
    } catch {
      // INFO: A file that macOS cannot start ends here; the message below covers it.
    }
    if (exitCode !== 0) throw new Error(`This file does not work as claude: ${file}`);
    await setUserConfigAsync("agentBin", file);
    return status();
  }

  const startsAtLogin = (): boolean => existsSync(loginAgentPath());

  /** INFO: At login macOS loads every file in ~/Library/LaunchAgents, so the switch is only that file. */
  async function setStartAtLogin(on: boolean): Promise<void> {
    if (!on) return rmSync(loginAgentPath(), { force: true });
    if (!existsSync(agentPath())) throw new Error("Start the server before turning on Start at login");
    writeAgent(loginAgentPath(), await Bun.file(agentPath()).text());
  }

  return { status, start, stop, checkTunnel, stopTunnel, isAgentMissing, checkAgentAgain, chooseAgent, startsAtLogin, setStartAtLogin };
}
