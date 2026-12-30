import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { createConnection } from "node:net";
import { readdir, readFile } from "node:fs/promises";
import { parentPid } from "./process-info";
import { getControlTarget, listJobs, readJobScreen, sendJobInput } from "./pty";
import {
  readSessionsLive,
  readTranscriptModel,
  sessionsDir,
  sessionLabel,
} from "./sessions";

export interface LiveSession {
  pid: number;
  sessionId: string;
  name?: string;
  /** INFO: The last Counter hero deployed in the session, such as "SARAH"; null when it is not known. */
  hero?: string | null;
  /** INFO: "busy", "waiting" or "idle" while the session is running. */
  status?: string;
  /** INFO: Set only when `status` is "waiting". */
  waitingFor?: string;
  cwd: string;
  messagingSocketPath?: string;
  /** INFO: True when the process is frozen by SIGSTOP. Such a session is reported as idle. */
  stopped?: boolean;
  procStart?: string;
  startedAt?: number;
  /** INFO: The features that the messaging socket of the session advertises in its session file. */
  peerFeatures?: string[];
  peerProtocol?: number;
}

export interface SenderIdentity {
  /** INFO: The path of the sender's messaging socket. Its `uds:` address becomes `from`. */
  socketPath?: string;
  /** INFO: Sent as the `from-session` attribute of the envelope. */
  sessionId?: string;
  /** INFO: Sent as the `from-name` attribute of the envelope. */
  name?: string;
}

/** INFO: The chain is short in practice. */
const MAX_ANCESTOR_DEPTH = 16;

/**
 * REASON: All ancestors are collected, nearest first, because a `!` command runs through a shell, so
 * process.ppid can be that shell and not the session that launched this CLI.
 */
export function ancestorPids(): Set<number> {
  const pids = new Set<number>();
  let pid = process.ppid;
  while (pid > 1 && !pids.has(pid) && pids.size < MAX_ANCESTOR_DEPTH) {
    pids.add(pid);
    const parent = parentPid(pid);
    if (parent === undefined || parent === pid) break;
    pid = parent;
  }
  return pids;
}

export async function liveSessions(): Promise<LiveSession[]> {
  return (await readSessionsLive()).filter((s) => s.online);
}

/**
 * INFO: The result is undefined when no ancestor is a Claude session, as in a plain shell, in CI or in
 * a test.
 */
export async function currentSession(
  sessions?: LiveSession[],
): Promise<LiveSession | undefined> {
  const ancestors = ancestorPids();
  const list = sessions ?? (await liveSessions());
  for (const pid of ancestors) {
    const match = list.find((s) => s.pid === pid);
    if (match) return match;
  }
  return undefined;
}

/** INFO: The token is stored in ~/.claude/sessions/<pid>.<hash>.key. */
async function peerToken(pid: number): Promise<string | undefined> {
  let files: string[];
  try {
    files = await readdir(sessionsDir());
  } catch {
    // REASON: The folder is missing on a first run or with an isolated HOME, and then no token exists.
    return undefined;
  }
  for (const f of files.filter((name) => name.startsWith(`${pid}.`) && name.endsWith(".key"))) {
    try {
      const k = JSON.parse(await readFile(join(sessionsDir(), f), "utf8"));
      if (typeof k.peerToken === "string") return k.peerToken;
    } catch {
      // REASON: An unreadable key file is skipped because another file can hold the token.
    }
  }
  return undefined;
}

/**
 * REASON: This is an absolute deadline in milliseconds, because an idle timeout would never fire
 * against a peer that streams without a pause.
 */
const DELIVER_TIMEOUT_MS = 5000;

/**
 * REASON: The promise resolves once the kernel has accepted every byte, so the sender does not wait
 * for a peer that reads slowly or never closes.
 */
