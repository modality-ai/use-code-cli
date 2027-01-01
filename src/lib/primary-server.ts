import { join } from "node:path";
import { PS_BIN } from "../config/macos-bins";
import { runCaptured } from "./desktop-capture";
import { withLock } from "./file-lock";
import { serverPids } from "./server/find-servers";
import { useCodeCliDir } from "./state-paths";
import { readTunnelIntent, writeTunnelIntent } from "./tunnel-intent";

/**
 * INFO: Several servers can run for one home folder. The primary server is the one that has the tunnel and does the
 * scheduled work; the others leave both alone while it runs. The record is tunnel-intent.json, which older versions
 * also write when they start, so a newer server sees them too.
 */
interface PrimaryServer {
  pid: number;
  port?: number;
}

type IsServer = (pid: number) => Promise<boolean>;

/** REASON: A pid alone proves nothing, because after a restart of the Mac another program can have it. */
const isServerProcess: IsServer = async (pid) =>
  serverPids((await runCaptured([PS_BIN, "-ww", "-o", "pid=,command=", "-p", String(pid)])).stdout).includes(pid);

/** INFO: The primary server when it runs and is not this process, else null. */
export async function otherPrimaryServer(isServer: IsServer = isServerProcess): Promise<PrimaryServer | null> {
  const recorded = readTunnelIntent(useCodeCliDir());
  if (!recorded || recorded.pid === process.pid || !(await isServer(recorded.pid))) return null;
  return { pid: recorded.pid, port: recorded.port };
}

/**
 * INFO: Makes this process the primary server, unless another one is running; then it returns that one.
 * A hot reload stays primary, because the record holds its own pid.
 */
export async function claimPrimaryServer(port?: number, isServer?: IsServer): Promise<PrimaryServer | null> {
  const dir = useCodeCliDir();
  // REASON: Two servers that start together must not both find the place free.
  return withLock(join(dir, "tunnel-intent.lock"), async () => {
    const other = await otherPrimaryServer(isServer);
    if (!other && readTunnelIntent(dir)?.pid !== process.pid) {
      writeTunnelIntent(dir, { pid: process.pid, port, supervisor: "", connectorPid: null, stopped: false });
    }
    return other;
  });
}

export function primaryServerNotice({ pid, port }: PrimaryServer): string {
  const which = port ? `on port ${port}` : `with process id ${pid}`;
  return `Another use-code-cli server ${which} is already running. It keeps the tunnel and the scheduled work, so this server leaves them alone.`;
}
