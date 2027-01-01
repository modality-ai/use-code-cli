import { issueSession, SESSION_COOKIE } from "../web/auth";
import { runCaptured } from "../desktop-capture";
import { LSOF_BIN, PS_BIN } from "../../config/macos-bins";

/** INFO: A running use-code-cli web server that uses the same home folder as this process. */
export interface FoundServer {
  pid: number;
  url: string;
}

export interface FindServersDeps {
  run: (cmd: string[]) => Promise<{ exitCode: number; stdout: string }>;
  request: (url: string, headers: Record<string, string>) => Promise<unknown>;
  token: () => Promise<string>;
  uid: number;
}

const PROBE_TIMEOUT_MS = 2000;
/** REASON: The token goes to a program that is not yet proven to be ours, so it must be useless soon after. */
const PROBE_TOKEN_SECONDS = 5;
const SERVER_COMMAND = /\brunner\/server\.(ts|js)\b|\s__server\b/;

const defaultFindServersDeps: FindServersDeps = {
  run: runCaptured,
  request: async (url, headers) => {
    const response = await fetch(url, {
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      // REASON: `start --https` uses a self-signed certificate.
      tls: { rejectUnauthorized: false },
    });
    return response.json();
  },
  token: () => issueSession("probe", PROBE_TOKEN_SECONDS),
  uid: process.getuid?.() ?? 0,
};

/** INFO: pid -> the addresses it listens on, from `lsof -Fpn`. A wildcard address is reached over loopback. */
export function parseListeners(output: string): Map<number, string[]> {
  const listeners = new Map<number, string[]>();
  let pid = 0;
  for (const line of output.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    if (!line.startsWith("n")) continue;
    const address = line.slice(1).replace(/^\*:/, "127.0.0.1:");
    const known = listeners.get(pid) ?? [];
    if (!known.includes(address)) listeners.set(pid, [...known, address]);
  }
  return listeners;
}

/** INFO: The pids in `ps -o pid=,command=` output whose command line starts a use-code-cli server. */
export function serverPids(output: string): number[] {
  return output
    .split("\n")
    .filter((line) => SERVER_COMMAND.test(line))
    .map((line) => Number.parseInt(line, 10))
    .filter(Number.isInteger);
}

async function isOurs(url: string, deps: FindServersDeps): Promise<boolean> {
  const signedIn = async (headers: Record<string, string>) =>
    ((await deps.request(`${url}/api/webauthn/status`, headers)) as { authenticated?: unknown } | null)?.authenticated;
  try {
    // REASON: The first request has no token, so a program that is not use-code-cli never receives one.
    return (await signedIn({})) === false && (await signedIn({ Cookie: `${SESSION_COOKIE}=${await deps.token()}` })) === true;
  } catch {
    return false;
  }
}

/**
 * INFO: Finds use-code-cli servers of this user and this home folder, on any port, including versions that leave no
 * marker. Only a server that reads the same webauthn-secret accepts our token, which proves that it shares the folder.
 */
export async function findServers(deps: FindServersDeps = defaultFindServersDeps): Promise<FoundServer[]> {
  const listening = await deps.run([LSOF_BIN, "-nP", "-a", "-u", String(deps.uid), "-iTCP", "-sTCP:LISTEN", "-Fpn"]);
  const listeners = parseListeners(listening.stdout);
  if (listeners.size === 0) return [];
  const commands = await deps.run([PS_BIN, "-ww", "-o", "pid=,command=", "-p", [...listeners.keys()].join(",")]);
  const found = await Promise.all(
    serverPids(commands.stdout).map(async (pid): Promise<FoundServer | undefined> => {
      // REASON: The IPv4 address comes first because the app sets its cookie for 127.0.0.1.
      const addresses = [...(listeners.get(pid) ?? [])].sort((a, b) => Number(a.startsWith("[")) - Number(b.startsWith("[")));
      for (const address of addresses) {
        for (const scheme of ["http", "https"]) {
          const url = `${scheme}://${address}`;
          if (await isOurs(url, deps)) return { pid, url };
        }
      }
      return undefined;
    }),
  );
  return found.filter((server) => server !== undefined);
}
