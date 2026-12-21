import { lstatSync } from "node:fs";
import { resolve } from "node:path";
import { aiTool } from "../../../../scripts/index";
import { appendPrompt, appendPromptHistory, findSessions, readSessions, SessionInfo } from "../../../../lib/sessions";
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

export async function POST(request: Request): Promise<Response> {
  let body: any = {};
  try {
    body = await request.json();
  } catch {
    body = {};
  }
  const name = String(body?.name || "").trim();
  const message = String(body?.message || "").trim();
  const image = typeof body?.image === "string" && isUploaded(body.image) ? body.image : undefined;
  if (!name || !message) {
    return Response.json({ success: false, error: "missing name or message" }, { status: 400 });
  }
  const fullMessage = socketMessage(message, image);
  try {
    // Claude Code records typed prompts in the transcript and its history itself.
    const live = await resolveSession(name).catch(() => null);
    if (live?.online) {
      // A frozen process cannot read its terminal; talk thaws it on delivery,
      // so the terminal path has to as well.
      if (live.stopped) {
        try {
          process.kill(live.pid, "SIGCONT");
        } catch {
          // best-effort: a failed paste falls back to talk below
        }
      }
      const typed = await typeIntoTerminal(live.pid, terminalImageText(message, image));
      if (typed === "sent") {
        return Response.json({ success: true, data: { via: "terminal", pid: live.pid } });
      }
      if (typed === "unsubmitted") {
        return Response.json(
          { success: false, error: "the message was typed into the session's terminal but Enter was not accepted" },
          { status: 502 },
        );
      }
    }

    const target = await resolveTalkTarget(name);
    const result = await aiTool.execute({ command: "talk", target, message: fullMessage, "one-way": true });

    // Record the submitted prompt best-effort so it feeds `use-code-cli
    // prompts` and Claude Code's up-arrow history. Neither write touches the
    // chat-window rendering (the transcript entry is marked promptHistoryOnly),
    // and either failing must not fail the send.
    try {
      const session = await resolveSession(name);
      if (session) {
        await appendPrompt(session, fullMessage);
        await appendPromptHistory(session, fullMessage);
      }
    } catch {
      // ignore: recording is best-effort
    }

    const ok = (result as any)?.success !== false;
    return Response.json({ success: ok, data: result });
  } catch (e) {
    return Response.json({ success: false, error: String(e) }, { status: 500 });
  }
}