function writeLine(sock: string, payload: string, timeoutMs: number = DELIVER_TIMEOUT_MS): Promise<void> {
  return new Promise((resolve, reject) => {
    const c = createConnection({ path: sock });
    let settled = false;
    const settle = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      try { c.destroy(); } catch { /* REASON: The socket can be closed already. */ }
      if (err) reject(err); else resolve();
    };
    const deadline = setTimeout(
      () => settle(new Error(`Timed out sending to ${sock} after ${timeoutMs}ms`)),
      timeoutMs,
    );
    c.on("error", (e) => settle(e));
    c.on("connect", () => {
      // REASON: The write callback fires when the socket buffer holds the whole payload, so the peer
      // can still read all of it after the destroy.
      c.write(payload, (err) => {
        if (err) settle(err);
        else settle();
      });
    });
  });
}

/**
 * INFO: This is the request that the SDK's interrupt() sends. It stops the running turn and leaves the
 * process, the session and the queued prompts alive.
 */
export function interruptFrame(requestId: string = randomUUID(), reason = "user-cancel"): string {
  return JSON.stringify({
    type: "control_request",
    request_id: requestId,
    request: { subtype: "interrupt", reason },
  });
}

/**
 * INFO: In the set_model schema of CLI 2.1.332, an omitted model, null or "default" resets the session
 * to its default model.
 */
export const DEFAULT_MODEL_KEYWORD = "default";

/** INFO: A reset sends no `model` key, which the CLI treats the same as "default". */
export function modelFrame(requestId: string = randomUUID(), model?: string | null): string {
  const named = typeof model === "string" ? model.trim() : "";
  const reset = named === "" || named.toLowerCase() === DEFAULT_MODEL_KEYWORD;
  return JSON.stringify({
    type: "control_request",
    request_id: requestId,
    request: { subtype: "set_model", ...(reset ? {} : { model: named }) },
  });
}

/** INFO: The shape of the `response` object in a control_response, as CLI 2.1.332 defines it. */
interface ControlResponse {
  subtype: "success" | "error";
  request_id: string;
  /** INFO: Its shape depends on the request; for set_model it is { model }. */
  response?: Record<string, unknown>;
  /** INFO: Set only on an error. */
  error?: string;
  /** REASON: The CLI can add new codes, so an unknown value is kept as it is. */
  error_code?: string;
  /** INFO: Set only for set_model: the model that the next turn uses. */
  model?: string;
}

/** INFO: The result is undefined when the line is not the answer to `requestId`. */
function matchControlResponse(line: string, requestId: string): ControlResponse | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    // REASON: Other traffic on the socket is not an answer.
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const frame = parsed as { type?: unknown; response?: unknown };
  if (frame.type !== "control_response" || typeof frame.response !== "object" || frame.response === null) return undefined;
  const body = frame.response as Record<string, unknown>;
  if (body.request_id !== requestId) return undefined;
  const subtype = body.subtype === "error" ? "error" : body.subtype === "success" ? "success" : undefined;
  // REASON: An answer with an unreadable subtype counts as an error, so that it is never taken for a
  // success.
  if (subtype === undefined) {
    return { subtype: "error", request_id: requestId, error: `Unreadable control_response subtype: ${JSON.stringify(body.subtype)}` };
  }
  return {
    subtype,
    request_id: requestId,
    response: typeof body.response === "object" && body.response !== null ? (body.response as Record<string, unknown>) : undefined,
    error: typeof body.error === "string" ? body.error : undefined,
    error_code: typeof body.error_code === "string" ? body.error_code : undefined,
    model: typeof body.model === "string" ? body.model : undefined,
  };
}

/** INFO: All values are milliseconds. */
interface ControlTiming {
  deadlineMs?: number;
  idleMs?: number;
  settleMs?: number;
}

/**
 * REASON: The frame goes out only after the queued bytes have drained, so that a full receive buffer
 * cannot block it. With `awaitRequestId` a missing answer rejects; without it nothing is awaited.
 */
