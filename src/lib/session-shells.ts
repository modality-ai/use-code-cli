import { formatElapsed } from "./web/elapsed";
import { oneLine, plural } from "./output/format";
import { OutputReader } from "./shell-files";
import { currentStop, stopShell, UNCERTAIN, UNCERTAIN_NORMAL } from "./shell-stop";
import { ShellTracker, type ShellSession } from "./shell-tracker";
import { leftText, type ShellInfo, type ShellOutputMessage } from "./shells";
import { logShellStop } from "./session-stop-log";
import { processId, readSessionsLive, sessionLabel, transcriptPath, type SessionInfo } from "./sessions";

/**
 * INFO: These functions serve `session --shell-list / --shell-id / --shell-stop`. The web page runs
 * them through aiTool.
 */

type StopAnswer = { stopped: true; info: ShellInfo } | { stopped: false; found: boolean; reason: string };

/** INFO: `log` gets every step, the first one before any signal is sent. */
export async function stopCommand(tracker: ShellTracker, session: ShellSession, id: string, log: (outcome: string) => void): Promise<StopAnswer> {
  const asked = tracker.shell(id, session);
  const refuse = (why: string, found = true): StopAnswer => {
    const reason = why === UNCERTAIN && asked?.info.background === false ? UNCERTAIN_NORMAL : why;
    log(`not stopped: ${reason}`);
    return { stopped: false, found, reason };
  };
  if (!asked) return refuse("Command not found.", false);
  if (asked.info.state === "unknown") return refuse(UNCERTAIN);
  if (asked.info.state !== "running") return refuse("The command has already ended.");
  // REASON: The shell can be gone already when a second request comes, so that request waits for the
  // first one's answer.
  let stop = currentStop(id);
  if (!stop) {
    const shell = tracker.shellOf(id, session);
    if (!shell) return refuse(asked.info.left ? leftText(asked.info.left) : asked.info.stopping ? "It is being stopped already." : UNCERTAIN);
    log(`stopping pid ${shell.pid}`);
    stop = stopShell(id, shell, session.pid!);
  }
  const result = await stop;
  if (!result.stopped) return refuse(result.reason);
  log(result.spared ? `stopped, left alone: ${result.spared.join(", ")}` : "stopped");
  return { stopped: true, info: asked.info };
}

/**
 * REASON: Trackers are kept between calls so that each web request reads only what the transcript
 * gained since the last one. The most recently used tracker is last in the map.
 */
const trackers = new Map<string, ShellTracker>();
const TRACKERS_MAX = 20;

/** INFO: The result is null when the session has no transcript that can be read. */
async function track(s: SessionInfo): Promise<ShellTracker | null> {
  const path = await transcriptPath(s);
  if (!path) return null;
  const tracker = trackers.get(path) ?? new ShellTracker(path);
  trackers.delete(path);
  trackers.set(path, tracker);
  if (trackers.size > TRACKERS_MAX) trackers.delete(trackers.keys().next().value!);
  try {
    tracker.update(s);
  } catch {
    return null;
  }
  return tracker;
}

const running = (tracker: ShellTracker, s: SessionInfo) => tracker.shells(s).filter((shell) => shell.state === "running");

export interface StoppedCommand {
  id: string;
  command: string;
}

/**
 * REASON: Only foreground commands are stopped, because Claude does not wait on
 * background shells. stopCommand refuses a command it cannot identify for
 * certain, so the result can be shorter than the list of running commands.
 */
export async function stopForegroundCommands(s: SessionInfo): Promise<StoppedCommand[]> {
  const tracker = s.online ? await track(s) : null;
  if (!tracker) return [];
  const name = sessionLabel(s);
  const stop = async ({ id, command }: ShellInfo): Promise<StoppedCommand[]> => {
    const log = (outcome: string) => logShellStop({ route: "send-hold --stop", asked: name, session: name, pid: s.pid, shell: id, outcome });
    const answer = await stopCommand(tracker, s, id, log);
    return answer.stopped ? [{ id, command }] : [];
  };
  // REASON: One stop can take seconds, so all run at once. A stop that throws is left out, so that the
  // commands that did end are still reported.
  const stops = await Promise.allSettled(running(tracker, s).filter((shell) => !shell.background).map(stop));
  return stops.flatMap((result) => (result.status === "fulfilled" ? result.value : []));
}

/** INFO: The result is null when the number of running shells is not known. */
export async function countShells(s: SessionInfo): Promise<number | null> {
  const tracker = s.online ? await track(s) : null;
  return tracker && running(tracker, s).length;
}

/** INFO: The number of output lines that `--shell-id` prints. */
const LAST_LINES = 100;

