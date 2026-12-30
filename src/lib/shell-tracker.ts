import { closeSync, openSync, readSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { childPids, processArgs, processFacts, stdoutFile } from "./process-info";
import { exitNote, findTaskFile, taskFile } from "./shell-files";
import { stopState, userStops, type ProvenShell, type StopState } from "./shell-stop";
import { isSessionId } from "./session-id";
import type { ShellInfo, ShellState } from "./shells";
import { subagentMayRun, subagentSince } from "./subagent-calls";

/**
 * INFO: The shells are read from the transcript, as Claude Code 2.1.352 writes it. `call-started`
 * marks a real start but is missing for calls that need no approval. Shells of subagents are in
 * other transcripts and are not listed.
 */

/** INFO: Milliseconds that an ended shell stays in the list. */
export const SHELL_ENDED_MS = 10_000;
/** INFO: Milliseconds during which the end and the result of a shell can still be asked for. */
const REMEMBER_MS = 10 * 60_000;
/**
 * INFO: Milliseconds after a carried command's process is gone in which the transcript may still
 * tell its end.
 */
const TOLD_MS = 3_000;
const FILE_MADE_MS = 2_000;
/**
 * REASON: The limit in milliseconds is stricter before a signal, because a subagent can start the
 * same command within about 100 ms.
 */
const PROVEN_MADE_MS = 500;
const READ_CHUNK = 4 * 1024 * 1024;
const RESULT_MAX_CHARS = 256 * 1024;

const SHELL_TOOLS = new Set(["Bash", "Monitor"]);
const RELEVANT = /"call-started"|"tool_use"|"tool_result"|"derived-from"|<task-notification>/;

interface ShellInput {
  command?: string;
  description?: string;
  timeout_ms?: number;
  run_in_background?: boolean;
}

interface Block {
  type?: string;
  id?: string;
  name?: string;
  input?: ShellInput;
  tool_use_id?: string;
  is_error?: boolean;
  content?: string | ({ text?: string } | null)[];
}

interface ToolAnswer {
  task_id?: string;
  message?: string;
  backgroundTaskId?: string;
  taskId?: string;
  interrupted?: boolean;
  returnCodeInterpretation?: string;
  stdout?: string;
  stderr?: string;
}

/**
 * INFO: Only the fields that are used here. Claude Code writes the transcript, so any field can be
 * missing.
 */
interface TranscriptRecord {
  type?: string;
  timestamp?: string;
  isSidechain?: boolean;
  message?: { content?: string | (Block | null)[] };
  /** INFO: `toolUseId`, `name` and `input` belong to a call-started record. */
  toolUseId?: string;
  name?: string;
  input?: ShellInput;
  /** INFO: A refused or failed call has a text here. */
  toolUseResult?: ToolAnswer | string | null;
  /** INFO: Belongs to a derived-from record, which names the transcript from before a /clear. */
  sessions?: ({ id?: string; via?: string } | null)[];
  /** INFO: Belongs to a queue-operation record. */
  content?: string;
  attachment?: { prompt?: string };
  origin?: { kind?: string };
}

interface Call {
  id: string;
  command: string;
  description?: string;
  background: boolean;
  monitor: boolean;
  timeoutMs?: number;
  /** INFO: The time of the call-started record. */
  startedAt?: number;
  /**
   * INFO: The time of the tool_use record. The record can be written seconds later, but it has the
   * time of the call.
   */
  calledAt?: number;
  taskId?: string;
  /** INFO: The output file, set once it is certain. */
  file?: string;
  /**
   * REASON: The time when an event said that Claude Code ended this Monitor. The command can print
   * the same text, so only its process decides.
   */
  saidEnd?: number;
  /** INFO: Set when a stop by the user had found the process of this call. */
  proven?: true;
  /**
   * INFO: Set for a command from before a /clear, which only a child process of the session can
   * prove to run. `gone` is the time since when that process is missing.
   */
  carried?: { process?: { pid: number; start: string }; gone?: number };
  end?: { state: Exclude<ShellState, "running" | "unknown">; exitCode?: number; at: number; result?: string };
}

/** INFO: The current state from the session's registry entry. */
export interface ShellSession {
  online: boolean;
  /** REASON: The status of a session frozen by SIGSTOP says nothing about its shells. */
  stopped?: boolean;
  status?: string | null;
  pid?: number;
  /** INFO: Milliseconds. Commands from before the start of the session's process are gone. */
  startedAt?: number;
}

/**
 * REASON: A refused call gets a result too, so a result does not prove that a call ran. A known
 * file does, because its process was seen.
 */
const ran = (call: Call) => call.startedAt !== undefined || call.taskId !== undefined || call.file !== undefined || call.proven === true;
const time = (at: unknown) => (typeof at === "string" ? Date.parse(at) || Date.now() : Date.now());
const quote = (command: string) => `'${command.replaceAll("'", `'"'"'`)}'`;

/** INFO: Claude Code starts its shell with one of these two forms of the command. */
const runs = (line: string, command: string) => line.includes(` eval ${quote(command)}`) || line.includes(` eval ${command} < /dev/null`);

/**
 * REASON: The first command of a Claude Code process waits 0.6 s or more for the snapshot of the
 * user's shell, and its file is made 1 ms later. The result is the time of the snapshot when the
 * call waited for it.
 */
function waitedFor(call: Call, line: string): number | undefined {
  const path = /^source (\/\S*\/shell-snapshots\/snapshot-[\w.-]+\.sh) /.exec(line)?.[1];
  const written = path && statSync(path, { throwIfNoEntry: false })?.mtimeMs;
  return written && written > (call.startedAt ?? call.calledAt!) ? written : undefined;
}

/**
 * REASON: The output file is made within about 0.1 s of the call's start. A call without a
 * call-started record can start at any later time, so it has no upper limit.
 */
function madeFor(call: Call, file: string, line: string): boolean {
  const made = statSync(file, { throwIfNoEntry: false })?.birthtimeMs;
  if (!made) return made === 0;
  const after = made - (waitedFor(call, line) ?? call.startedAt ?? call.calledAt!);
  return after > -FILE_MADE_MS && (call.startedAt === undefined || after < FILE_MADE_MS);
}

export class ShellTracker {
  private calls = new Map<string, Call>();
  private offset = 0;
  private pending = Buffer.alloc(0);
  private ino = 0;
  /**
   * REASON: The calls that a stop by the user has not ended yet. They count as running, whatever
   * the transcript says.
   */
  private held = new Map<string, StopState>();
  /**
   * INFO: The ids of ended background tasks, including those whose call is forgotten or unknown.
   */
  private gone = new Set<string>();
  /**
   * REASON: Only the answer to a TaskStop call proves a stop, because a command can print the same
   * text.
   */
  private taskStops = new Set<string>();
  private session?: ShellSession;
  private readonly project: string;
  private readonly sessionId: string;

  constructor(readonly transcriptPath: string) {
    this.project = basename(dirname(transcriptPath));
    this.sessionId = basename(transcriptPath, ".jsonl");
  }

  /**
   * INFO: Only new lines are read. It throws when the transcript cannot be read. Without `session`,
   * no command is carried over a /clear.
   */
  update(session?: ShellSession): void {
    this.session = session;
    const stat = statSync(this.transcriptPath);
    if (stat.ino !== this.ino || stat.size < this.offset) {
      this.calls.clear();
      this.gone.clear();
      this.taskStops.clear();
      this.offset = 0;
      this.pending = Buffer.alloc(0);
      this.ino = stat.ino;
    }
    if (stat.size !== this.offset) this.read(stat.size);
    // REASON: What Claude Code writes about a stop by the user can be late, missing or too early:
    // it says "failed" when the shell is gone, even while a child still runs. So the stop note
    // decides.
    const before = this.held;
    this.held = new Map();
    for (const id of userStops()) {
      const call = this.calls.get(id);
      const stop = call && stopState(id);
      if (stop) call!.proven = true;
      // REASON: Claude Code deletes the output file of a normal command, so its output is kept from
      // its result.
      if (stop?.at) call!.end = { state: "stopped", at: stop.at, result: call!.end?.result };
      else if (stop) this.held.set(id, stop);
    }
    // REASON: The stop did not end the command, so the end that Claude Code reported meanwhile
    // counts from now on.
    for (const id of before.keys()) {
      const end = this.held.has(id) ? undefined : this.calls.get(id)?.end;
      if (end && end.state !== "stopped") end.at = Date.now();
    }
  }

  private read(size: number): void {
    const fd = openSync(this.transcriptPath, "r");
    try {
      while (this.offset < size) {
        const chunk = Buffer.alloc(Math.min(READ_CHUNK, size - this.offset));
        const read = readSync(fd, chunk, 0, chunk.length, this.offset);
        if (read === 0) break;
        this.offset += read;
        const bytes = Buffer.concat([this.pending, chunk.subarray(0, read)]);
        const end = bytes.lastIndexOf(10) + 1;
        this.pending = Buffer.from(bytes.subarray(end));
        for (const line of bytes.toString("utf8", 0, end).split("\n")) this.line(line);
      }
    } finally {
      closeSync(fd);
    }
    const old = Date.now() - REMEMBER_MS;
    for (const call of this.calls.values()) {
      if (!call.end || call.end.at >= old || stopState(call.id)?.left) continue;
      if (call.taskId) this.gone.add(call.taskId);
      this.calls.delete(call.id);
    }
  }

  private line(line: string): void {
    // REASON: The api-request records are large and only repeat messages that were read already.
    if (!RELEVANT.test(line) || line.startsWith('{"type":"api-request')) return;
    let record: TranscriptRecord;
    try {
      record = JSON.parse(line) as TranscriptRecord;
    } catch {
      return;
    }
    if (record.isSidechain) return;
    const at = time(record.timestamp);
    const content = record.message?.content;
    if (record.type === "call-started") this.called(record.toolUseId, record.name, record.input, { startedAt: at });
    else if (record.type === "assistant" && Array.isArray(content)) {
      for (const block of content) if (block?.type === "tool_use") this.called(block.id, block.name, block.input, { calledAt: at });
    } else if (record.type === "user" && Array.isArray(content)) {
      for (const block of content) if (block?.type === "tool_result") this.answered(block, record.toolUseResult, at);
    } else if (record.type === "derived-from" && Array.isArray(record.sessions)) {
      for (const from of record.sessions) if (from?.via === "clear") this.carry(from.id);
    } else if (record.type === "queue-operation") this.notified(record.content, at);
    else if (record.type === "attachment") this.notified(record.attachment?.prompt, at);
    else if (record.type === "user" && (record.origin?.kind ?? "task-notification") === "task-notification") this.notified(content, at);
  }

  /**
   * REASON: Background commands run on after a /clear, but their calls are in the old transcript.
   * It is used only when this same process wrote it.
   */
  private carry(id: unknown): void {
    if (!this.session?.online || typeof id !== "string" || !isSessionId(id) || id === this.sessionId) return;
    const path = join(dirname(this.transcriptPath), `${id}.jsonl`);
    if ((statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0) < (this.session.startedAt ?? 0)) return;
    const before = new ShellTracker(path);
    try {
      before.update(this.session);
    } catch {
      return;
    }
    for (const call of before.calls.values()) {
      if (!call.background || !call.taskId || call.end || !this.isOf(this.session, call)) continue;
      before.fileOf(call);
      this.calls.set(call.id, { ...call, carried: {} });
    }
  }

  /** INFO: The result is undefined when neither a process nor an end can be proven. */
  private carriedRuns(call: Call, sessionPid: number): boolean | undefined {
    const carried = call.carried!;
    if (!carried.process) {
      const taken = [...this.calls.values()].map((c) => c.carried?.process?.pid);
      const pid = this.pidsOf(call, sessionPid).find((p) => !taken.includes(p));
      const start = pid && processFacts(pid)?.start;
      if (!pid || !start) return undefined;
      carried.process = { pid, start };
    }
    if (processFacts(carried.process.pid)?.start === carried.process.start) return true;
    carried.gone ??= Date.now();
    if (Date.now() - carried.gone < TOLD_MS) return true;
    // REASON: No record told the end, but Claude Code may have written the exit code as the last
    // line of the output file.
    const exitCode = exitNote(this.fileOf(call));
    call.end = { state: exitCode === undefined ? "stopped" : exitCode === 0 ? "finished" : "failed", exitCode, at: carried.gone };
    return false;
  }

  private called(id: unknown, name: unknown, input: ShellInput | undefined, when: Pick<Call, "startedAt" | "calledAt">): void {
    if (typeof id === "string" && name === "TaskStop") this.taskStops.add(id);
    if (typeof id !== "string" || !SHELL_TOOLS.has(name as string) || typeof input?.command !== "string") return;
    const known = this.calls.get(id);
    if (known) Object.assign(known, when);
    else {
      this.calls.set(id, {
        id,
        command: input.command,
        ...(typeof input.description === "string" && input.description && { description: input.description }),
        monitor: name === "Monitor",
        ...(typeof input.timeout_ms === "number" && { timeoutMs: input.timeout_ms }),
        background: name === "Monitor" || input.run_in_background === true,
        ...when,
      });
    }
  }

  private answered(block: Block, result: TranscriptRecord["toolUseResult"], at: number): void {
    const answer = typeof result === "object" ? result : undefined;
    const stopped = answer?.task_id;
    if (typeof stopped === "string" && !block.is_error && /stopped/i.test(answer?.message ?? "")) this.endTask(stopped, { state: "stopped", at });
    const text = typeof block.content === "string" ? block.content : (block.content ?? []).map((b) => b?.text ?? "").join("");
    const callId = block.tool_use_id ?? "";
    if (this.taskStops.has(callId)) {
      // INFO: Some records have only this text. "No task found" means that the task had ended
      // before.
      const over = /(?:Successfully stopped task|No task found with ID): ?([\w-]+)/.exec(text)?.[1];
      if (over) this.endTask(over, { state: "stopped", at });
    }
    const call = this.calls.get(callId);
    // REASON: After a stop by the user only the result is taken from here, because update() marks
    // the call as stopped again.
    if (!call || (call.end && !call.proven)) return;
    const taskId = answer?.backgroundTaskId ?? answer?.taskId;
    if (typeof taskId === "string") {
      call.taskId = taskId;
      call.background = true;
      return;
    }
    if (!block.is_error && !answer?.interrupted) {
      // REASON: Claude Code does not give the number of an exit code that is no failure, such as
      // grep finding nothing, so the code stays unknown.
      const exitCode = answer?.returnCodeInterpretation ? undefined : 0;
      const output = typeof answer?.stdout === "string" ? [answer.stdout, answer.stderr].filter(Boolean).join("\n") : text;
      call.end = { state: "finished", exitCode, at, result: output };
    } else {
      const code = /^(?:Error: )?Exit code (\d+)(?:\n|$)/.exec(text);
      // INFO: After an interrupt or a "stop" from the user, Claude Code answers the call like a
      // refused one.
      const byUser = answer?.interrupted || result === "User rejected tool use" || /^The user doesn't want to/.test(text);
      call.end = byUser ? { state: "stopped", at } : { state: "failed", exitCode: code ? Number(code[1]) : undefined, at, result: code ? text.slice(code[0].length) : text };
    }
    if (call.end.result) call.end.result = call.end.result.slice(-RESULT_MAX_CHARS);
  }

  private notified(text: unknown, at: number): void {
    if (typeof text !== "string") return;
    for (const [, note] of text.matchAll(/<task-notification>([\s\S]*?)<\/task-notification>/g)) {
      // REASON: An event is a line that the command itself printed, so it is removed before the
      // status is read.
      const said = note!.replace(/<event>[\s\S]*<\/event>/, "");
      const taskId = /<task-id>(\w+)<\/task-id>/.exec(said)?.[1];
      if (!taskId) continue;
      const status = /<status>(\w+)<\/status>/.exec(said)?.[1];
      const code = /exit code (\d+)\)?<\/summary>/.exec(said)?.[1];
      const exitCode = code === undefined ? undefined : Number(code);
      if (status) this.endTask(taskId, { state: status === "completed" ? "finished" : status === "failed" ? "failed" : "stopped", exitCode, at });
      else if (/(?:<event>|\n)\[?Monitor (?:expired|stopped|timed out)\b/.test(note!)) {
        const monitor = [...this.calls.values()].find((c) => c.monitor && c.taskId === taskId);
        if (monitor) monitor.saidEnd = at;
      }
    }
  }

  private endTask(taskId: string, end: NonNullable<Call["end"]>): void {
    this.gone.add(taskId);
    for (const call of this.calls.values()) if (call.taskId === taskId) call.end ??= end;
  }

  private open(call: Call): boolean {
    return !call.end || this.held.has(call.id);
  }

  /**
   * REASON: A Monitor writes to a pipe and has no output file, so its shell is found by the exact
   * command.
   */
  private monitorPids(command: string, sessionPid: number): number[] {
    return childPids(sessionPid).filter((pid) => processFacts(pid)?.sid === pid && !stdoutFile(pid) && runs(processArgs(pid)?.at(-1) ?? "", command));
  }

  /**
   * REASON: A command that started before the session's process belongs to an earlier process and
   * is gone.
   */
  private isOf(session: ShellSession, call: Call): boolean {
    return session.online && (call.startedAt ?? call.calledAt!) >= (session.startedAt ?? 0);
  }

  private pidsOf(call: Call, sessionPid: number): number[] {
    if (call.monitor) return this.monitorPids(call.command, sessionPid);
    const file = this.fileOf(call);
    return childPids(sessionPid).filter((pid) => processFacts(pid)?.sid === pid && file !== null && stdoutFile(pid) === file);
  }

  /**
   * REASON: A Monitor counts as ended only when an event said so and its process is gone, because
   * its command can print the same text.
   */
  private endMonitors(session: ShellSession): void {
    for (const call of this.calls.values()) {
      if (!call.saidEnd || call.end) continue;
      if (this.isOf(session, call)) {
        if (!session.pid) continue;
        // REASON: Monitors with the same command cannot be told apart. When more were said to end
        // than processes are gone, all of them stay.
        const same = [...this.calls.values()].filter((c) => c.monitor && !c.end && c.command === call.command && this.isOf(session, c));
        const said = same.filter((c) => c.saidEnd).length;
        if (this.monitorPids(call.command, session.pid).length + said > same.length) continue;
      }
      call.end = { state: "stopped", at: call.saidEnd };
    }
  }

  /**
   * INFO: The result is true only when the end is certain. The lists of Monitors keep a task when
   * in doubt.
   */
  taskEnded(taskId: string, session: ShellSession): boolean {
    this.endMonitors(session);
    const call = [...this.calls.values()].find((c) => c.taskId === taskId);
    return call ? !this.open(call) : this.gone.has(taskId);
  }

  /**
   * INFO: These Monitors started before a /clear and are proven to run. The current transcript does
   * not hold them.
   */
  carriedMonitors(session: ShellSession) {
    return [...this.running(session)]
      .filter((call) => call.monitor && call.carried)
      .map((call) => ({ id: call.taskId!, description: call.description, timeoutMs: call.timeoutMs, createdAt: call.calledAt ?? call.startedAt }));
  }

  /**
   * INFO: The list holds running shells, unknown ones and those that ended in the last
   * SHELL_ENDED_MS, in the order of their start.
   */
  shells(session: ShellSession): ShellInfo[] {
    const running = this.running(session);
    const now = Date.now();
    return [...this.calls.values()]
      .filter((call) => running.has(call) || (call.end ? ran(call) && now - call.end.at <= SHELL_ENDED_MS : call.carried && session.online))
      .map((call) => (running.has(call) || call.end ? this.info(call) : { ...this.info(call), state: "unknown" as const }))
      .sort((a, b) => a.startedAt - b.startedAt);
  }

  /**
   * INFO: A shell that ended a while ago is found too. One that was lost with its session counts as
   * stopped.
   */
  shell(id: string, session: ShellSession): { info: ShellInfo; file: string | null; result?: string } | null {
    const call = this.calls.get(id);
    if (!call) return null;
    const running = this.running(session).has(call);
    const lost = !call.end && !running;
    if (!ran(call)) return null;
    if (lost && call.carried && session.online) return { info: { ...this.info(call), state: "unknown" }, file: this.fileOf(call) };
    if (lost) {
      return { info: { ...this.info(call), state: "stopped", endedAt: Date.now(), readable: false }, file: this.fileOf(call) };
    }
    return { info: this.info(call), file: this.fileOf(call), result: call.end?.result };
  }

  /** INFO: `ref` is the id of a tool call or of a background task. */
  idOf(ref: string): string | null {
    if (this.calls.has(ref)) return ref;
    return [...this.calls.values()].find((c) => c.taskId === ref)?.id ?? null;
  }

  /**
   * INFO: Only a background command has the short id of a task; others use the id of their tool
   * call.
   */
  names(id: string): { shortId: string; monitor: boolean } {
    const call = this.calls.get(id);
    return { shortId: call?.taskId ?? id, monitor: call?.monitor ?? false };
  }

  /**
   * REASON: The result is null when the shell is not certain, because it gets a signal. A
   * background shell is proven by its output file, a Monitor only when one call and one process
   * have its command.
   */
  shellOf(id: string, session: ShellSession): ProvenShell | null {
    const call = this.calls.get(id);
    if (!call || !session.pid || !this.running(session).has(call)) return null;
    if (!call.background) return this.normalShell(call, session.pid, session);
    const same = [...this.calls.values()].filter((c) => c.monitor && this.open(c) && c.command === call.command);
    const found = this.pidsOf(call, session.pid).filter(() => !call.monitor || same.length === 1);
    return found.length === 1 ? { pid: found[0]!, file: call.monitor ? null : this.fileOf(call) } : null;
  }

  /**
   * REASON: No record names the file of a normal command, and a subagent's process looks the same.
   * So command, process and file time must match one call only, and no subagent may run the
   * command.
   */
  private normalShell(call: Call, sessionPid: number, session: ShellSession): ProvenShell | null {
    if ([...this.calls.values()].some((c) => c !== call && !c.background && c.command === call.command && this.open(c) && this.isOf(session, c))) return null;
    // INFO: Other shells with the same command are background ones, and their files are known.
    const others = [...this.calls.values()].filter((c) => c.background).map((c) => this.fileOf(c));
    const found = childPids(sessionPid).flatMap((pid) => {
      const line = processArgs(pid)?.at(-1) ?? "";
      const file = runs(line, call.command) ? stdoutFile(pid) : undefined;
      return file && !others.includes(file) ? [{ pid, file, line }] : [];
    });
    if (found.length !== 1) return null;
    const [{ pid, file, line }] = found as [(typeof found)[number]];
    if (processFacts(pid)?.sid !== pid || taskFile(file, this.project) !== file || file !== this.fileOf(call)) return null;
    const made = statSync(file, { throwIfNoEntry: false })?.birthtimeMs;
    const waited = waitedFor(call, line);
    if (!made || Math.abs(made - (waited ?? call.startedAt ?? call.calledAt!)) > PROVEN_MADE_MS) return null;
    // REASON: After a /clear the output file and the older subagents are in the folder of the first
    // session id.
    const ids = new Set([this.sessionId, basename(dirname(dirname(file)))]);
    const folders = [...ids].map((id) => join(dirname(this.transcriptPath), id));
    const since = session.startedAt ?? 0;
    if (waited && subagentSince(folders, since, made)) return null;
    return subagentMayRun(call.command, folders, since) ? null : { pid, file };
  }

  private info(call: Call): ShellInfo {
    const held = this.held.get(call.id);
    const end = held ? undefined : call.end;
    return {
      id: call.id,
      command: call.command,
      ...(call.description && { description: call.description }),
      background: call.background,
      startedAt: call.startedAt ?? call.calledAt!,
      state: end?.state ?? "running",
      ...(end?.exitCode !== undefined && { exitCode: end.exitCode }),
      ...(end && { endedAt: end.at }),
      readable: this.fileOf(call) !== null,
      ...(held && (held.left ? { left: held.left } : { stopping: true as const })),
    };
  }

  private fileOf(call: Call): string | null {
    if (!call.file && call.taskId) call.file = findTaskFile(call.taskId, this.project, this.sessionId) ?? undefined;
    return call.file ? taskFile(call.file, this.project) : null;
  }

  private running(session: ShellSession): Set<Call> {
    const running = new Set<Call>([...this.calls.values()].filter((c) => this.held.has(c.id)));
    if (!session.online) return running;
    this.endMonitors(session);
    for (const call of this.calls.values()) if (call.carried && !call.end && session.pid && this.carriedRuns(call, session.pid)) running.add(call);
    const status = session.stopped ? null : session.status;
    // INFO: A session with status "idle" has no shells. "shell" means idle with background shells.
    if (status === "idle") return running;
    const open = [...this.calls.values()].filter((c) => !c.end && !c.carried && this.isOf(session, c));
    for (const call of open) if (call.background && (call.taskId || call.startedAt)) running.add(call);
    if (status === "shell") return running;
    const normal = open.filter((c) => !c.background);
    for (const call of normal) if (ran(call)) running.add(call);
    if (session.pid && normal.some((c) => !c.file)) this.match(normal, session.pid, running);
    return running;
  }

  /**
   * REASON: A file is matched only when one call and one process have the command and the times
   * fit. A subagent can run the same command, and then nobody can tell whose file it is.
   */
  private match(normal: Call[], pid: number, running: Set<Call>): void {
    const taken = new Set([...this.calls.values()].filter((c) => this.open(c)).map((c) => this.fileOf(c)));
    const shells = childPids(pid).flatMap((child) => {
      const path = stdoutFile(child);
      const file = path ? taskFile(path, this.project) : null;
      return file && !taken.has(file) ? [{ file, line: processArgs(child)?.at(-1) ?? "" }] : [];
    });
    if (shells.length === 0) return;
    for (const command of new Set(normal.filter((c) => !c.file).map((c) => c.command))) {
      const same = normal.filter((c) => c.command === command);
      const started = same.filter((c) => c.startedAt !== undefined);
      const calls = started.length > 0 ? started : same;
      const found = shells.filter(({ line }) => runs(line, command));
      if (calls.length !== 1 || found.length !== 1 || !madeFor(calls[0]!, found[0]!.file, found[0]!.line)) continue;
      calls[0]!.file = found[0]!.file;
      running.add(calls[0]!);
    }
  }
}