async function controlExchange(
  s: LiveSession,
  frame: string,
  opts: ControlTiming & {
    awaitRequestId?: string;
    kill?: (pid: number, signal: NodeJS.Signals) => void;
  } = {},
): Promise<ControlResponse | undefined> {
  const kill = opts.kill ?? ((pid, signal) => process.kill(pid, signal));
  const awaitRequestId = opts.awaitRequestId;
  const deadlineMs = opts.deadlineMs ?? (awaitRequestId === undefined ? 900 : DELIVER_TIMEOUT_MS);
  const idleMs = opts.idleMs ?? 700;
  const settleMs = opts.settleMs ?? 150;
  if (s.stopped) {
    try { kill(s.pid, "SIGCONT"); } catch { /* REASON: A failed SIGCONT must not block the delivery. */ }
  }
  if (!s.messagingSocketPath) throw new Error(`Session ${s.pid} has no messaging socket.`);
  const token = await peerToken(s.pid);
  if (!token) throw new Error(`No peer token found for pid ${s.pid}.`);
  const payload = frame + "\n";

  return await new Promise<ControlResponse | undefined>((resolve, reject) => {
    const c = createConnection({ path: s.messagingSocketPath! });
    let sent = false;
    let settled = false;
    let answer: ControlResponse | undefined;
    let buffered = "";
    const settle = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      try { c.destroy(); } catch { /* REASON: The socket can be closed already. */ }
      if (err) reject(err);
      else if (awaitRequestId !== undefined && answer === undefined) {
        reject(new Error(
          `No control_response for request ${awaitRequestId} from pid ${s.pid} within ${deadlineMs}ms. ` +
          `This build's messaging socket may not serve control_request frames (peerFeatures: ${(s.peerFeatures ?? []).join(", ") || "none"}).`,
        ));
      } else resolve(answer);
    };
    const deadline = setTimeout(() => settle(), deadlineMs);
    const writeFrame = () => {
      if (sent) return;
      sent = true;
      try { c.write(payload); } catch { /* REASON: The socket can be closed already. */ }
    };
    c.setTimeout(idleMs, () => {
      const first = !sent;
      writeFrame();
      // REASON: Without an awaited answer the socket closes soon after the write. With one it stays
      // open until the answer or the deadline.
      if (first && awaitRequestId === undefined) setTimeout(() => settle(), settleMs);
    });
    c.on("error", (e) => settle(e));
    c.on("data", (chunk) => {
      if (awaitRequestId === undefined) return;
      buffered += chunk.toString();
      for (;;) {
        const nl = buffered.indexOf("\n");
        if (nl < 0) break;
        const line = buffered.slice(0, nl);
        buffered = buffered.slice(nl + 1);
        const match = matchControlResponse(line, awaitRequestId);
        if (match) {
          answer = match;
          settle();
          return;
        }
      }
    });
    c.on("connect", () => {
      c.write(JSON.stringify({ type: "auth", token }) + "\n");
    });
    c.on("close", () => settle());
  });
}

/**
 * REASON: This is best effort: the messaging socket of CLI 2.1.332 ignores control_request frames,
 * while the SDK, IDE and Remote Control transports serve them. No answer is read; the id is for the
 * caller.
 */
export async function interrupt(
  s: LiveSession,
  reason?: string,
  deps?: { kill?: (pid: number, signal: NodeJS.Signals) => void; deadlineMs?: number; idleMs?: number; settleMs?: number },
): Promise<string> {
  const requestId = randomUUID();
  await controlExchange(s, interruptFrame(requestId, reason), { ...deps });
  return requestId;
}

/**
 * INFO: Escape is the interrupt key of Claude Code. Two in a row open the selector for an earlier
 * message.
 */
const ESCAPE_KEY = "\x1b";

/**
 * INFO: A session launched by use-code-cli runs in a pty job that has the same pid. A job whose id
 * embeds another pid is a wrapper shell, not the session.
 */
async function terminalJobId(
  pid: number,
  deps: { listJobs?: typeof listJobs } = {},
): Promise<string | undefined> {
  const jobs = await (deps.listJobs ?? listJobs)();
  return jobs.find((j) => j.live && j.pid === pid && j.controlPath)?.jobId;
}

/** INFO: The first line of the stop message, so that the transcript says why the turn ended. */
export const STOP_MARKER = "Interrupted by the user.";

/**
 * REASON: The text is an instruction because a real session that got only the marker went on with the
 * aborted work. Told to confirm and wait, it stopped with one short line.
 */