/** INFO: The text matches what the web page shows after the user presses Stop. */
const stopNews = (shell: ShellInfo) => (shell.stopping ? "being stopped" : shell.left ? leftText(shell.left) : undefined);
const kind = (shell: ShellInfo) => (shell.background ? "background" : "normal");
const ran = (shell: ShellInfo) => formatElapsed(((shell.endedAt ?? Date.now()) - shell.startedAt) / 1000);

/**
 * INFO: `data.ended` holds the shells that ended a moment ago or whose state is unknown. It is for the
 * web page; the text lists only running shells.
 */
export async function listShells(s: SessionInfo) {
  const name = sessionLabel(s);
  const tracker = await track(s);
  if (!tracker && s.online) return { success: false, message: `The transcript of session ${name} cannot be read, so its shells are not known.` };
  const all = tracker?.shells(s).map((shell) => ({ ...shell, ...tracker.names(shell.id) })) ?? [];
  const shells = all.filter((shell) => shell.state === "running");
  const data = { shells, ended: all.filter((shell) => shell.state !== "running") };
  if (shells.length === 0) return { success: true, message: s.online ? `No shell is running in ${name}.` : `Session ${name} is offline: no shells.`, data };
  const rows = shells.map((shell) => [shell.shortId, ran(shell), kind(shell), (shell.monitor ? "Monitor: " : "") + oneLine(shell.command, 100) + (stopNews(shell) ? ` · ${stopNews(shell)}` : "")]);
  const widths = [0, 1, 2].map((i) => Math.max(...rows.map((r) => r[i]!.length)));
  const lines = [
    `${plural(shells.length, "shell")} running in ${name}`,
    ...rows.map((r) => r.map((cell, i) => (i < 3 ? cell.padEnd(widths[i]!) : cell)).join("  ")),
    "",
    `Output: use-code-cli session ${name} --shell-id <id>`,
    `Stop one: use-code-cli session ${name} --shell-stop <id>`,
  ];
  return { success: true, message: lines.join("\n"), data };
}

const unknown = (s: SessionInfo, ref: string) => ({
  success: false,
  message: `Session ${sessionLabel(s)} has no shell "${ref}". Try: use-code-cli session ${sessionLabel(s)} --shell-list`,
});

export async function showShell(s: SessionInfo, ref: string) {
  const tracker = await track(s);
  // REASON: Calling shells() makes the tracker find the output file of a normal command that runs now.
  tracker?.shells(s);
  const id = tracker?.idOf(ref);
  const shell = id ? tracker!.shell(id, s) : null;
  if (!shell) return unknown(s, ref);

  const reader = shell.file ? new OutputReader(shell.file) : null;
  const read = reader?.read();
  reader?.close();
  const text = read?.text ?? shell.result;
  const all = (text ?? "").trimEnd().split("\n");
  const cut = (read?.cut ?? false) || all.length > LAST_LINES;
  const output = all.slice(-LAST_LINES).join("\n");

  const { info } = shell;
  const { shortId } = tracker!.names(info.id);
  // INFO: A lost shell went away with its session, so nobody knows when it ended.
  const lost = info.state === "unknown" || (info.state === "stopped" && !info.readable && shell.result === undefined);
  const facts = [info.state, info.exitCode !== undefined && `exit ${info.exitCode}`, !lost && ran(info), kind(info), shortId, stopNews(info)].filter(Boolean);
  const lines = [
    ...(info.description ? [info.description] : []),
    `$ ${info.command}`,
    facts.join(" · "),
    "",
    ...(text === undefined
      ? ["The output cannot be read."]
      : output === ""
        ? ["No output" + (info.state === "running" ? " yet." : ".")]
        : [cut ? `--- output (last ${plural(Math.min(all.length, LAST_LINES), "line")}, earlier output left out) ---` : "--- output ---", output]),
  ];
  return { success: true, message: lines.join("\n"), data: { ...info, shortId, output: text === undefined ? null : output, cut } };
}

/**
 * REASON: A shell's process appears a moment after its call, so its output file is looked for this
 * many times.
 */
const FIND_FILE_LOOKS = 4;
/** INFO: Milliseconds between two looks for new output in a terminal. */
const LOOK_MS = 250;

/** INFO: Each look returns only what is new. After `over` is true, nothing more comes. */
export class ShellFollow {
  private reader: OutputReader | null = null;
  private looks = 0;
  over = false;

  constructor(private tracker: ShellTracker, private readonly id: string, private readonly session: () => Promise<SessionInfo | { online: false }>) {}

