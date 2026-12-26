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
  /** Last Counter hero deployed in the session, e.g. "SARAH"; null when unknown. */
  hero?: string | null;
  /** "busy" | "waiting" | "idle" while the session is running. */
  status?: string;
  /** Human-readable reason when status === "waiting". */
  waitingFor?: string;
  cwd: string;
  messagingSocketPath?: string;
  /** True when the live process is frozen (SIGSTOP); reported as idle. */
  stopped?: boolean;
  procStart?: string;
  startedAt?: number;
  /** What this session's messaging socket advertises it serves (session file). */
  peerFeatures?: string[];
  peerProtocol?: number;
}

/** Who a message is attributed to on the wire. */
export interface SenderIdentity {
  /** The sender's messaging socket path; its `uds:` address becomes `from`. */
  socketPath?: string;
  /** Sender session id, for the `from-session` envelope attribute. */
  sessionId?: string;
  /** Sender display name, for the `from-name` envelope attribute. */
  name?: string;
}

/** Cap on the ancestor walk — the chain is short in practice. */
const MAX_ANCESTOR_DEPTH = 16;

/**
 * Pids of this process's ancestors, nearest first.
 *
 * A Claude Code session is not always the direct parent: a `!` command runs
 * through a shell, so `process.ppid` would point at that shell instead. Walking
 * the chain finds the session that actually launched this CLI.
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

/** Every live session — session files tagged online by `readSessionsLive`. */
export async function liveSessions(): Promise<LiveSession[]> {
  return (await readSessionsLive()).filter((s) => s.online);
}

/**
 * The live session that launched this CLI — the nearest ancestor pid that is
 * registered as a session. Undefined when the caller is not a Claude session
 * (a plain shell, CI, or a test harness without one).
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

/** The peer token lives in ~/.claude/sessions/<pid>.<hash>.key */
async function peerToken(pid: number): Promise<string | undefined> {
  let files: string[];
  try {
    files = await readdir(sessionsDir());
  } catch {
    // No sessions dir yet (first run, or an isolated HOME): no token exists.
    return undefined;
  }
  for (const f of files.filter((name) => name.startsWith(`${pid}.`) && name.endsWith(".key"))) {
    try {
      const k = JSON.parse(await readFile(join(sessionsDir(), f), "utf8"));
      if (typeof k.peerToken === "string") return k.peerToken;
    } catch {
      // try next
    }
  }
  return undefined;
}

/** Cap on one socket delivery — an absolute deadline is required because the
 * socket's idle timeout alone would never fire against a peer that streams
 * non-stop. */
const DELIVER_TIMEOUT_MS = 5000;

/**
 * Write `payload` to a Unix socket and resolve once the kernel has accepted
 * every byte — the peer's read speed and whether it ever closes no longer
 * gate the sender. An absolute deadline caps the whole exchange and rejects
 * with a clear error when the bytes cannot be handed over in time.
 */
function writeLine(sock: string, payload: string, timeoutMs: number = DELIVER_TIMEOUT_MS): Promise<void> {
  return new Promise((resolve, reject) => {
    const c = createConnection({ path: sock });
    let settled = false;
    const settle = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      try { c.destroy(); } catch { /* already gone */ }
      if (err) reject(err); else resolve();
    };
    const deadline = setTimeout(
      () => settle(new Error(`Timed out sending to ${sock} after ${timeoutMs}ms`)),
      timeoutMs,
    );
    c.on("error", (e) => settle(e));
    c.on("connect", () => {
      // The write callback fires when the socket buffer accepted the whole
      // payload — the peer can still read every byte after we destroy.
      c.write(payload, (err) => {
        if (err) settle(err);
        else settle();
      });
    });
  });
}

/**
 * The socket's control-protocol interrupt frame: it stops the session's active
 * turn while leaving the process, the session, and any queued prompts alive.
 * This is the same request the SDK's `interrupt()` sends on the CLI's stdin.
 */
