import { readdirSync, readFileSync, readlinkSync, statSync } from "node:fs";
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
/** `pbi_start_tvsec` and `pbi_start_tvusec`, both 64 bit. */
const PROC_BSDINFO_START_OFFSET = 120;
/** libproc flavor that fills `proc_bsdinfo`. */
const PROC_PIDTBSDINFO = 3;
/** `pbi_status` for a stopped process (SIGSTOP). */
const SSTOP = 4;
/** `pbi_status` for one that has ended and was not collected yet. */
const SZOMB = 5;

interface BsdInfo {
  ppid: number;
  /** Raw `pbi_status` value. */
  status: number;
  /** When it started, µs since 1970. */
  start: bigint;
}

/** Lazily-loaded libproc, so the FFI handle costs nothing on Linux. */
let libproc: ReturnType<typeof loadLibproc> | undefined;

function loadLibproc() {
  return dlopen("/usr/lib/libproc.dylib", {
    proc_pidinfo: {
      args: ["i32", "i32", "u64", "ptr", "i32"],
      returns: "i32",
    },
    proc_listpids: { args: ["u32", "u32", "ptr", "i32"], returns: "i32" },
    proc_pidfdinfo: { args: ["i32", "i32", "i32", "ptr", "i32"], returns: "i32" },
  });
}

let libSystem: ReturnType<typeof loadLibSystem> | undefined;
const loadLibSystem = () =>
  dlopen("/usr/lib/libSystem.B.dylib", {
    sysctl: { args: ["ptr", "u32", "ptr", "ptr", "ptr", "u64"], returns: "i32" },
    getsid: { args: ["i32"], returns: "i32" },
  });

/** libproc: list the processes with this parent. */
const PROC_PPID_ONLY = 6;
/** The same, of this user. */
const PROC_UID_ONLY = 4;
/** libproc flavor and size of `vnode_fdinfowithpath`, and where its path starts. */
const PROC_PIDFDVNODEPATHINFO = 2;
const VNODE_FDINFO_SIZE = 1200;
const VNODE_FDINFO_PATH_OFFSET = 176;
/** sysctl {CTL_KERN, KERN_PROCARGS2, pid}, and the most it can return (ARG_MAX). */
const CTL_KERN = 1;
const KERN_PROCARGS2 = 49;
const ARG_MAX = 1 << 20;

const cString = (bytes: Uint8Array, start: number) => {
  const end = bytes.indexOf(0, start);
  return { text: new TextDecoder().decode(bytes.subarray(start, end < 0 ? undefined : end)), next: end < 0 ? bytes.length : end + 1 };
};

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
      start: view.getBigUint64(PROC_BSDINFO_START_OFFSET, true) * 1_000_000n + view.getBigUint64(PROC_BSDINFO_START_OFFSET + 8, true),
    };
  } catch {
    return undefined;
  }
}

interface LinuxStat {
  /** Single-letter state, e.g. "R", "S", "T". */
  state: string;
  ppid: number;
  /** Its login session: the pid of the process that made it. */
  sid: number;
  /** When it started, in clock ticks since boot. */
  start: string;
}

function linuxStat(pid: number): LinuxStat | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const close = stat.lastIndexOf(")");
    if (close < 0) return undefined;
    // Field 2 (comm) is wrapped in parens and may contain spaces or parens, so
    // split only after its closing paren: state (3), ppid (4), ...
    const fields = stat.slice(close + 2).split(" ");
    const [state, ppidText] = fields;
    const ppid = Number.parseInt(ppidText ?? "", 10);
    if (!state || !Number.isInteger(ppid)) return undefined;
    return { state, ppid, sid: Number(fields[3]), start: fields[19] ?? "" };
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