  async look(): Promise<ShellOutputMessage[]> {
    const session = await this.session();
    if (this.over) return [];
    // REASON: After a /clear the end of the command is written to the new transcript.
    const now = "sessionId" in session && !this.tracker.transcriptPath.endsWith(`${session.sessionId}.jsonl`) ? await track(session) : null;
    if (now?.shell(this.id, session)) this.tracker = now;
    if (this.over) return [];
    this.tracker.update(session);
    const shell = this.tracker.shell(this.id, session);
    if (!shell) return [];
    const messages: ShellOutputMessage[] = [];
    if (!this.reader && shell.file) this.reader = new OutputReader(shell.file);
    // REASON: The output is read after the state, so that nothing written before the end is missed.
    const output = this.reader?.read();
    if (output) {
      const { back, ...rest } = output;
      if (rest.text || back || rest.reset) messages.push({ type: "output", ...rest, ...(back > 0 && { back }) });
    }
    const readable = this.reader?.open ?? false;
    if (!readable) this.reader = null;
    if (shell.info.state !== "running") {
      messages.push({ type: "end", shell: shell.info, ...(!readable && shell.result !== undefined && { result: shell.result }) });
      this.close();
    } else if (!readable && ++this.looks >= FIND_FILE_LOOKS) {
      messages.push({ type: "unreadable" });
      this.close();
    }
    return messages;
  }

  close(): void {
    this.over = true;
    this.reader?.close();
    this.reader = null;
  }
}

/**
 * INFO: With mode "raw" or "jsonl" the output is printed until the command ends. With "none" the
 * caller gets `data.follow` and calls look() itself.
 */
export async function followShell(s: SessionInfo, ref: string, mode: "none" | "raw" | "jsonl") {
  const tracker = await track(s);
  tracker?.shells(s);
  const id = tracker?.idOf(ref);
  if (!id || !tracker!.shell(id, s)) return unknown(s, ref);
  // REASON: The session is matched by process because /clear gives it another id while its shells run
  // on.
  const started = s.online ? processId(s) : undefined;
  const now = async () => (started && (await readSessionsLive()).find((o) => o.online && processId(o) === started)) || { online: false as const };
  const follow = new ShellFollow(tracker!, id, now);
  if (mode === "none") return { success: true, message: "started", data: { follow } };
  try {
    while (!follow.over) {
      for (const message of await follow.look()) process.stdout.write(mode === "jsonl" ? JSON.stringify(message) + "\n" : asText(message));
      if (!follow.over) await Bun.sleep(LOOK_MS);
    }
  } finally {
    follow.close();
  }
  return undefined;
}

function asText(message: ShellOutputMessage): string {
  if (message.type === "unreadable") return "The output cannot be read.\n";
  if (message.type === "output") {
    // REASON: A progress bar writes over its own line. A terminal can show that, but in a file each
    // version gets its own line.
    const again = message.back ? (process.stdout.isTTY ? "\r\x1b[K" : "\n") : "";
    return (message.cut ? "--- earlier output left out ---\n" : "") + again + message.text;
  }
  const { state, exitCode } = message.shell;
  return `${message.result ?? ""}\n--- ${state}${exitCode === undefined ? "" : ` · exit ${exitCode}`} ---\n`;
}

/** INFO: Failures carry `data.found` and `data.reason`, because the web page words them itself. */
export async function stopOne(s: SessionInfo, ref: string) {
  const name = sessionLabel(s);
  const log = (outcome: string, shell = ref) => logShellStop({ asked: name, session: name, pid: s.online ? s.pid : undefined, shell, outcome });
  if (!s.online) {
    const reason = "The command has already ended.";
    log(`not stopped: ${reason}`);
    return { success: false, message: `Session ${name} is offline; none of its commands runs any more.`, data: { found: true, reason } };
  }
  const tracker = await track(s);
  const id = tracker?.idOf(ref);
  const missing = { ...unknown(s, ref), data: { found: false, reason: "Command not found." } };
  if (!id) {
    log(`not stopped: ${missing.data.reason}`);
    return missing;
  }
  const answer = await stopCommand(tracker!, s, id, (outcome) => log(outcome, id));
  if (!answer.stopped) {
    if (!answer.found) return missing;
    const hint = answer.reason === UNCERTAIN_NORMAL ? ` From here: use-code-cli send-hold ${name} --stop (it also discards the messages held for the session)` : "";
    return { success: false, message: `Not stopped: ${answer.reason}${hint}`, data: { found: true, reason: answer.reason } };
  }
  const { shortId } = tracker!.names(id);
  return {
    success: true,
    message: [
      `Stopped: ${oneLine(answer.info.command, 100)} (${shortId}). The session keeps running.`,
      `Claude is told that it failed, ${answer.info.background ? "may answer" : "goes on with its turn"}, and may start it again.`,
    ].join("\n"),
    data: { id, shortId, stopped: true },
  };
}
