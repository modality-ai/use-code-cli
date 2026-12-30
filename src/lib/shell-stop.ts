import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ownPids, processFacts, stdoutFile } from "./process-info";
import { leftText } from "./shells";
import { useCodeCliDir } from "./state-paths";

/**
 * REASON: The command runs in another process group than its shell (Claude Code 2.1.352), so a
 * group signal misses it. Its processes are found by descent, login session and output file. A
 * daemon that left all three is not found.
 */

/**
 * INFO: Milliseconds that a command gets to end by itself, for example to save its work or close
 * its port.
 */
const TERM_MS = 5_000;
/** INFO: Milliseconds during which SIGKILL is sent after that. */
const KILL_MS = 2_000;
const LOOK_MS = 100;
const REMEMBER_MS = 10 * 60_000;

/**
 * INFO: `at` is the time when all processes were gone. `left` is the number that still run after a
 * stop that is over. Without both, the stop is still at work.
 */
export type StopState = { at: number; left?: undefined } | { left: number; at?: undefined } | { at?: undefined; left?: undefined };

/**
 * REASON: The notes are on the disk because the terminal and the web server are two processes and
 * must agree. `left` holds pids with their start times. `survived` means that the command's own
 * shell is still running.
 */
interface StopNote { at?: number; left?: [number, string][]; survived?: boolean }
const stopsDir = () => join(useCodeCliDir(), "shell-stops");
const FILE_NAME = /^[\w-]+$/;
/**
 * REASON: A note that is unfinished after this many milliseconds belongs to a stop that was itself
 * ended, for example by Ctrl+C.
 */
const WORK_MAX_MS = TERM_MS + KILL_MS + 3_000;

/** INFO: The result holds the tool call ids of the commands that were asked to stop. */
export function userStops(): string[] {
  try {
    return readdirSync(stopsDir()).filter((name) => FILE_NAME.test(name));
  } catch {
    return [];
  }
}

const readNote = (path: string): StopNote => JSON.parse(readFileSync(path, "utf8"));
const alive = ({ left = [] }: StopNote) => left.filter(([pid, start]) => processFacts(pid)?.start === start).length;

export function stopState(id: string): StopState | undefined {
  if (!FILE_NAME.test(id)) return undefined;
  try {
    const path = join(stopsDir(), id);
    const note = readNote(path);
    const { at, left, survived } = note;
    if (at) return { at };
    if (!left) return Date.now() - statSync(path).mtimeMs < WORK_MAX_MS ? {} : undefined;
    const still = alive(note);
    if (still > 0) return { left: still };
    // REASON: When the command's own shell survived the stop, its later end is not the work of the
    // stop, so the note is removed.
    if (survived) {
      rmSync(path, { force: true });
      return undefined;
    }
    const now = Date.now();
    noteStop(id, { at: now });
    return { at: now };
  } catch {
    return undefined;
  }
}

/**
 * REASON: This only reads. stopState writes notes, and noteStop would then call itself for every
 * other note.
 */
function isOver(path: string): boolean {
  try {
    return alive(readNote(path)) === 0;
  } catch {
    return true;
  }
}

/**
 * REASON: This never throws, because a missing note only means that the command is not shown as
 * stopped.
 */
function noteStop(id: string, note: StopNote): void {
  if (!FILE_NAME.test(id)) return;
  const dir = stopsDir();
  try {
    mkdirSync(dir, { recursive: true });
    const old = Date.now() - REMEMBER_MS;
    for (const name of readdirSync(dir)) {
      if ((statSync(join(dir, name), { throwIfNoEntry: false })?.mtimeMs ?? old) < old && name !== id && isOver(join(dir, name))) rmSync(join(dir, name), { force: true });
    }
    // REASON: The rename keeps a reader from seeing half a note. The dot in the name hides the
    // temporary file from userStops.
    const temp = join(dir, `.${id}.${process.pid}`);
    writeFileSync(temp, JSON.stringify(note));
    renameSync(temp, join(dir, id));
  } catch { /* REASON: A failed note must not fail the stop. */ }
}

/**
 * INFO: `spared` holds pids that joined the command later but are the session, this process or one
 * of their parents.
 */
export type ShellStop = { stopped: true; spared?: number[] } | { stopped: false; reason: string };

export const UNCERTAIN = "This command could not be identified for certain, so it was not stopped. Ask Claude in this session to stop it.";

/**
 * REASON: A normal command has its own text because Claude waits for it and cannot be asked to stop
 * it.
 */
export const UNCERTAIN_NORMAL = "This command could not be identified for certain, so it was not stopped. Interrupt on the session page ends the command and the turn only if the session runs in a use-code-cli terminal; otherwise the turn stops after the command has finished.";

/**
 * INFO: The stops that run now, by tool call id. A second request for a command gets the answer of
 * the first.
 */
const current = new Map<string, Promise<ShellStop>>();
export const currentStop = (id: string) => current.get(id);