export const STOP_INSTRUCTION =
  `${STOP_MARKER} STOP: the user stopped this turn. Do not continue the previous work. ` +
  `Reply with one short line confirming you stopped, then wait for the next instruction.`;

export type StopTurnOutcome =
  /**
   * INFO: Escape was sent to the terminal. `confirmed` is false when the session's state could not be
   * read.
   */
  | { stopped: true; via: "terminal"; jobId: string; confirmed: boolean }
  /**
   * INFO: A "now" message aborted the running step. Finished tool calls and the partial text are kept,
   * and a running tool finishes first.
   */
  | { stopped: true; via: "now"; msgId: string; confirmed: boolean }
  /** INFO: A control_request on the messaging socket stopped the turn. */
  | { stopped: true; via: "interrupt"; requestId: string }
  /**
   * REASON: The process stays frozen because no soft stop reached it, and an agent that cannot be
   * stopped is worse than a frozen one. Delivering the next message wakes it.
   */
  | { stopped: true; via: "sigstop"; reason: string }
  /** INFO: `idle` is set when no turn was running. Without it, nothing could stop the turn. */
  | { stopped: false; via: "none"; reason: string; idle?: true };

export interface StopTurnDeps {
  listJobs?: typeof listJobs;
  getControlTarget?: typeof getControlTarget;
  sendJobInput?: typeof sendJobInput;
  interrupt?: (s: LiveSession, reason?: string) => Promise<string>;
  deliverNow?: (s: LiveSession, message: string) => Promise<string>;
  /** INFO: True: the session is idle. False: it is still busy. Undefined: its state cannot be read. */
  confirmStop?: (s: LiveSession) => Promise<boolean | undefined>;
  kill?: (pid: number, signal: NodeJS.Signals) => void;
  readScreen?: (controlPath: string) => Promise<string | null>;
  sleep?: (ms: number) => Promise<void>;
  /** INFO: The default reads the live sessions again. */
  refresh?: (s: LiveSession) => Promise<LiveSession | undefined>;
  /** REASON: Ends the foreground commands. It is passed in so that this module does not depend on shells. */
  stopForeground?: () => Promise<void>;
}

/** INFO: Milliseconds. A stop that shows no effect within this time is reported as unconfirmed. */
const CONFIRM_TIMEOUT_MS = 3_000;
const CONFIRM_POLL_MS = 250;

/**
 * INFO: The result is undefined only when the delivery failed. A stop that was sent but cannot be
 * confirmed is an unconfirmed stop, so the caller must not go on to freeze the process.
 */
async function deliverSoftStop(
  current: LiveSession,
  deps: StopTurnDeps,
  deliverAs: LiveSession = current,
): Promise<StopTurnOutcome | undefined> {
  let msgId: string;
  try {
    msgId = await (deps.deliverNow ?? deliverNow)(deliverAs, STOP_INSTRUCTION);
  } catch {
    return undefined;
  }
  let confirmed: boolean | undefined;
  try {
    confirmed = await (deps.confirmStop ?? confirmTurnEnded)(current);
  } catch {
    // REASON: A failed status read does not tell whether the turn ended.
    confirmed = undefined;
  }
  return { stopped: true, via: "now", msgId, confirmed: confirmed === true };
}

const NO_TURN: StopTurnOutcome = { stopped: false, via: "none", idle: true, reason: "no turn is running on this session" };
const hasNoTurn = (s: LiveSession) => s.status === "idle" || s.status === "shell";

/**
 * REASON: The state is read again first because Escape on an idle session can exit the TUI. The steps
 * go from the gentlest to the harshest: Escape, interrupt frame, "now" message, SIGSTOP.
 */