/** The processes `pid` started that still run. Empty when they cannot be read. */
export function childPids(pid: number): number[] {
  if (!isValidPid(pid)) return [];
  try {
    if (process.platform === "linux") {
      const tasks = readdirSync(`/proc/${pid}/task`);
      return tasks.flatMap((t) => readFileSync(`/proc/${pid}/task/${t}/children`, "utf8").split(" ").filter(Boolean).map(Number));
    }
    if (process.platform !== "darwin") return [];
    libproc ??= loadLibproc();
    const pids = new Int32Array(4096);
    const bytes = libproc.symbols.proc_listpids(PROC_PPID_ONLY, pid, ptr(pids), pids.byteLength);
    return [...pids.subarray(0, Math.max(0, bytes) / 4)].filter((p) => p > 0);
  } catch {
    return [];
  }
}

/**
 * One process as it is now. `start` differs when its pid was given to another
 * process since. Undefined when it is gone, also as a zombie, or unknown.
 */
export function processFacts(pid: number): { ppid: number; sid: number; start: string } | undefined {
  if (!isValidPid(pid)) return undefined;
  if (process.platform === "linux") {
    const stat = linuxStat(pid);
    return stat && stat.state !== "Z" ? { ppid: stat.ppid, sid: stat.sid, start: stat.start } : undefined;
  }
  if (process.platform !== "darwin") return undefined;
  const info = bsdInfoDarwin(pid);
  if (!info || info.status === SZOMB) return undefined;
  libSystem ??= loadLibSystem();
  return { ppid: info.ppid, sid: libSystem.symbols.getsid(pid), start: String(info.start) };
}

/** All processes of this user. Empty when they cannot be read. */
export function ownPids(): number[] {
  const uid = process.getuid?.();
  if (uid === undefined) return [];
  try {
    if (process.platform === "linux") {
      return readdirSync("/proc").filter((d) => /^\d+$/.test(d) && statSync(`/proc/${d}`, { throwIfNoEntry: false })?.uid === uid).map(Number);
    }
    if (process.platform !== "darwin") return [];
    libproc ??= loadLibproc();
    const pids = new Int32Array(65_536);
    const bytes = libproc.symbols.proc_listpids(PROC_UID_ONLY, uid, ptr(pids), pids.byteLength);
    return [...pids.subarray(0, Math.max(0, bytes) / 4)].filter((p) => p > 0);
  } catch {
    return [];
  }
}

/** The arguments a process was started with; undefined when they cannot be read. */
export function processArgs(pid: number): string[] | undefined {
  if (!isValidPid(pid)) return undefined;
  try {
    if (process.platform === "linux") return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").slice(0, -1);
    if (process.platform !== "darwin") return undefined;
    libSystem ??= loadLibSystem();
    const mib = new Int32Array([CTL_KERN, KERN_PROCARGS2, pid]);
    const buffer = new Uint8Array(ARG_MAX);
    const size = new BigUint64Array([BigInt(buffer.length)]);
    if (libSystem.symbols.sysctl(ptr(mib), mib.length, ptr(buffer), ptr(size), null, 0) !== 0) return undefined;
    // int argc, the program's path, zero bytes, then argc strings (and the environment, not read).
    const bytes = buffer.subarray(0, Number(size[0]));
    const argc = new DataView(bytes.buffer).getInt32(0, true);
    let at = cString(bytes, 4).next;
    while (bytes[at] === 0) at++;
    const args: string[] = [];
    while (args.length < argc && at < bytes.length) {
      const { text, next } = cString(bytes, at);
      args.push(text);
      at = next;
    }
    return args;
  } catch {
    return undefined;
  }
}

/** The file a process writes its standard output to; undefined for a pipe, a terminal or no answer. */
export function stdoutFile(pid: number): string | undefined {
  if (!isValidPid(pid)) return undefined;
  try {
    if (process.platform === "linux") {
      const path = readlinkSync(`/proc/${pid}/fd/1`);
      return path.startsWith("/") ? path : undefined;
    }
    if (process.platform !== "darwin") return undefined;
    libproc ??= loadLibproc();
    const info = new Uint8Array(VNODE_FDINFO_SIZE);
    if (libproc.symbols.proc_pidfdinfo(pid, 1, PROC_PIDFDVNODEPATHINFO, ptr(info), info.length) !== info.length) return undefined;
    return cString(info, VNODE_FDINFO_PATH_OFFSET).text || undefined;
  } catch {
    return undefined;
  }
}