export function interruptFrame(requestId: string = randomUUID(), reason = "user-cancel"): string {
  return JSON.stringify({
    type: "control_request",
    request_id: requestId,
    request: { subtype: "interrupt", reason },
  });
}

/** Spelling that resets a session to its default model (CLI 2.1.332 set_model
 *  schema: "Omitted, null, or 'default' resets to the session default model."). */
export const DEFAULT_MODEL_KEYWORD = "default";

/**
 * The control-protocol frame that switches a session's model for its next
 * turns. `model` omitted, null, empty or "default" resets the session to its
 * default model — the frame then carries no `model` key, which the CLI's
 * schema documents as the same request as sending "default".
 */
export function modelFrame(requestId: string = randomUUID(), model?: string | null): string {
  const named = typeof model === "string" ? model.trim() : "";
  const reset = named === "" || named.toLowerCase() === DEFAULT_MODEL_KEYWORD;
  return JSON.stringify({
    type: "control_request",
    request_id: requestId,
    request: { subtype: "set_model", ...(reset ? {} : { model: named }) },
  });
}

/**
 * The one reply to a control_request, as CLI 2.1.332 defines it: a
 * `control_response` envelope wrapping either the success payload (`subtype:
 * "success"`, optional `response` object) or the error payload (`subtype:
 * "error"`, human-readable `error`, optional additive `error_code`).
 */
interface ControlResponse {
  subtype: "success" | "error";
  request_id: string;
  /** Success payload, shaped per the answered subtype (set_model: { model }). */
  response?: Record<string, unknown>;
  /** Human-readable failure description (error answers only). */
  error?: string;
  /** Why the request was refused; additive, so an unknown value is kept verbatim. */
  error_code?: string;
  /** set_model only: the model the next turn runs as of this answer. */
  model?: string;
}

/** A control_response for `requestId`, or undefined when the line is anything else. */
function matchControlResponse(line: string, requestId: string): ControlResponse | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined; // other traffic on the socket is not an answer
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const frame = parsed as { type?: unknown; response?: unknown };
  if (frame.type !== "control_response" || typeof frame.response !== "object" || frame.response === null) return undefined;
  const body = frame.response as Record<string, unknown>;
  if (body.request_id !== requestId) return undefined; // answers for other requests are ignored
  const subtype = body.subtype === "error" ? "error" : body.subtype === "success" ? "success" : undefined;
  // Fail closed: an answer whose subtype we cannot read is not a success.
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

/** Timings of one control exchange; the defaults are interrupt's proven ones. */
interface ControlTiming {
  deadlineMs?: number;
  idleMs?: number;
  settleMs?: number;
}

