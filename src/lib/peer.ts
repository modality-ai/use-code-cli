import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { createConnection } from "node:net";
import { execFileSync } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import {
  readSessionsLive,
  sessionsDir,
  sessionLabel,
  type SessionInfo,
} from "./sessions";

export interface LiveSession {
  pid: number;
  sessionId: string;
  name?: string;
  /** "busy" | "waiting" | "idle" while the session is running. */
  status?: string;
  /** Human-readable reason when status === "waiting". */
  waitingFor?: string;
  cwd: string;
  messagingSocketPath?: string;
  /** True when the live process is frozen (SIGSTOP); reported as idle. */
  stopped?: boolean;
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
    try {
      const out = execFileSync("ps", ["-o", "ppid=", "-p", String(pid)], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      pid = Number.parseInt(out, 10);
    } catch {
      // `ps` is unavailable (e.g. Windows); the collected pids are all we get.
      break;
    }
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

/**
 * Stop a live session's active turn over its messaging socket, without a
 * signal. Fire-and-forget: the frame is written and the socket is closed
 * without reading a response; the request id is returned for callers that
 * track it out of band. Throws when the session has no socket or the frame
 * cannot be written.
 */
export async function interrupt(
  s: LiveSession,
  reason?: string,
  deps?: { kill?: (pid: number, signal: NodeJS.Signals) => void; deadlineMs?: number; idleMs?: number; settleMs?: number },
): Promise<string> {
  const kill = deps?.kill ?? ((pid, signal) => process.kill(pid, signal));
  const deadlineMs = deps?.deadlineMs ?? 900;
  const idleMs = deps?.idleMs ?? 700;
  const settleMs = deps?.settleMs ?? 150;
  if (s.stopped) {
    try { kill(s.pid, "SIGCONT"); } catch { /* best-effort; don't block delivery */ }
  }
  if (!s.messagingSocketPath) throw new Error(`Session ${s.pid} has no messaging socket.`);
  const token = await peerToken(s.pid);
  if (!token) throw new Error(`No peer token found for pid ${s.pid}.`);

  const requestId = randomUUID();
  const frame = interruptFrame(requestId, reason) + "\n";

  // Use a single connection: send auth first, drain queued bytes, then send the
  // interrupt frame on the same socket so the control_request is not stalled by
  // a full receive buffer. An absolute deadline caps the whole exchange — the
  // idle timeout alone would never fire against a peer that streams non-stop.
  await new Promise<void>((resolve, reject) => {
    const c = createConnection({ path: s.messagingSocketPath! });
    let sent = false;
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      try { c.destroy(); } catch { /* already gone */ }
      resolve();
    };
    const deadline = setTimeout(settle, deadlineMs);
    c.setTimeout(idleMs, () => {
      if (!sent) {
        sent = true;
        try { c.write(frame); } catch { /* socket may already be gone */ }
      }
      setTimeout(settle, settleMs);
    });
    c.on("error", (e) => {
      clearTimeout(deadline);
      c.destroy();
      reject(e);
    });
    c.on("data", () => {
      // discard queued bytes
    });
    c.on("connect", () => {
      c.write(JSON.stringify({ type: "auth", token }) + "\n");
    });
    c.on("close", () => {
      clearTimeout(deadline);
      settle();
    });
  });

  return requestId;
}

/**
 * Pause a resolved session by freezing its process (SIGSTOP). The session
 * stays alive and can be resumed with SIGCONT.
 */
export async function pauseSession(
  s: SessionInfo,
  deps: {
    /** Signal delivery; injectable so tests can stub. */
    kill?: (pid: number, signal: NodeJS.Signals) => void;
  } = {},
): Promise<{ success: boolean; message: string; data?: Record<string, unknown> }> {
  console.log("[pause] pauseSession: session=%s pid=%d online=%s", sessionLabel(s), s.pid, s.online);
  if (!s.online) {
    console.log("[pause] offline guard: session offline, nothing to pause");
    return {
      success: false,
      message: `Session ${sessionLabel(s)} is offline; nothing to pause. (Only active sessions can be paused.)`,
    };
  }
  const kill = deps.kill ?? ((pid, signal) => process.kill(pid, signal));
  try {
    console.log("[pause] sending SIGSTOP to pid %d", s.pid);
    kill(s.pid, "SIGSTOP");
    console.log("[pause] SIGSTOP delivered to pid %d", s.pid);
    return {
      success: true,
      message: `Paused session ${sessionLabel(s)} (pid ${s.pid}) — process frozen; resume with SIGCONT.`,
      data: { sessionId: s.sessionId, pid: s.pid, name: sessionLabel(s), pause: "sigstop" },
    };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.log("[pause] SIGSTOP failed for pid %d: %s", s.pid, reason);
    return {
      success: false,
      message: `Could not pause session ${sessionLabel(s)} (pid ${s.pid}): ${reason}.`,
    };
  }
}
export async function unpauseSession(
  s: SessionInfo,
  deps: {
    kill?: (pid: number, signal: NodeJS.Signals) => void;
  } = {},
): Promise<{ success: boolean; message: string; data?: Record<string, unknown> }> {
  if (!s.online) {
    return {
      success: false,
      message: `Session ${sessionLabel(s)} is offline; nothing to unpause. (Only active sessions can be unpaused.)`,
    };
  }
  const kill = deps.kill ?? ((pid, signal) => process.kill(pid, signal));
  try {
    kill(s.pid, "SIGCONT");
    return {
      success: true,
      message: `Unpaused session ${sessionLabel(s)} (pid ${s.pid}).`,
      data: { sessionId: s.sessionId, pid: s.pid, name: sessionLabel(s), unpause: "sigcont" },
    };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return { success: false, message: `Could not unpause session ${sessionLabel(s)} (pid ${s.pid}): ${reason}.` };
  }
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
  deps?: { kill?: (pid: number, signal: NodeJS.Signals) => void; timeoutMs?: number },
): Promise<string> {
  const kill = deps?.kill ?? ((pid, signal) => process.kill(pid, signal));
  const timeoutMs = deps?.timeoutMs ?? DELIVER_TIMEOUT_MS;
  if (s.stopped) {
    try { kill(s.pid, "SIGCONT"); } catch { /* best-effort; don't block delivery */ }
  }
  if (!s.messagingSocketPath) throw new Error(`Session ${s.pid} has no messaging socket.`);
  const token = await peerToken(s.pid);
  if (!token) throw new Error(`No peer token found for pid ${s.pid}.`);

  // Claude Code wraps a cross-session message in its own
  // <cross-session-message from-name=... from-mode=...> envelope on arrival,
  // taken from the sender's socket. Wrapping again here would nest a second,
  // hardcoded name inside the real one — receivers then attribute the message
  // to this CLI instead of to the session that actually sent it. Send plain
  // text, stripping any envelope the caller included.
  const body = message.replace(/<\/?cross-session-message[^>]*>/g, "").trim();
  const msg = { msgV: 1, msg_id: msgId, type: "user", message: { role: "user", content: body }, priority: "next" };
  const payload = JSON.stringify({ type: "auth", token }) + "\n" + JSON.stringify(msg) + "\n";
  await writeLine(s.messagingSocketPath, payload, timeoutMs);
  return msgId;
}