export async function stopTurn(s: LiveSession, deps: StopTurnDeps = {}): Promise<StopTurnOutcome> {
  const refresh = deps.refresh ?? (async (cur: LiveSession) =>
    (await liveSessions()).find((x) => x.pid === cur.pid));
  const current = (await refresh(s)) ?? s;
  if (hasNoTurn(current)) return NO_TURN;

  let jobId: string | undefined;
  let escape: "refused" | "unstopped" = "refused";
  try {
    jobId = await terminalJobId(s.pid, deps);
    if (jobId) {
      const target = await (deps.getControlTarget ?? getControlTarget)(jobId);
      const landed = target ? await escapeUntilStopped(target.controlPath, current, deps) : "refused";
      if (typeof landed === "object") return { stopped: true, via: "terminal", jobId, confirmed: landed.confirmed };
      escape = landed;
    }
  } catch {
    // REASON: A control socket that timed out or closed only means that the terminal took no input, so
    // the next step is tried.
  }
  if (servesControlRequests(current)) {
    const requestId = await (deps.interrupt ?? interrupt)(current, "user-stop");
    return { stopped: true, via: "interrupt", requestId };
  }
  if (deps.stopForeground) {
    // REASON: A "now" message waits behind the foreground command that Claude waits on, so that command
    // ends first. An error is ignored because the message must still be sent.
    await deps.stopForeground().catch(() => {});
    // REASON: The turn can end together with its command, and a message to an idle session would start
    // a new turn.
    if (hasNoTurn((await refresh(s)) ?? current)) return NO_TURN;
  }
  // REASON: Only a failed delivery leads to the freeze.
  const landed = await deliverSoftStop(current, deps);
  if (landed) return landed;
  // REASON: SIGSTOP and SIGCONT interrupt a blocking read (EINTR), so a process that had stopped
  // reading its socket can take the message after all. deliverNow sends the SIGCONT, because the
  // session is marked as stopped.
  const kill = deps.kill ?? ((pid: number, signal: NodeJS.Signals) => process.kill(pid, signal));
  try {
    kill(s.pid, "SIGSTOP");
    const throughTheFreeze = await deliverSoftStop(current, deps, { ...current, stopped: true });
    if (throughTheFreeze) return throughTheFreeze;
    // REASON: deliverNow has woken the process, so it is frozen again to make the "sigstop" answer
    // true.
    kill(s.pid, "SIGSTOP");
    return {
      stopped: true,
      via: "sigstop",
      reason: `the process was frozen (SIGSTOP) and the stop message could not be delivered through the freeze either${jobId ? ` (pty job ${jobId} ${escape === "unstopped" ? "took Escape but the turn kept running" : "did not accept Escape"})` : " (no use-code-cli terminal to send Escape to)"}; the messaging socket does not serve interrupt frames. The next message sent to it will thaw it on delivery`,
    };
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    return {
      stopped: false,
      via: "none",
      reason: `${jobId ? (escape === "unstopped" ? `Escape to pty job ${jobId} did not end the turn` : `the terminal of pty job ${jobId} did not accept input`) : "this session has no use-code-cli terminal to send Escape to"}, the messaging socket does not serve interrupt frames, the stop message could not be delivered, and SIGSTOP failed: ${why}`,
    };
  }
}

/**
 * REASON: In vim INSERT mode the first Escape only switches to NORMAL mode, and the second one cancels
 * the turn. This was measured with Claude Code 2.1.345.
 */
const ESCAPE_ATTEMPTS = 2;
/** INFO: Ctrl-K deletes to the end of the line and Ctrl-U to its start. In turns they empty the box. */
const CTRL_K = "\x0b";
const CTRL_U = "\x15";
/** INFO: Two keys are needed for each visual line of a restored prompt. */
const CLEAR_MAX_KEYS = 64;
/**
 * REASON: Ctrl-K at the end of a line changes nothing, so one key without effect is allowed. A second
 * one means that the text cannot be removed, and each further key would cost its full wait.
 */
const CLEAR_IDLE_KEYS = 2;
/** INFO: Milliseconds that one key gets to show its effect on the screen. */
const CLEAR_KEY_WAIT_MS = 600;
/**
 * INFO: Milliseconds: how long the screen is watched for the restored prompt, and how often it is
 * read.
 */
const RESTORE_WAIT_MS = 2_000;
const RESTORE_POLL_MS = 150;

/**
 * REASON: The box is read before the first Escape because text in it is the user's own draft, which
 * must not be erased. An unreadable state ends the retries, because Escape on an idle prompt opens the
 * rewind selector.
 */
