import { readFileSync } from "node:fs";
import { dlopen, ptr } from "bun:ffi";

/**
 * Read process facts straight from the OS process table instead of spawning
 * `ps`: `/proc` on Linux, libproc via Bun FFI on macOS; elsewhere undefined.
 */

/** `sizeof(struct proc_bsdinfo)` on macOS — a stable ABI value. */
const PROC_BSDINFO_SIZE = 136;
/** Byte offsets of `pbi_status` and `pbi_ppid` inside `struct proc_bsdinfo`. */
const PROC_BSDINFO_STATUS_OFFSET = 4;
const PROC_BSDINFO_PPID_OFFSET = 16;
/** libproc flavor that fills `proc_bsdinfo`. */
const PROC_PIDTBSDINFO = 3;
/** `pbi_status` for a stopped process (SIGSTOP). */
const SSTOP = 4;

interface BsdInfo {
  ppid: number;
  /** Raw `pbi_status` value. */
  status: number;
}

/** Lazily-loaded libproc, so the FFI handle costs nothing on Linux. */
let libproc: ReturnType<typeof loadLibproc> | undefined;

function loadLibproc() {
  return dlopen("/usr/lib/libproc.dylib", {
    proc_pidinfo: {
      args: ["i32", "i32", "u64", "ptr", "i32"],
      returns: "i32",
    },
  });
}

/** macOS: one libproc call returns both the parent pid and the status. */
function bsdInfoDarwin(pid: number): BsdInfo | undefined {
  try {
    libproc ??= loadLibproc();
    const info = new Uint8Array(PROC_BSDINFO_SIZE);
    const written = libproc.symbols.proc_pidinfo(
      pid,
      PROC_PIDTBSDINFO,
      0n,
      ptr(info),
      PROC_BSDINFO_SIZE,
    );
    if (written !== PROC_BSDINFO_SIZE) return undefined;
    const view = new DataView(info.buffer);
    return {
      ppid: view.getUint32(PROC_BSDINFO_PPID_OFFSET, true),
      status: view.getUint32(PROC_BSDINFO_STATUS_OFFSET, true),
    };
  } catch {
    return undefined;
  }
}

interface LinuxStat {
  /** Single-letter state, e.g. "R", "S", "T". */
  state: string;
  ppid: number;
}

function linuxStat(pid: number): LinuxStat | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const close = stat.lastIndexOf(")");
    if (close < 0) return undefined;
    // Field 2 (comm) is wrapped in parens and may contain spaces or parens, so
    // split only after its closing paren: state (3), ppid (4), ...
    const [state, ppidText] = stat.slice(close + 2).split(" ");
    const ppid = Number.parseInt(ppidText ?? "", 10);
    if (!state || !Number.isInteger(ppid)) return undefined;
    return { state, ppid };
  } catch {
    return undefined;
  }
}

function isValidPid(pid: number): boolean {
  return Number.isInteger(pid) && pid > 0;
}

/**
 * Parent pid of `pid`, or undefined when it cannot be read.
 *
 * - Linux: `/proc/<pid>/stat` (the fourth field).
 * - macOS: `proc_pidinfo(PROC_PIDTBSDINFO)` from libproc via Bun FFI.
 * - Other platforms: undefined.
 */
export function parentPid(pid: number): number | undefined {
  if (!isValidPid(pid)) return undefined;
  if (process.platform === "linux") return linuxStat(pid)?.ppid;
  if (process.platform === "darwin") return bsdInfoDarwin(pid)?.ppid;
  return undefined;
}

/**
 * True when the process is frozen: SIGSTOP (`T`) or a tracing stop (`t`) on
 * Linux, `SSTOP` on macOS. False when the state cannot be read.
 */
export function isProcessStopped(pid: number): boolean {
  if (!isValidPid(pid)) return false;
  if (process.platform === "linux") {
    const state = linuxStat(pid)?.state;
    return state === "T" || state === "t";
  }
  if (process.platform === "darwin") return bsdInfoDarwin(pid)?.status === SSTOP;
  return false;
}
