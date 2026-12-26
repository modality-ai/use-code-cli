import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { aiTool } from "../../../../scripts/index";
import { talkCommand } from "../../../../scripts/commands/talk";
import type { WebSendInternal } from "../../../../lib/reply-send";
import { appendPrompt, appendPromptHistory, findSessions, readSessions, SessionInfo, sessionOfProcess, transcriptPath } from "../../../../lib/sessions";
import { forgetSend, sendStates } from "../../../../lib/send-hold";
import { pickBestSession, resolveSessionTarget } from "../../session/[name]/session-data";
import { imageMarker } from "../../../../lib/image-attach-text";
import { isUploaded } from "../../../../lib/uploads";
import { listJobs } from "../../../../lib/pty";

type SubmitResult = { success?: boolean; data?: { submitted?: false } };

/** What talk gets: the upload rides as an `[image: …]` marker, which talk turns into a Read instruction. */
export function socketMessage(message: string, image?: string): string {
  return image ? `${message}\n\n[image: ${image}]` : message;
}

/** lstat, like the upload-list file route: a symlink in the uploads dir is never an upload. */
function isUploadedFile(path: string): boolean {
  if (!isUploaded(path)) return false;
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * What the terminal gets: Claude Code turns a pasted line that is an image path
 * into a real image block, but only for the bare path - an `[image: …]` marker
 * stays text. So each marker naming an uploaded image becomes that path, one
 * after the text. The socket/talk path keeps the marker, where it makes the model
 * Read the file. Other markers and text are kept; the result is trimmed.
 */
export function terminalImageText(message: string, image?: string): string {
  const paths = new Map<string, string>();
  const addPath = (path: string) => {
    if (!paths.has(resolve(path))) paths.set(resolve(path), path);
  };
  const text = message
    .replace(imageMarker(), (original, token: string) => {
      const path = token.trim();
      if (!isUploadedFile(path)) return original;
      addPath(path);
      return "";
    })
    .trim();
  if (image && isUploadedFile(image)) addPath(image);
  if (paths.size === 0) return text;
  return [text, ...paths.values()].filter(Boolean).join("\n");
}

interface TerminalDeps {
  listJobs?: typeof listJobs;
  /** Submits text through `pty-input --enter`; tests pass a stub. */
  submit?: (jobId: string, text: string) => Promise<SubmitResult>;
}

async function submitViaPtyInput(jobId: string, text: string): Promise<SubmitResult> {
  return (await aiTool.execute({ command: "pty-input", jobId, data: text, enter: true })) as SubmitResult;
}

/**
 * Type the message into the session's use-code-cli terminal, the way the user
 * would (`pty-input --enter`).
 *
 * This is why the web chat prefers the terminal. A message on the messaging
 * socket reaches Claude Code as a peer's message, not the user's, so after an
 * interrupt every such message keeps the "the user has not written since"
 * reminder alive and the model declines to act on it. Typed input is the user.
 * Only the web chat may do this: it is the user typing. Agent-to-agent talk
 * stays on the socket, or a peer would speak with the user's voice.
 *
 * Returns "no-terminal" when the session has no live terminal, so the caller
 * can fall back to talk; "failed" when the paste itself was refused (nothing
 * was typed, so falling back is safe); "unsubmitted" when the text is in the
 * input box but Enter was not accepted (falling back would send it twice).
 */
export async function typeIntoTerminal(
  pid: number,
  text: string,
  deps: TerminalDeps = {},
): Promise<"sent" | "no-terminal" | "failed" | "unsubmitted"> {
  const jobs = await (deps.listJobs ?? listJobs)();
  const job = jobs.find((j) => j.live && j.pid === pid && j.controlPath);
  if (!job) return "no-terminal";

  const result = await (deps.submit ?? submitViaPtyInput)(job.jobId, text);
  if (result?.success === true) return "sent";
  return result?.data?.submitted === false ? "unsubmitted" : "failed";
}

/**
 * The page sends a session's display name, but the talk command matches against
 * live session files whose stored name may be a derived pid-name. Resolve the
 * display name to a concrete pid/sessionId when possible, falling back to the
 * original name.
 */
async function resolveSession(name: string): Promise<SessionInfo | null> {
  let all = await readSessions(false);
  let matches = findSessions(all, name);
  if (matches.length === 0) {
    all = await readSessions(true);
    matches = findSessions(all, name);
  }
  return pickBestSession(matches);
}

export async function resolveTalkTarget(
  name: string,
  readSessionsFn?: (includeOffline: boolean) => Promise<any[]>,
): Promise<string> {
  try {
    const resolved = await resolveSessionTarget(name, readSessionsFn);
    if (resolved) return resolved;
  } catch {
    // fall through with the original name
  }
  return name;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The page's send id when it is a UUID, else a fresh one: never taken on trust. */
export function acceptSendId(value: unknown): string {
  return typeof value === "string" && UUID_RE.test(value.trim()) ? value.trim().toLowerCase() : randomUUID();
}

/** How a send went: typed into the terminal, sent on the socket, or held in the queue. */
type SendOutcome = "terminal" | "sent" | "held";

interface Answer {
  status: number;
  body: { success: boolean; sendId: string; outcome?: SendOutcome | "unsubmitted"; afterLine?: number; repeat?: true; error?: string; data?: unknown };
}

/** A bounded, insertion-ordered memory: the oldest ids go first. */
class Recent<V> {
  private map = new Map<string, V>();
  constructor(private max: number) {}
  get(k: string) { return this.map.get(k); }
  has(k: string) { return this.map.has(k); }
  set(k: string, v: V) {
    this.map.delete(k);
    this.map.set(k, v);
    while (this.map.size > this.max) this.map.delete(this.map.keys().next().value!);
  }
  clear() { this.map.clear(); }
}

/** Send ids this server process already settled (sent, typed, held, or unsubmitted). */
const settled = new Recent<Answer>(1000);
/** Send ids whose note is already in a transcript (whose session id is kept), so
 *  a retry adds no second one there. */
const noted = new Recent<string>(1000);
/** Sends in progress: a second request with the same id waits for the first. */
const inflight = new Map<string, Promise<Answer>>();

/** For tests: forget every remembered id. */
export function resetSendIds(): void {
  settled.clear();
  noted.clear();
  inflight.clear();
}

/**
 * What the transcript already says about a send id: our note for it, and a
 * peer message Claude Code recorded under it (user line or queued prompt).
 * Survives a server restart, unlike the in-process memory.
 */
async function transcriptSendState(path: string | undefined, id: string): Promise<{ noted: boolean; delivered: boolean }> {
  const out = { noted: false, delivered: false };
  if (!path) return out;
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    return out;
  }
  if (!text.includes(id)) return out;
  for (const line of text.split("\n")) {
    if (!line.includes(id)) continue;
    let o: any;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    if (o?.promptHistoryOnly === true && o.webSendId === id) out.noted = true;
    const origin = o?.type === "attachment" ? o.attachment?.origin : o?.origin;
    if (origin?.kind === "peer" && origin.msg_id === id) out.delivered = true;
  }
  return out;
}

/**
 * The number the next transcript line will get, counted as entry ids are: by
 * non-empty lines, an unfinished last one included. A message typed now is
 * recorded there or later. 0 without a transcript, undefined if unreadable.
 */
async function nextLine(session: SessionInfo, transcriptPathFn: typeof transcriptPath): Promise<number | undefined> {
  try {
    const path = await transcriptPathFn(session);
    return path ? (await readFile(path, "utf8")).split("\n").filter(Boolean).length : 0;
  } catch {
    return undefined;
  }
}

export interface TalkRouteDeps {
  resolveSession?: (name: string) => Promise<SessionInfo | null>;
  typeIntoTerminal?: (pid: number, text: string) => Promise<"sent" | "no-terminal" | "failed" | "unsubmitted">;
  resolveTalkTarget?: (name: string) => Promise<string>;
  /** talk with the internal send id and note hook; the real one goes through talkCommand.create. */
  talk?: (args: { target: string; message: string; "one-way": true; force: false }, internal: WebSendInternal) => Promise<unknown>;
  appendPrompt?: typeof appendPrompt;
  appendPromptHistory?: typeof appendPromptHistory;
  transcriptPath?: typeof transcriptPath;
  kill?: (pid: number, signal: NodeJS.Signals) => void;
}

const UNSUBMITTED = "the message was typed into the session's terminal but Enter was not accepted";

/**
 * One web chat send. Socket path order: our note (with the send id) first,
 * then delivery or queueing under that same id as msg_id, so the reader can
 * show the peer message as the person's own. A send id is acted on once: a
 * repeat of a settled id (this process, the hold queue, or the transcript)
 * answers with the earlier outcome; only a real failure may be sent again. A
 * held send is not settled by memory: the queue on disk says what became of it.
 */
export async function handleTalk(body: any, deps: TalkRouteDeps = {}): Promise<Answer> {
  // The process the page shows comes first: after /clear it has another session
  // id, which the page may not know yet.
  const name = (await sessionOfProcess(body?.process))?.sessionId ?? String(body?.name || "").trim();
  const message = String(body?.message || "").trim();
  const image = typeof body?.image === "string" && isUploaded(body.image) ? body.image : undefined;
  const sendId = acceptSendId(body?.sendId);
  if (!name || !message) {
    return { status: 400, body: { success: false, sendId, error: "missing name or message" } };
  }
  const earlier = settled.get(sendId);
  if (earlier && earlier.body.outcome !== "held") return { status: earlier.status, body: { ...earlier.body, repeat: true } };
  const running = inflight.get(sendId);
  if (running) {
    const first = await running;
    return { status: first.status, body: { ...first.body, repeat: true } };
  }
  const work = sendOnce(name, message, image, sendId, deps);
  inflight.set(sendId, work);
  try {
    return await work;
  } finally {
    inflight.delete(sendId);
  }
}

async function sendOnce(name: string, message: string, image: string | undefined, sendId: string, deps: TalkRouteDeps): Promise<Answer> {
  const resolveSessionFn = deps.resolveSession ?? resolveSession;
  const typeFn = deps.typeIntoTerminal ?? ((pid: number, text: string) => typeIntoTerminal(pid, text));
  const appendPromptFn = deps.appendPrompt ?? appendPrompt;
  const appendHistoryFn = deps.appendPromptHistory ?? appendPromptHistory;
  const transcriptPathFn = deps.transcriptPath ?? transcriptPath;
  const fullMessage = socketMessage(message, image);
  const settle = (answer: Answer): Answer => {
    settled.set(sendId, answer);
    return answer;
  };
  const ok = (outcome: SendOutcome, data: unknown): Answer => ({ status: 200, body: { success: true, sendId, outcome, data } });

  try {
    const live = await resolveSessionFn(name).catch(() => null);

    const repeat = (a: Answer): Answer => ({ ...settle(a), body: { ...a.body, repeat: true } });
    // Already handled, maybe before this process started: the message stands in
    // the transcript, or the queue knows it.
    if (live) {
      const state = await transcriptSendState(await transcriptPathFn(live).catch(() => undefined), sendId);
      if (state.noted) noted.set(sendId, live.sessionId);
      if (state.delivered) return repeat(ok("sent", { pid: live.pid }));
    }
    const wasHeld = settled.get(sendId)?.body.outcome === "held";
    const queue = (await sendStates())[sendId];
    if (queue === "queued") return repeat(ok("held", { held: true, queueId: sendId }));
    // Held, and gone from the queue without a trace: that is a delivery the
    // transcript does not show yet. Sending again would double it.
    if (!queue && wasHeld) return repeat(ok("sent", {}));
    // Failed or discarded: this is the person's Retry, a real send.
    if (queue) await forgetSend(sendId);

    // Claude Code records typed prompts in the transcript and its history itself.
    if (live?.online) {
      // A frozen process cannot read its terminal; talk thaws it on delivery,
      // so the terminal path has to as well.
      if (live.stopped) {
        try {
          (deps.kill ?? process.kill)(live.pid, "SIGCONT");
        } catch {
          // best-effort: a failed paste falls back to talk below
        }
      }
      // A typed message cannot carry our id, so the page finds it by order:
      // the first message of the person's own from this line on.
      const line = await nextLine(live, transcriptPathFn);
      const afterLine = line === undefined ? {} : { afterLine: line };
      const typed = await typeFn(live.pid, terminalImageText(message, image));
      if (typed === "sent") {
        const answer = ok("terminal", { via: "terminal", pid: live.pid, sessionId: live.sessionId });
        return settle({ ...answer, body: { ...answer.body, ...afterLine } });
      }
      if (typed === "unsubmitted") {
        // The text is in the input box: a repeat must not type it again.
        return settle({ status: 502, body: { success: false, sendId, outcome: "unsubmitted", ...afterLine, error: UNSUBMITTED, data: { sessionId: live.sessionId } } });
      }
    }

    const target = await (deps.resolveTalkTarget ?? resolveTalkTarget)(name);
    let recordedFor: { cwd: string; sessionId: string } | undefined;
    const result: any = await (deps.talk ?? ((args, internal) => talkCommand.create!({ internal })(args)))(
      { target, message: fullMessage, "one-way": true, force: false },
      {
        msgId: sendId,
        // The note goes in before the message, so the reader has the id when
        // Claude Code records it. A failed note only costs the label.
        beforeSend: async (session) => {
          recordedFor = session;
          if (noted.get(sendId) === session.sessionId) return;
          const line = await appendPromptFn(session, fullMessage, { webSendId: sendId });
          if (line !== undefined) noted.set(sendId, session.sessionId);
        },
      },
    );

    if (result?.success === false) {
      return { status: 200, body: { success: false, sendId, data: result } };
    }
    const answer = settle(ok(result?.data?.held ? "held" : "sent", result));
    // The up-arrow history, once, and only for a send that did not fail.
    try {
      const session = recordedFor ?? (await resolveSessionFn(name));
      if (session) await appendHistoryFn(session, fullMessage);
    } catch {
      // ignore: recording is best-effort
    }
    return answer;
  } catch (e) {
    return { status: 500, body: { success: false, sendId, error: String(e) } };
  }
}

export async function POST(request: Request): Promise<Response> {
  let body: any = {};
  try {
    body = await request.json();
  } catch {
    body = {};
  }
  const { status, body: out } = await handleTalk(body);
  return Response.json(out, { status });
}