async function escapeUntilStopped(
  controlPath: string,
  current: LiveSession,
  deps: StopTurnDeps,
): Promise<{ confirmed: boolean } | "refused" | "unstopped"> {
  const draft = await readInputBox(controlPath, deps).catch(() => undefined);
  for (let attempt = 0; attempt < ESCAPE_ATTEMPTS; attempt++) {
    let landed: boolean;
    try {
      landed = await (deps.sendJobInput ?? sendJobInput)(controlPath, ESCAPE_KEY);
    } catch (err) {
      // REASON: An error on a retry still follows an Escape that was delivered, so it is not a
      // refusal.
      if (attempt === 0) throw err;
      landed = false;
    }
    if (!landed) return attempt === 0 ? "refused" : "unstopped";
    let ended: boolean | undefined;
    try {
      ended = await (deps.confirmStop ?? confirmTurnEnded)(current);
    } catch {
      ended = undefined;
    }
    if (ended === true && !draft) await clearRestoredPrompt(controlPath, deps);
    if (ended !== false) return { confirmed: ended === true };
  }
  return "unstopped";
}

/**
 * REASON: After an early Escape, Claude Code puts the prompt back in the input box, and the next
 * pasted message would be joined to it. This happens some hundreds of milliseconds after the session
 * reads as idle, so the screen is watched.
 */
async function clearRestoredPrompt(controlPath: string, deps: StopTurnDeps): Promise<void> {
  const readBox = () => readInputBox(controlPath, deps);
  const sleep = deps.sleep ?? Bun.sleep;
  /**
   * REASON: The first screen read of a new job can time out, so an unreadable screen is tried again
   * until the wait is over. The result is undefined when it stayed unreadable.
   */
  const boxAfter = async (from: string, waitMs: number) => {
    for (let waited = 0; ; waited += RESTORE_POLL_MS) {
      const box = await readBox();
      if ((box !== undefined && box !== from) || waited >= waitMs) return box;
      await sleep(RESTORE_POLL_MS);
    }
  };

  let box = await boxAfter("", RESTORE_WAIT_MS);
  let idleKeys = 0;
  // REASON: Claude Code takes several bytes in one read as one key event, so a burst of Ctrl-U is
  // ignored or inserted as text. Each key waits for its effect before the next one.
  for (let key = 0; box && key < CLEAR_MAX_KEYS && idleKeys < CLEAR_IDLE_KEYS; key++) {
    try {
      await (deps.sendJobInput ?? sendJobInput)(controlPath, key % 2 === 0 ? CTRL_K : CTRL_U);
    } catch {
      // REASON: The turn is stopped already, and text left in the box is the smaller problem.
      return;
    }
    const next = await boxAfter(box, CLEAR_KEY_WAIT_MS);
    idleKeys = next === box ? idleKeys + 1 : 0;
    box = next;
  }
}

/** INFO: The result is undefined when the screen cannot be read. */
async function readInputBox(controlPath: string, deps: StopTurnDeps): Promise<string | undefined> {
  const screen = await (deps.readScreen ?? readJobScreen)(controlPath);
  return screen === null ? undefined : inputBoxText(screen);
}

/** INFO: A horizontal line of Claude Code's input box. The upper one can carry the session name. */
const BOX_RULE = /^─{8,}/;

/**
 * INFO: The box lies between the last two rules, and its first line starts with ❯. The result is ""
 * for an empty box and undefined when no box is on the screen.
 */
export function inputBoxText(screen: string): string | undefined {
  const lines = screen.split("\n");
  const rules = lines.flatMap((line, i) => (BOX_RULE.test(line) ? [i] : []));
  if (rules.length < 2) return undefined;
  const box = lines.slice(rules[rules.length - 2]! + 1, rules[rules.length - 1]);
  if (!box[0]?.startsWith("❯")) return undefined;
  return box
    .map((line, i) => (i === 0 ? line.slice(1) : line))
    .join("\n")
    .trim();
}