/** REASON: All signals are sent through this table, so that tests can replace it. */
interface ProcessTable {
  self: number;
  ownPids: () => number[];
  facts: (pid: number) => { ppid: number; sid: number; start: string } | undefined;
  stdout: (pid: number) => string | undefined;
  kill: (pid: number, signal: NodeJS.Signals) => void;
}
const REAL: ProcessTable = { self: process.pid, ownPids, facts: processFacts, stdout: stdoutFile, kill: (pid, signal) => void process.kill(pid, signal) };

/**
 * INFO: `file` is the output file of the command; it is null for a Monitor, which writes to a pipe.
 */
export interface ProvenShell {
  pid: number;
  file: string | null;
}

interface Options {
  termMs?: number;
  killMs?: number;
  table?: ProcessTable;
}

export function stopShell(id: string, shell: ProvenShell, sessionPid: number, options: Options = {}): Promise<ShellStop> {
  const running = current.get(id) ?? stop(id, shell, sessionPid, options).finally(() => current.delete(id));
  current.set(id, running);
  return running;
}

async function stop(id: string, { pid: shell, file }: ProvenShell, sessionPid: number, { termMs = TERM_MS, killMs = KILL_MS, table = REAL }: Options): Promise<ShellStop> {
  const shellStart = table.facts(shell)?.start;
  if (!shellStart) return { stopped: false, reason: "The command has already ended." };
  // REASON: After "exec >/dev/null" the shell writes to another path. Many unrelated processes
  // write there, so it must not be used to find the command's processes.
  if (file && table.stdout(shell) !== file) return { stopped: false, reason: UNCERTAIN };

  // REASON: The session, this process and all their parents must never get a signal.
  const kept = new Set([0, 1]);
  for (const from of [sessionPid, table.self]) for (let pid = from; pid > 1 && !kept.has(pid); pid = table.facts(pid)?.ppid ?? 0) kept.add(pid);

  /**
   * INFO: The processes that were proven to belong to the command, by pid, with their start times.
   */
  const seen = new Map([[shell, shellStart]]);
  /** INFO: The result holds the processes of the command that are not in `seen` yet. */
  const more = (): [number, string][] => {
    const facts = new Map(table.ownPids().flatMap((pid) => {
      const f = table.facts(pid);
      return f ? [[pid, f] as const] : [];
    }));
    // REASON: The start time is compared too, because the system can give the pid to another
    // process.
    const proven = (pid: number) => facts.has(pid) && facts.get(pid)!.start === seen.get(pid);
    // REASON: A login session id is not reused while one of its processes lives, so one proven
    // process makes the id reliable.
    const session = [...seen.keys()].some((pid) => proven(pid) && facts.get(pid)!.sid === shell);
    const under = (pid: number): boolean => {
      for (let at = pid, n = 0; at > 1 && n < 100; at = facts.get(at)?.ppid ?? 0, n++) if (proven(at)) return true;
      return false;
    };
    return [...facts]
      .filter(([pid, f]) => !seen.has(pid) && ((session && f.sid === shell) || under(pid) || (file && table.stdout(pid) === file)))
      .map(([pid, f]) => [pid, f.start]);
  };

  for (const [pid, at] of more()) seen.set(pid, at);
  if (seen.has(table.self)) return { stopped: false, reason: "This command runs use-code-cli itself." };
  if ([...seen.keys()].some((pid) => kept.has(pid))) return { stopped: false, reason: UNCERTAIN };

  noteStop(id, {});

  const spared = new Set<number>();
  const left = () => [...seen].filter(([pid, start]) => table.facts(pid)?.start === start).map(([pid]) => pid);
  const send = (signal: NodeJS.Signals, pids: number[]) => {
    for (const pid of pids) {
      // REASON: The start time is checked before every signal, because the pid can belong to
      // another process by now.
      if (kept.has(pid) || table.facts(pid)?.start !== seen.get(pid)) continue;
      try {
        table.kill(pid, signal);
      } catch { /* REASON: The process can end just before the signal. */ }
    }
  };
  // REASON: The shell gets the signal first, because it would otherwise start the next part of the
  // command.
  send("SIGTERM", left());
  const start = Date.now();
  for (;;) {
    await Bun.sleep(LOOK_MS);
    // REASON: The command can start new processes during the stop, as a server does that keeps its
    // child alive.
    const later = more();
    for (const [pid, at] of later) {
      if (kept.has(pid)) spared.add(pid);
      else seen.set(pid, at);
    }
    send("SIGTERM", later.map(([pid]) => pid));
    const pids = left();
    if (pids.length === 0) {
      noteStop(id, { at: Date.now() });
      return { stopped: true, ...(spared.size > 0 && { spared: [...spared] }) };
    }
    const waited = Date.now() - start;
    if (waited > termMs + killMs) {
      noteStop(id, { left: pids.map((pid) => [pid, seen.get(pid)!]), survived: pids.includes(shell) });
      return { stopped: false, reason: leftText(pids.length) };
    }
    if (waited > termMs) send("SIGKILL", pids);
  }
}