/**
 * Send one control frame over a session's messaging socket on a single
 * connection: auth first, let queued bytes drain, then the frame — so the
 * request is never stalled behind a full receive buffer.
 *
 * With `awaitRequestId` the socket is also READ and the first
 * `control_response` carrying that request_id is returned; anything else on
 * the wire is ignored, and a close or a deadline without a match rejects
 * (fail closed). Without it the exchange is fire-and-forget: the frame is
 * written and the socket closed, exactly as `interrupt()` has always behaved.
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
    try { kill(s.pid, "SIGCONT"); } catch { /* best-effort; don't block delivery */ }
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
      try { c.destroy(); } catch { /* already gone */ }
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
      try { c.write(payload); } catch { /* socket may already be gone */ }
    };
    c.setTimeout(idleMs, () => {
      const first = !sent;
      writeFrame();
      // Fire-and-forget hands the bytes over and leaves; an awaited exchange
      // keeps the socket open for the answer until the deadline.
      if (first && awaitRequestId === undefined) setTimeout(() => settle(), settleMs);
    });
    c.on("error", (e) => settle(e));
    c.on("data", (chunk) => {
      if (awaitRequestId === undefined) return; // discard queued bytes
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
 * Stop a live session's active turn over its messaging socket, without a
 * signal. Fire-and-forget: the frame is written and the socket is closed
 * without reading a response; the request id is returned for callers that
 * track it out of band. Throws when the session has no socket or the frame
 * cannot be written.
 *
 * Best-effort in Claude Code 2.1.332: the cross-session messaging socket does
 * not serve control_request frames (only the SDK stream-json, IDE and Remote
 * Control transports do), so over that socket this is currently a no-op for
 * interrupt. It stays because it is correct for transports that do serve the
 * frame, and callers must keep treating it as best-effort.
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

/** Escape, as a terminal delivers it: Claude Code's interrupt key (with the
 *  twice-in-a-row variant for rewinding to an earlier message). */
const ESCAPE_KEY = "\x1b";

/** The pty job whose terminal is this session's process, if any. Sessions
 *  launched by use-code-cli run inside a registered pty job sharing their pid;
 *  a job whose id embeds another pid (a wrapper shell) is not the session. */
async function terminalJobId(
  pid: number,
  deps: { listJobs?: typeof listJobs } = {},
): Promise<string | undefined> {
  const jobs = await (deps.listJobs ?? listJobs)();
  return jobs.find((j) => j.live && j.pid === pid && j.controlPath)?.jobId;
}

/**
 * First line of the stop message: names the stop so the transcript says why
 * the turn ended.
 */
export const STOP_MARKER = "Interrupted by the user.";

/**
 * What a stop delivers as a priority-"now" message when no terminal can take
 * Escape: the receiver aborts its running model step and this becomes the next
 * turn.
 *
 * It has to be an instruction, not a note. Measured on a real session, a bare
 * marker was enqueued and dequeued into the running turn and the model simply
 * carried on with the aborted work; the same delivery phrased as an explicit
 * "do not continue, confirm, then wait" made the model stop and answer in one
 * short line.
 */
export const STOP_INSTRUCTION =
  `${STOP_MARKER} STOP: the user stopped this turn. Do not continue the previous work. ` +
  `Reply with one short line confirming you stopped, then wait for the next instruction.`;

export type StopTurnOutcome =
  /** The turn was stopped in band (Escape to the session's terminal).
   *  `confirmed` is false when the session's state could not be read. */
  | { stopped: true; via: "terminal"; jobId: string; confirmed: boolean }
  /** The running step was aborted with a priority-"now" message. The abort is
   *  step-wise: completed tool calls and the partial text survive, only the
   *  un-generated remainder is lost, and a running tool finishes first. */
  | { stopped: true; via: "now"; msgId: string; confirmed: boolean }
  /** The turn was stopped over the messaging socket (control_request). */
  | { stopped: true; via: "interrupt"; requestId: string }
  /**
   * Last resort: the process was frozen (SIGSTOP) and the soft stop still could
   * not be delivered through it. It stays frozen, and the next message sent to
   * it thaws it on delivery (deliver SIGCONTs a stopped session) - an agent
   * that cannot be stopped any other way is worse than one that is frozen.
   */
  | { stopped: true; via: "sigstop"; reason: string }
  /**
   * Nothing was sent: either no turn is running (idle), or nothing could stop
   * it (no terminal, no interrupt, and even SIGSTOP failed).
   */
  | { stopped: false; via: "none"; reason: string; idle?: true };

export interface StopTurnDeps {
  listJobs?: typeof listJobs;
  getControlTarget?: typeof getControlTarget;
  sendJobInput?: typeof sendJobInput;
  /** Overrides the socket interrupt; tests pass a stub so no session is touched. */
  interrupt?: (s: LiveSession, reason?: string) => Promise<string>;
  /** Delivers the priority-"now" stop message; tests pass a stub. */
  deliverNow?: (s: LiveSession, message: string) => Promise<string>;
  /**
   * Checks whether an Escape or "now" abort really ended the turn: true once
   * the session is idle, false if it is still busy, undefined when it cannot
   * be told. The send itself never proves the abort happened.
   */
  confirmStop?: (s: LiveSession) => Promise<boolean | undefined>;
  /** Signal delivery for the SIGSTOP fallback; injectable so tests can stub. */
  kill?: (pid: number, signal: NodeJS.Signals) => void;
  /** Reads the job's rendered screen; tests pass a stub. */
  readScreen?: (controlPath: string) => Promise<string | null>;
  /** Waits; tests pass a stub so no real time passes. */
  sleep?: (ms: number) => Promise<void>;
  /** Re-reads the session's state before sending anything; defaults to reading the live sessions. */
  refresh?: (s: LiveSession) => Promise<LiveSession | undefined>;
}

/** How long a "now" abort gets to show an effect before it is reported unconfirmed. */
const CONFIRM_TIMEOUT_MS = 3_000;
const CONFIRM_POLL_MS = 250;

/**
 * Rung 3 of the stop ladder, used twice: on its own, and again through the
 * freeze of rung 4. `deliverAs` is what deliverNow is handed - the retry marks
 * the session stopped, because deliverNow SIGCONTs a stopped session before
 * writing, which is how that retry thaws the freeze it reaches through.
 *
 * undefined means the delivery itself failed, and that is the only outcome
 * that justifies falling to the next rung. Once the stop message is out, a
 * confirmation that cannot be read is an unconfirmed stop - never a reason to
 * escalate to freezing a process that has just been told to stop.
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
    // The status read failed, so the turn's end cannot be told either way.
    confirmed = undefined;
  }
  return { stopped: true, via: "now", msgId, confirmed: confirmed === true };
}

/**
 * Stop a session's running turn. Paths, tried in order:
 *  1. The session's terminal (pty job sharing its pid): write Escape, the same
 *     abort as the user pressing it, and watch the turn end (a second Escape
 *     when vim INSERT mode swallowed the first). This is the only in-band path
 *     that works on CLI 2.1.332, whose messaging socket does not serve
 *     control_request. Escape that never ends the turn falls through.
 *  2. The messaging socket's interrupt frame, when the build serves it and 1
 *     is unavailable.
 *  3. A priority-"now" message: the receiver aborts its running model step.
 *     Step-wise, not destructive: completed tool calls and their results and
 *     the partial text survive, only the un-generated remainder is lost, and
 *     a running tool finishes first. Whether it worked is checked, never
 *     assumed - the send alone proves nothing.
 *  4. SIGSTOP, as a last resort when even the message cannot be delivered,
 *     followed by one more attempt at (3) through the freeze: SIGSTOP/SIGCONT
 *     interrupts a blocking read, so a receiver that had stopped reading its
 *     socket may take the stop after all. If it does the outcome is (3)'s and
 *     nothing stays frozen; if it does not the process is left frozen and the
 *     next message sent thaws it. An agent that cannot be stopped at all is
 *     worse than a frozen one.
 *
 * Escape is only ever sent while a turn is running: a lone Escape on an idle
 * session is not an interrupt, and pressing Interrupt twice must not turn into a
 * second Escape (which the TUI can read as exit). The session is re-read first,
 * so a second call on an already-stopped session sends nothing.
 */
export async function stopTurn(s: LiveSession, deps: StopTurnDeps = {}): Promise<StopTurnOutcome> {
  const refresh = deps.refresh ?? (async (cur: LiveSession) =>
    (await liveSessions()).find((x) => x.pid === cur.pid));
  const current = (await refresh(s)) ?? s;
  if (current.status === "idle" || current.status === "shell") {
    return { stopped: false, via: "none", idle: true, reason: "no turn is running on this session" };
  }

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
    // A control socket that timed out or went away is a terminal that did not
    // accept input: fall through to the next path instead of failing the stop.
  }
  if (servesControlRequests(current)) {
    const requestId = await (deps.interrupt ?? interrupt)(current, "user-stop");
    return { stopped: true, via: "interrupt", requestId };
  }
  // Delivery failure is the only thing that falls through to the freeze.
  const landed = await deliverSoftStop(current, deps);
  if (landed) return landed;
  // Last resort: freeze the process, then try the soft stop once more through
  // the freeze.
  //
  // The freeze is a lever here, not the destination. The rung above failed
  // because delivery itself threw, and a process wedged on a blocking read is
  // one reason for that: SIGSTOP/SIGCONT interrupts those syscalls (EINTR), so
  // a receiver that was not reading its socket can start again. deliverNow
  // SIGCONTs a stopped session before writing, so the retry thaws it itself.
  //
  // When that lands the turn is genuinely stopped and nothing is left frozen,
  // which is by far the better outcome. When it does not, the thaw deliverNow
  // performed has to be undone: the freeze is re-applied, because this rung's
  // whole promise is that an agent nothing else could stop is stopped. Reporting
  // `sigstop` over a process that is actually running again would be a lie, and
  // the caller decides what to tell the user from exactly this.
  const kill = deps.kill ?? ((pid: number, signal: NodeJS.Signals) => process.kill(pid, signal));
  try {
    kill(s.pid, "SIGSTOP");
    const throughTheFreeze = await deliverSoftStop(current, deps, { ...current, stopped: true });
    if (throughTheFreeze) return throughTheFreeze;
    // Still undeliverable. Re-freeze what deliverNow thawed and say so.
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
 * Escapes sent before the terminal rung gives up. With Claude Code's vim
 * editor mode (`editorMode: "vim"`) the input starts in INSERT mode, and there
 * the first Escape only switches to NORMAL mode: the turn keeps running and
 * the second Escape is the one that cancels it (useCancelRequest is inactive
 * while vimMode === 'INSERT'). Measured on 2.1.345: the first stop of every
 * fresh vim-mode session was a no-op that this rung reported as success.
 */
const ESCAPE_ATTEMPTS = 2;
/** Kill to line end / line start; alternated, they empty the box line by line. */
const CTRL_K = "\x0b";
const CTRL_U = "\x15";
/** Keys spent on one restored prompt, two per visual line. */
const CLEAR_MAX_KEYS = 64;
/**
 * Keys in a row that may leave the box unchanged before the clear gives up.
 * Ctrl-K at a line's end is a legitimate no-op, so one is allowed; text no key
 * removes (a placeholder, an unexpected screen) would otherwise cost every key
 * its full wait.
 */
const CLEAR_IDLE_KEYS = 2;
/** How long one key gets to show its effect on screen. */
const CLEAR_KEY_WAIT_MS = 600;
/** How long the screen is watched for the restored prompt, and how often. */
const RESTORE_WAIT_MS = 2_000;
const RESTORE_POLL_MS = 150;

/**
 * Write Escape and watch for the turn to end, once more if it did not.
 * "refused" (the terminal took no input) and "unstopped" (Escape landed but
 * never ended the turn) both leave the stop to the next rung. A confirmation
 * that cannot be read stops the retries: blind extra Escapes on an idle prompt
 * open the rewind selector.
 *
 * The box is read before the first Escape: text already in it is the user's
 * own draft (Claude Code restores a prompt only into an empty box), and the
 * clear must never erase it.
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
      // A retry that throws still follows an Escape that landed.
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
 * Escape before any meaningful response makes Claude Code rewind that turn and
 * put its prompt back in the input box for editing (REPL auto-restore, only
 * for a user-cancel). Whoever interrupted means to send something else next,
 * and a terminal paste would be glued onto the restored text, so it is cleared.
 *
 * The restore lands some hundreds of ms after the session already reads idle,
 * so the screen is watched for it instead of guessing a delay; an interrupt
 * after output started restores nothing and leaves the box alone. The clear
 * alternates Ctrl-K and Ctrl-U, which cross newlines when repeated
 * (Cursor.deleteToLineStart/End) and reach the text input in vim INSERT and
 * NORMAL mode alike. It runs only after a confirmed stop on a box that was
 * empty before the Escape, never ahead of an ordinary paste.
 */
async function clearRestoredPrompt(controlPath: string, deps: StopTurnDeps): Promise<void> {
  const readBox = () => readInputBox(controlPath, deps);
  const sleep = deps.sleep ?? Bun.sleep;
  /**
   * Polls until the box differs from `from`; undefined when the screen stayed
   * unreadable. A job nobody has inspected builds its screen on the first read,
   * and that read can time out (measured on fresh sessions), so an unreadable
   * screen is retried within the wait rather than taken as final.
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
  // One key per read: Claude Code turns a run of bytes in one read into a
  // single key event, so a burst of Ctrl-U is ignored (NORMAL) or inserted as
  // text (INSERT). Each key waits for its effect before the next is sent.
  for (let key = 0; box && key < CLEAR_MAX_KEYS && idleKeys < CLEAR_IDLE_KEYS; key++) {
    try {
      await (deps.sendJobInput ?? sendJobInput)(controlPath, key % 2 === 0 ? CTRL_K : CTRL_U);
    } catch {
      return; // the turn is stopped either way; leftover text is the lesser problem
    }
    const next = await boxAfter(box, CLEAR_KEY_WAIT_MS);
    idleKeys = next === box ? idleKeys + 1 : 0;
    box = next;
  }
}

/** The input box text on the job's screen; undefined when it cannot be read. */
async function readInputBox(controlPath: string, deps: StopTurnDeps): Promise<string | undefined> {
  const screen = await (deps.readScreen ?? readJobScreen)(controlPath);
  return screen === null ? undefined : inputBoxText(screen);
}

/** A horizontal rule of Claude Code's input box (the top one may carry the session name). */
const BOX_RULE = /^─{8,}/;

/**
 * The text in Claude Code's input box on a rendered screen: the lines between
 * the last two rules, the first one starting with the ❯ prompt. Empty string
 * for an empty box, undefined when no input box is on screen.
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

/** Deliver the stop as a priority-"now" message, waking a frozen process first
 *  (same as deliver: a frozen session cannot read anything). */
async function deliverNow(s: LiveSession, message: string): Promise<string> {
  if (s.stopped) {
    try {
      process.kill(s.pid, "SIGCONT");
    } catch {
      // best-effort: delivery reports its own failure below
    }
  }
  return deliver(s, message, undefined, { priority: "now" });
}

/**
 * Whether a "now" abort ended the turn, by watching the session go idle.
 * undefined when the state cannot be read: that is "unconfirmed", not success.
 */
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

/** Feature a build advertises on `peerFeatures` when its messaging socket
 *  serves control_request frames. CLI 2.1.332 (the build pinned by the model
 *  command's wording) does not: it advertises only notify_idle /
 *  reply_across_default_dirs / artifact_yield. A build that does serves them. */
const CONTROL_REQUEST_FEATURE = "control_request";

/** Whether this session's socket claims to serve control_request frames. */
export function servesControlRequests(s: LiveSession): boolean {
  return Array.isArray(s.peerFeatures) && s.peerFeatures.includes(CONTROL_REQUEST_FEATURE);
}

/**
 * Switch a live session's model for its next turns. Returns the effective
 * model when the answer names one (aliases expand to a real id); throws with
 * the session's own rejection wording and `error_code` when it refuses.
 *
 * Pre-flight: a session whose `peerFeatures` do not advertise
 * CONTROL_REQUEST_FEATURE is refused immediately rather than waited out, since
 * its socket drops the frame unanswered.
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
 * The model a live session is running.
 *
 * The control protocol reports `current_model` only in the initialize
 * handshake (CLI 2.1.332 builds it in `getInitializeState()`), there is no
 * `get_model` request subtype, and the session file records no model — so the
 * only local read is the model id on the newest assistant turn of the
 * transcript.
 */
export async function currentModel(
  s: LiveSession,
): Promise<{ model?: string; source: "transcript" }> {
  const model = await readTranscriptModel({ cwd: s.cwd, sessionId: s.sessionId });
  return { model, source: "transcript" };
}

/** Envelope tag Claude Code uses for cross-session messages. */
const PEER_ENVELOPE_TAG = "cross-session-message";
/** The priorities the messaging protocol accepts on a queued user message. */
export type MessagePriority = "next" | "now";
/** Characters stripped from a peer display name (control, format, bidi, quotes). */
const PEER_NAME_FORBIDDEN = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}"<>]/gu;
/** Session names are local and unbounded; cap the attribute by code point. */
const PEER_NAME_MAX = 100;
/** `from-session` must be a short, id-safe string. */
const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
/** Everything outside this set is percent-encoded in a peer address. */
const PEER_ADDRESS_UNSAFE = /[^A-Za-z0-9:_/.\-]/gu;
/** Claude Code rejects a longer peer address, so it cannot attribute the message. */
const PEER_ADDRESS_MAX = 300;

/**
 * Encode a messaging socket path the way Claude Code addresses a peer:
 * `uds:` followed by the path, with only `[A-Za-z0-9:_/.-]` left bare and
 * every other byte percent-encoded.
 */
export function encodePeerAddress(socketPath: string): string {
  const encoder = new TextEncoder();
  const encoded = socketPath.replace(PEER_ADDRESS_UNSAFE, (ch) =>
    Array.from(encoder.encode(ch), (byte) =>
      `%${byte.toString(16).toUpperCase().padStart(2, "0")}`,
    ).join(""),
  );
  return `uds:${encoded}`;
}

/** Strip characters that would break the envelope or spoof its attributes. */
export function sanitizePeerName(name: string): string | undefined {
  const cleaned = [...name.replace(PEER_NAME_FORBIDDEN, "").trim()].slice(0, PEER_NAME_MAX).join("").trim();
  return cleaned === "" ? undefined : cleaned;
}

/**
 * Who this CLI is sending as. The env vars are exported into tool
 * subprocesses; the launching session supplies the display name and is the
 * fallback for the other two. The receiver authenticates the connection with
 * kernel credentials (SO_PEERCRED / LOCAL_PEERPID), so this is attribution
 * for display and reply routing, never authentication.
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
 * Wrap the body in Claude Code's cross-session envelope. Without a sender
 * address the body stays plain: a half-attributed envelope would route a
 * reply to nobody.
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

/**
 * Deliver one message to one live session. Throws on failure.
 *
 * `msgId` is caller-supplied when the body needs to carry its own id (the
 * auto-reply marker does); otherwise a fresh one is generated.
 */
export async function deliver(
  s: LiveSession,
  message: string,
  msgId: string = randomUUID(),
  deps?: {
    kill?: (pid: number, signal: NodeJS.Signals) => void;
    timeoutMs?: number;
    /** Attribution override; `null` forces a plain, unattributed message. */
    sender?: SenderIdentity | null;
    /**
     * Queue priority on the receiver. "next" (default) is folded into the
     * running turn; "now" aborts the running turn first (same abort as Escape
     * in the TUI) and the message becomes the next turn. Aborting can discard
     * work already queued in that turn, so "now" is for an explicit user
     * intent, never for an ordinary send.
     */
    priority?: MessagePriority;
  },
): Promise<string> {
  const kill = deps?.kill ?? ((pid, signal) => process.kill(pid, signal));
  const timeoutMs = deps?.timeoutMs ?? DELIVER_TIMEOUT_MS;
  if (s.stopped) {
    try { kill(s.pid, "SIGCONT"); } catch { /* best-effort; don't block delivery */ }
  }
  if (!s.messagingSocketPath) throw new Error(`Session ${s.pid} has no messaging socket.`);
  const token = await peerToken(s.pid);
  if (!token) throw new Error(`No peer token found for pid ${s.pid}.`);

  const override = deps?.sender;
  const sender = override === null ? undefined : override ?? (await resolveSender());

  // Strip any envelope the caller supplied — attribution must come from the
  // resolved sender, never from text a caller can forge — then rebuild it.
  const stripped = message.replace(/<\/?cross-session-message[^>]*>/g, "").trim();
  const encodedAddress = sender?.socketPath ? encodePeerAddress(sender.socketPath) : undefined;
  // An over-long address would make the envelope unparseable; send it plain.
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
