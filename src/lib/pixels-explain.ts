/**
 * `pixels --explain`: ask a live `explain-image` session to describe an image.
 *
 * The session is a normal Claude Code session (created with `session-create`,
 * reused when it already exists so the conversation carries over). The image is
 * pasted into the session as an image, the way a person drags a file in: the
 * path alone goes in as one bracketed paste through `pty-input`, which Claude
 * Code turns into an `[Image #N]` attachment (a top-level image block), then the
 * question is pasted and submitted with Enter. Pasting the path inside the
 * question would leave it as text, and the session would have to Read the file:
 * some models never see an image that arrives as a Read tool result.
 *
 * The reply is read from the session's transcript, not the terminal screen:
 * the screen shows a spinner and the banner, the transcript holds the actual
 * assistant text.
 *
 * Every step goes through `aiTool.execute` (session-create, session, pty-input)
 * rather than importing the commands or their libs directly.
 */
import { readFile, stat } from "node:fs/promises";
import { bracketedPaste, PASTE_SETTLE_MS } from "./bracketed-paste";
import { resolvePath } from "./state-paths";

/** The session that answers `pixels --explain`; reused across calls. */
const EXPLAIN_SESSION_NAME = "explain-image";

const EXPLAIN_TIMEOUT_MS = 60_000;
const POLL_MS = 1_000;

/** The question submitted after the image; short on purpose, the session is a whole agent. */
export const EXPLAIN_QUESTION = "Explain this image: describe what it shows in a few plain sentences.";

export interface ExplainResult {
  ok: boolean;
  path: string;
  session: string;
  sessionId?: string;
  /** The session's reply; undefined when it never answered. */
  reply?: string;
  /** True when the wait ended before the session answered. */
  timedOut?: boolean;
  error?: string;
}

/** What `session <id> --json` reports that the explain flow needs. */
interface SessionLookup {
  /** The pty job hosting the session, when it runs in one. */
  jobId?: string;
  transcriptPath?: string;
  /** The session's live status (idle, busy, ...), when known. */
  status?: string;
}

export interface ExplainDeps {
  createSession?: (args: { name: string }) => Promise<{ success: boolean; data?: { sessionId?: string }; message?: string }>;
  lookupSession?: (sessionId: string) => Promise<SessionLookup>;
  /** Paste the image into the session's input, without submitting it. */
  pasteImage?: (input: { jobId: string; path: string }) => Promise<{ success: boolean; message?: string }>;
  submit?: (input: { jobId: string; text: string }) => Promise<{ success: boolean; message?: string }>;
  readTranscript?: (sessionId: string) => Promise<string | undefined>;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  pollMs?: number;
}

type CommandResult = { success?: boolean; message?: string; data?: any } | undefined;

/**
 * Run a use-code-cli command in-process. Imported on call: this module is
 * loaded by the pixels command, which the registry behind aiTool loads too.
 */
async function execute(command: string, args: Record<string, unknown>): Promise<CommandResult> {
  const { aiTool } = await import("../scripts/index");
  return (await aiTool.execute({ command, ...args } as any)) as CommandResult;
}

/** The session's pty job and transcript, from `session <id> --json`. */
async function lookupSessionViaCli(sessionId: string): Promise<SessionLookup> {
  const r = await execute("session", { target: sessionId, json: true });
  if (!r || r.success === false) return {};
  const jobId = r.data?.pty?.jobId;
  const path = r.data?.transcriptPath;
  const status = r.data?.status;
  return {
    jobId: jobId ? String(jobId) : undefined,
    transcriptPath: path ? String(path) : undefined,
    status: status ? String(status) : undefined,
  };
}

/** One transcript line's assistant text, if it is an assistant text block. */
export function assistantTextOf(line: string): string | undefined {
  let entry: any;
  try {
    entry = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (entry?.type !== "assistant") return undefined;
  const content = entry?.message?.content;
  if (typeof content === "string") return content.trim() || undefined;
  if (!Array.isArray(content)) return undefined;
  const text = content
    .filter((b: any) => b?.type === "text" && typeof b.text === "string")
    .map((b: any) => b.text)
    .join("\n")
    .trim();
  return text || undefined;
}

/** The last assistant text in a transcript. */
export function lastAssistantText(transcript: string): string | undefined {
  let last: string | undefined;
  for (const line of transcript.split("\n")) {
    const text = assistantTextOf(line);
    if (text) last = text;
  }
  return last;
}

/**
 * Wait for the reply: the last assistant text written after `offset` (the
 * transcript's length when the question was sent), taken only once the session
 * is no longer busy or waiting (a permission prompt is still mid-turn). Text
 * written mid-turn (such as "Let me look at the image") is not the
 * explanation. An unknown status does not block the reply.
 */
async function waitForReply(
  sessionId: string,
  offset: number,
  deps: ExplainDeps,
  timeoutMs: number,
): Promise<{ reply?: string; timedOut: boolean }> {
  const sleep = deps.sleep ?? Bun.sleep;
  const read = deps.readTranscript ?? readSessionTranscript;
  const lookup = deps.lookupSession ?? lookupSessionViaCli;
  const pollMs = deps.pollMs ?? POLL_MS;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(pollMs);
    const transcript = await read(sessionId);
    const latest = transcript ? lastAssistantText(transcript.slice(offset)) : undefined;
    if (!latest) continue;
    const { status } = await lookup(sessionId);
    if (status !== "busy" && status !== "waiting") return { reply: latest, timedOut: false };
  }
  return { timedOut: true };
}

