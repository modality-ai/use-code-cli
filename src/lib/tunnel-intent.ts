/**
 * Durable tunnel intent (OQ-22): the one process-external record that lets a
 * `bun --hot` re-evaluation of tunnel.ts (fresh module, cold in-memory state,
 * same OS process) know what the previous evaluation was doing. It carries:
 * which module evaluation supervises the tunnel now, the connector it runs,
 * and whether an explicit stop is in effect. Every field is trusted only when
 * `pid` is this process: a restarted server (new pid) keeps today's
 * restart semantics and simply overwrites it.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface TunnelIntent {
  /** The server process that wrote this record. */
  pid: number;
  /** INFO: The port of that server; absent in records of older versions. */
  port?: number;
  /** Token of the tunnel.ts evaluation that supervises now; older evaluations are stale. */
  supervisor: string;
  /** cloudflared this process spawned or adopted, or null. */
  connectorPid: number | null;
  /** An explicit stop survives hot reloads; a manual start clears it. */
  stopped: boolean;
}

export const tunnelIntentFile = (stateDir: string) => join(stateDir, "tunnel-intent.json");

export function readTunnelIntent(stateDir: string): TunnelIntent | null {
  try {
    const raw = JSON.parse(readFileSync(tunnelIntentFile(stateDir), "utf8")) as Partial<TunnelIntent>;
    if (typeof raw.pid !== "number" || typeof raw.supervisor !== "string") return null;
    return {
      pid: raw.pid,
      ...(typeof raw.port === "number" ? { port: raw.port } : {}),
      supervisor: raw.supervisor,
      connectorPid: typeof raw.connectorPid === "number" ? raw.connectorPid : null,
      stopped: raw.stopped === true,
    };
  } catch {
    return null;
  }
}

/** Atomic replace, so a reload reading mid-write never sees a torn record. */
export function writeTunnelIntent(stateDir: string, intent: TunnelIntent): void {
  const file = tunnelIntentFile(stateDir);
  try {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(intent));
    renameSync(tmp, file);
  } catch {
    // Best effort: without the record a reload falls back to today's behaviour.
  }
}

/** This process's record, or null when absent or written by another (earlier) process. */
export function ownIntent(stateDir: string): TunnelIntent | null {
  const intent = readTunnelIntent(stateDir);
  return intent && intent.pid === process.pid ? intent : null;
}