/** REASON: A frozen process cannot read its socket, so it is woken first. */
async function deliverNow(s: LiveSession, message: string): Promise<string> {
  if (s.stopped) {
    try {
      process.kill(s.pid, "SIGCONT");
    } catch {
      // REASON: A failed SIGCONT is ignored because the delivery reports its own failure.
    }
  }
  return deliver(s, message, undefined, { priority: "now" });
}

/** INFO: The result is undefined when the session's state cannot be read, which means unconfirmed. */
async function confirmTurnEnded(s: LiveSession): Promise<boolean | undefined> {
  const deadline = Date.now() + CONFIRM_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const cur = (await liveSessions()).find((x) => x.pid === s.pid);
    if (!cur) return undefined;
    if (cur.status === "idle" || cur.status === "shell") return true;
    await new Promise((r) => setTimeout(r, CONFIRM_POLL_MS));
  }
  return false;
}

/**
 * INFO: A build lists this in `peerFeatures` when its messaging socket serves control_request frames.
 * CLI 2.1.332 does not list it.
 */
const CONTROL_REQUEST_FEATURE = "control_request";

export function servesControlRequests(s: LiveSession): boolean {
  return Array.isArray(s.peerFeatures) && s.peerFeatures.includes(CONTROL_REQUEST_FEATURE);
}

/**
 * REASON: A session that does not advertise control_request is refused at once, because its socket
 * drops the frame without an answer. An alias comes back as the real model id when the answer names
 * one.
 */
export async function setModel(
  s: LiveSession,
  model?: string | null,
  deps: ControlTiming & { kill?: (pid: number, signal: NodeJS.Signals) => void } = {},
): Promise<{ requestId: string; model?: string; response?: Record<string, unknown> }> {
  if (Array.isArray(s.peerFeatures) && !servesControlRequests(s)) {
    throw new Error(
      `Session ${s.pid} (CLI peerProtocol ${s.peerProtocol ?? "?"}) does not serve control_request frames over its messaging socket ` +
      `— it advertises peerFeatures: ${s.peerFeatures.join(", ") || "none"}. set_model is served on the SDK stream-json, IDE and ` +
      `Remote Control transports instead.`,
    );
  }
  const requestId = randomUUID();
  const answer = await controlExchange(s, modelFrame(requestId, model), { ...deps, awaitRequestId: requestId });
  if (!answer) throw new Error(`No control_response for set_model request ${requestId}.`);
  if (answer.subtype === "error") {
    const code = answer.error_code ? ` (${answer.error_code})` : "";
    throw new Error(`set_model refused by pid ${s.pid}${code}: ${answer.error ?? "no reason given"}`);
  }
  const effective = typeof answer.response?.model === "string" ? (answer.response.model as string) : answer.model;
  return { requestId, model: effective, response: answer.response };
}

/**
 * REASON: The model is read from the newest assistant turn in the transcript, because the session file
 * does not hold it and CLI 2.1.332 has no get_model request.
 */
export async function currentModel(
  s: LiveSession,
): Promise<{ model?: string; source: "transcript" }> {
  const model = await readTranscriptModel({ cwd: s.cwd, sessionId: s.sessionId });
  return { model, source: "transcript" };
}

const PEER_ENVELOPE_TAG = "cross-session-message";
export type MessagePriority = "next" | "now";
/**
 * REASON: These characters (control, format, bidi and quotes) could break the envelope or fake its
 * attributes.
 */
const PEER_NAME_FORBIDDEN = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}"<>]/gu;
/** INFO: Counted in code points. Session names have no length limit of their own. */
const PEER_NAME_MAX = 100;
const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const PEER_ADDRESS_UNSAFE = /[^A-Za-z0-9:_/.\-]/gu;
/** REASON: Claude Code rejects a longer address and then cannot tell who sent the message. */
const PEER_ADDRESS_MAX = 300;

/** INFO: This is the format that Claude Code uses for the address of a peer. */
export function encodePeerAddress(socketPath: string): string {
  const encoder = new TextEncoder();
  const encoded = socketPath.replace(PEER_ADDRESS_UNSAFE, (ch) =>
    Array.from(encoder.encode(ch), (byte) =>
      `%${byte.toString(16).toUpperCase().padStart(2, "0")}`,
    ).join(""),
  );
  return `uds:${encoded}`;
}