/** A session's transcript path never changes once known; saves a `session` lookup per poll. */
const transcriptPaths = new Map<string, string>();

/** The session's transcript text, or undefined when no transcript exists yet. */
async function readSessionTranscript(sessionId: string): Promise<string | undefined> {
  let transcriptPath = transcriptPaths.get(sessionId);
  if (!transcriptPath) {
    transcriptPath = (await lookupSessionViaCli(sessionId)).transcriptPath;
    if (!transcriptPath) return undefined;
    transcriptPaths.set(sessionId, transcriptPath);
  }
  return readFile(transcriptPath, "utf8").catch(() => undefined);
}

/** The line telling the caller how to keep the conversation going. */
export const FOLLOW_UP_HINT = `More detail? Ask the explain-image session: use-code-cli talk ${EXPLAIN_SESSION_NAME} "your question"`;

export async function explainImage(
  imagePath: string,
  deps: ExplainDeps = {},
): Promise<ExplainResult> {
  const path = resolvePath(imagePath);
  const isFile = await stat(path).then((s) => s.isFile(), () => false);
  if (!isFile) {
    return { ok: false, path, session: EXPLAIN_SESSION_NAME, error: `Image not found: ${path}` };
  }

  const create = deps.createSession ?? (async (args) => (await execute("session-create", args)) as any);
  const created = await create({ name: EXPLAIN_SESSION_NAME });
  if (created && created.success === false) {
    return { ok: false, path, session: EXPLAIN_SESSION_NAME, error: created.message ?? "Failed to open the explain-image session" };
  }
  const sessionId = created?.data?.sessionId;
  if (!sessionId) {
    return { ok: false, path, session: EXPLAIN_SESSION_NAME, error: "session-create returned no session id" };
  }

  const { jobId } = await (deps.lookupSession ?? lookupSessionViaCli)(sessionId);
  if (!jobId) {
    return {
      ok: false,
      path,
      session: EXPLAIN_SESSION_NAME,
      sessionId,
      error: `The explain-image session is not running yet; try again, or talk to it: use-code-cli talk ${EXPLAIN_SESSION_NAME} "explain ${path}"`,
    };
  }

  // Only text written after this point can be the reply.
  const readTranscript = deps.readTranscript ?? readSessionTranscript;
  const offset = ((await readTranscript(sessionId)) ?? "").length;

  // The path alone, as its own paste, so Claude Code attaches it as an image;
  // a question sent before the paste settles would join it and the path stays text.
  const pasteImage = deps.pasteImage ?? (async ({ jobId, path }) => {
    const r = await execute("pty-input", { jobId, data: bracketedPaste(path) });
    await (deps.sleep ?? Bun.sleep)(PASTE_SETTLE_MS);
    return { success: r?.success !== false, message: r?.message };
  });
  const pasted = await pasteImage({ jobId, path });
  if (!pasted.success) {
    return { ok: false, path, session: EXPLAIN_SESSION_NAME, sessionId, error: pasted.message ?? "The image paste was not accepted" };
  }

  const submit = deps.submit ?? (async ({ jobId, text }) => {
    const r = await execute("pty-input", { jobId, data: text, enter: true });
    return { success: r?.success !== false, message: r?.message };
  });
  const submitted = await submit({ jobId, text: EXPLAIN_QUESTION });
  if (!submitted.success) {
    return { ok: false, path, session: EXPLAIN_SESSION_NAME, sessionId, error: submitted.message ?? "The question was not accepted" };
  }

  const timeoutMs = deps.timeoutMs ?? EXPLAIN_TIMEOUT_MS;
  const { reply, timedOut } = await waitForReply(sessionId, offset, deps, timeoutMs);
  if (timedOut) {
    return { ok: false, path, session: EXPLAIN_SESSION_NAME, sessionId, timedOut: true, error: `No reply within ${Math.round(timeoutMs / 1000)}s; the session may still be thinking` };
  }
  return { ok: true, path, session: EXPLAIN_SESSION_NAME, sessionId, reply };
}