export function sanitizePeerName(name: string): string | undefined {
  const cleaned = [...name.replace(PEER_NAME_FORBIDDEN, "").trim()].slice(0, PEER_NAME_MAX).join("").trim();
  return cleaned === "" ? undefined : cleaned;
}

/**
 * REASON: The sender is only for display and reply routing, not for authentication: the receiver
 * checks the connection with kernel credentials (SO_PEERCRED or LOCAL_PEERPID).
 */
export async function resolveSender(): Promise<SenderIdentity | undefined> {
  const session = await currentSession().catch(() => undefined);
  const socketPath = process.env.CLAUDE_CODE_MESSAGING_SOCKET ?? session?.messagingSocketPath;
  const sessionId = process.env.CLAUDE_CODE_SESSION_ID ?? session?.sessionId;
  const name = session ? sessionLabel(session) : undefined;
  if (!socketPath && !sessionId && !name) return undefined;
  return { socketPath, sessionId, name };
}

/**
 * INFO: Callers use this only with a sender address, because a reply to an envelope without one would
 * reach nobody.
 */
function wrapPeerMessage(body: string, sender: SenderIdentity, address: string): string {
  const attrs = [`from="${address}"`];
  if (sender.sessionId && SESSION_ID_RE.test(sender.sessionId)) {
    attrs.push(`from-session="${sender.sessionId}"`);
  }
  const name = sender.name === undefined ? undefined : sanitizePeerName(sender.name);
  if (name) attrs.push(`from-name="${name}"`);
  return `<${PEER_ENVELOPE_TAG} ${attrs.join(" ")}>\n${body}\n</${PEER_ENVELOPE_TAG}>`;
}

/** INFO: The caller passes `msgId` when the body carries its own id, as the auto-reply marker does. */
export async function deliver(
  s: LiveSession,
  message: string,
  msgId: string = randomUUID(),
  deps?: {
    kill?: (pid: number, signal: NodeJS.Signals) => void;
    timeoutMs?: number;
    /** INFO: null forces a plain message without a sender. */
    sender?: SenderIdentity | null;
    /**
     * INFO: "next" joins the running turn. "now" aborts that turn first and can lose work queued in
     * it, so it is only for an explicit request of the user.
     */
    priority?: MessagePriority;
  },
): Promise<string> {
  const kill = deps?.kill ?? ((pid, signal) => process.kill(pid, signal));
  const timeoutMs = deps?.timeoutMs ?? DELIVER_TIMEOUT_MS;
  if (s.stopped) {
    try { kill(s.pid, "SIGCONT"); } catch { /* REASON: A failed SIGCONT must not block the delivery. */ }
  }
  if (!s.messagingSocketPath) throw new Error(`Session ${s.pid} has no messaging socket.`);
  const token = await peerToken(s.pid);
  if (!token) throw new Error(`No peer token found for pid ${s.pid}.`);

  const override = deps?.sender;
  const sender = override === null ? undefined : override ?? (await resolveSender());

  // REASON: An envelope in the text is removed, because the sender must come from resolveSender and
  // not from text that a caller can fake.
  const stripped = message.replace(/<\/?cross-session-message[^>]*>/g, "").trim();
  const encodedAddress = sender?.socketPath ? encodePeerAddress(sender.socketPath) : undefined;
  // REASON: An address that is too long would make the envelope unreadable, so the message goes out
  // plain.
  const from = encodedAddress !== undefined && encodedAddress.length <= PEER_ADDRESS_MAX
    ? encodedAddress
    : undefined;
  const content = sender && from !== undefined ? wrapPeerMessage(stripped, sender, from) : stripped;
  const msg = {
    msgV: 1,
    msg_id: msgId,
    type: "user",
    message: { role: "user", content },
    priority: deps?.priority ?? "next",
    ...(from !== undefined && { from }),
  };
  const payload = JSON.stringify({ type: "auth", token }) + "\n" + JSON.stringify(msg) + "\n";
  await writeLine(s.messagingSocketPath, payload, timeoutMs);
  return msgId;
}
