import { createHash } from "node:crypto";
import { copyFileSync, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { type CLICommand } from "modality-cli-kit";
import { z } from "zod";
import { MAX_UPLOAD_BYTES } from "../../config/constants";
import { imageMarker, readInstruction } from "../../lib/image-attach-text";
import { ancestorPids, liveSessions, type LiveSession } from "../../lib/peer";
import { sendWithReply, type WebSendInternal } from "../../lib/reply-send";
import { ambiguousSessionMessage, chooseSessionMessage } from "../../lib/session-candidates";
import { readStdinMessageOrUndefined } from "../../lib/talk-argv";
import { sessionLabel as label } from "../../lib/sessions";
import { ensureUploadsDir, isUploaded, uploadsDir } from "../../lib/uploads";
import { homeDir } from "../../lib/state-paths";

const TalkArgsSchema = z.object({
  target: z
    .string()
    .optional()
    .describe("Session name, pid, or sessionId — omit to use the only active session"),
  message: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Message to deliver to the session's agent. For literal text use '--- <message>' or stdin: the shell still expands $VAR, backticks and ! in unquoted words.",
    ),
  // Quoted, kebab-case key: the CLI normalises camelCase fields to `--kebab-case`
  // flags, so a camelCase key here would never receive the flag's value.
  "one-way": z
    .boolean()
    .optional()
    .describe("Send the message exactly as written — no reply instruction appended."),
  "in-reply-to": z
    .string()
    .optional()
    .describe(
      "msg_id of the message this answers — recorded so the same session cannot answer it twice",
    ),
  force: z
    .boolean()
    .optional()
    .default(false)
    .describe("Send even when this session already answered --in-reply-to"),
});

export type TalkArgs = z.infer<typeof TalkArgsSchema>;

export interface TalkDeps {
  liveSessions?: () => Promise<LiveSession[]>;
  ancestorPids?: () => Set<number>;
  readStdinMessageOrUndefined?: () => Promise<string | undefined>;
  sendWithReply?: (args: {
    session: LiveSession;
    message: string;
    sessions: LiveSession[];
    oneWay?: boolean;
    inReplyTo?: string;
    force?: boolean;
    internal?: WebSendInternal;
  }) => Promise<{ success: boolean; message: string }>;
  label?: (session: LiveSession) => string;
  uploadsDir?: () => string;
  /**
   * The web chat route's send id and note hook. Only code passes deps (via
   * create), so no CLI option or aiTool argument can set them.
   */
  internal?: WebSendInternal;
}

const IMAGE_EXT = "png|jpe?g|gif|webp|bmp";
const IMAGE_FILE = new RegExp(`\\.(?:${IMAGE_EXT})$`, "i");

/**
 * Spans the scan must skip: fenced code, inline code, URLs, quoted text and
 * blockquote lines. A message that talks ABOUT a path must stay text.
 * Single quotes count only as a pair outside words, so "don't" is no quote.
 */
const PROTECTED_SPAN = new RegExp(
  [
    "(```|~~~)[\\s\\S]*?(?:\\1|(?![\\s\\S]))",
    "`[^`\\n]*`",
    "[a-z][\\w+.-]*:\\/\\/\\S+",
    "\"[^\"\\n]*\"",
    "\u201c[^\u201d\\n]*\u201d",
    "(?<!\\w)'[^'\\n]*'(?!\\w)",
    "^[ \\t]*>.*$",
  ].join("|"),
  "gim",
);

/**
 * An image path token: absolute, ~/, ./, ../ or bare relative; no spaces.
 * An optional leading `@` (the Claude Code mention form) is matched and dropped
 * on upload, since the receiver reads `@path` as plain text. `user@host.png`
 * stays text: the `@` there follows a word character.
 */
const IMAGE_PATH = new RegExp(
  `(?<![\\w./~:@%+=-])@?((?:~|\\.{1,2})?\\/?(?:[\\w.@%+=-]+\\/)*[\\w.@%+=-]+\\.(?:${IMAGE_EXT}))(?![\\w/-]|\\.\\w)`,
  "gi",
);

/** Splits text into marker and plain segments, so plain paths are scanned only between markers. */
function* markerSegments(text: string): Generator<{ marker?: string; text: string }> {
  let last = 0;
  for (const m of text.matchAll(imageMarker())) {
    yield { text: text.slice(last, m.index) };
    yield { marker: m[1], text: m[0] };
    last = m.index + m[0].length;
  }
  yield { text: text.slice(last) };
}

/**
 * The resolved path of an image file `token` names, within the upload size cap.
 * Uploads are served through the tunnel, so the extension is checked on the
 * real path too: a `shot.png` symlink to a key file must not pass.
 */
function existingImage(token: string): string | undefined {
  const expanded = token === "~" || token.startsWith("~/") ? join(homeDir(), token.slice(1)) : token;
  const abs = resolve(expanded);
  try {
    const st = statSync(abs);
    if (!st.isFile() || st.size > MAX_UPLOAD_BYTES) return undefined;
    return IMAGE_FILE.test(abs) && IMAGE_FILE.test(realpathSync(abs)) ? abs : undefined;
  } catch {
    return undefined;
  }
}

/** Copies a file into uploads under its content hash; the same bytes reuse one copy. */
function uploadByHash(source: string, dir: string): string {
  const bytes = readFileSync(source);
  const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
  const dest = join(dir, `${hash}${extname(source).toLowerCase()}`);
  if (!existsSync(dest)) copyFileSync(source, dest);
  return dest;
}

/**
 * Outside protected spans, turns each existing image path and each
 * `[image: <path>]` marker naming an existing image into an
 * `[image: <uploaded>]` marker, then appends one Read instruction. A missing or
 * unreadable file stays as written, as does everything when uploads is unusable.
 */
function attachImagePaths(message: string, dir: () => string): string {
  const uploaded = new Map<string, string>();
  let uploadsRoot: string | undefined;
  /** The uploaded path for `token`, or undefined to leave the text as written. */
  const upload = (token: string): string | undefined => {
    const source = existingImage(token);
    if (!source) return undefined;
    try {
      uploadsRoot ??= ensureUploadsDir(dir());
      // A path already in uploads (e.g. the web page's upload) is used in place: no second copy.
      const dest = uploaded.get(source) ?? (isUploaded(source) ? source : uploadByHash(source, uploadsRoot));
      uploaded.set(source, dest);
      return dest;
    } catch {
      return undefined;
    }
  };
  const marker = (token: string, original: string) => {
    const dest = upload(token);
    return dest === undefined ? original : `[image: ${dest}]`;
  };
  const convert = (text: string) => {
    let out = "";
    for (const seg of markerSegments(text)) {
      out += seg.marker === undefined
        ? seg.text.replace(IMAGE_PATH, (match: string, token: string) => marker(token, match))
        : marker(seg.marker, seg.text);
    }
    return out;
  };

  let out = "";
  let last = 0;
  for (const span of message.matchAll(PROTECTED_SPAN)) {
    out += convert(message.slice(last, span.index)) + span[0];
    last = span.index + span[0].length;
  }
  out += convert(message.slice(last));

  const paths = [...new Set(uploaded.values())];
  if (paths.length === 0) return message;
  return `${out}\n\n${readInstruction(paths)}`;
}

function findTargets(sessions: LiveSession[], target: string): LiveSession[] {
  return sessions.filter(
    (s) =>
      String(s.pid) === target ||
      s.sessionId === target ||
      s.name === target,
  );
}

/** Every live session except the one that launched this CLI. */
function autoTargets(sessions: LiveSession[], ancestors: Set<number>): LiveSession[] {
  return sessions.filter((s) => !ancestors.has(s.pid));
}

async function talk(args: TalkArgs, deps?: TalkDeps) {
  const internal = deps?.internal;
  const liveSessionsFn = deps?.liveSessions ?? liveSessions;
  const ancestorPidsFn = deps?.ancestorPids ?? ancestorPids;
  const readStdinFn = deps?.readStdinMessageOrUndefined ?? readStdinMessageOrUndefined;
  const sendWithReplyFn = deps?.sendWithReply ?? sendWithReply;
  const labelFn = deps?.label ?? label;

  const sessions = await liveSessionsFn();
  let { target, message } = args;
  const inReplyTo = args["in-reply-to"];

  // `talk "hello"` parses as a lone target. When it names no session it is the
  // message, and the target is picked automatically; when it does name one the
  // message comes from piped stdin, read below once the session is resolved.
  if (
    message === undefined &&
    target !== undefined &&
    findTargets(sessions, target).length === 0
  ) {
    message = target;
    target = undefined;
  }

  let session: LiveSession | undefined;
  if (target !== undefined) {
    const matches = findTargets(sessions, target);
    if (matches.length > 1) {
      return {
        success: false,
        message: ambiguousSessionMessage(target, matches, labelFn),
      };
    }
    session = matches[0];
    if (!session) {
      return {
        success: false,
        message: `No active session matches "${target}". Try: use-code-cli sessions`,
      };
    }
  } else {
    const ancestors = ancestorPidsFn();
    const candidates = autoTargets(sessions, ancestors);
    if (candidates.length > 1) {
      return {
        success: false,
        message: chooseSessionMessage(
          `${candidates.length} active sessions — add a target`,
          candidates,
          labelFn,
        ),
      };
    }
    session = candidates[0];
    if (!session) {
      return {
        success: false,
        message:
          sessions.length > 0
            ? "No other active sessions (the sender is the only one). Try: use-code-cli sessions"
            : "No active sessions. Try: use-code-cli sessions",
      };
    }
  }

  if (message === undefined) {
    // Piped or heredoc stdin carries the message when the argument is omitted;
    // on a terminal or blank input there is nothing to read.
    message = await readStdinFn();
    if (message === undefined) {
      return {
        success: false,
        message:
          target !== undefined
            ? `Message required. Usage: use-code-cli talk ${target} "your message"`
            : 'Message required. Usage: use-code-cli talk [target] "your message"',
      };
    }
  }

  const finalMessage = attachImagePaths(message, deps?.uploadsDir ?? uploadsDir);

  return sendWithReplyFn({
    session,
    message: finalMessage,
    sessions,
    oneWay: args["one-way"],
    inReplyTo,
    force: args.force,
    ...(internal && { internal }),
  });
}

export const talkCommand: CLICommand<TalkDeps, TalkArgs, any> = {
  name: "talk",
  description: "Talk to an active Claude Code session you already have an exact session id or name for (auto-picks the only one); to message a peer by hero name, use talk-hero — no session discovery needed.",
  inputSchema: TalkArgsSchema,
  usage: [
    'use-code-cli talk [target] "message" [--one-way] [--in-reply-to <msg_id>]',
    'use-code-cli talk [target] [flags] --- message text (literal; stdin if empty)',
  ],
  positionalKeys: ["target", "message"],
  execute: (args) => talk(args as TalkArgs),
  create: (deps) => (args) => talk(args as TalkArgs, deps),
  examples: [
    'use-code-cli talk "run the tests and report"',
    'use-code-cli talk use-stock-3a --one-way --- exactly this text, --one-way and all',
    'use-code-cli talk use-stock-3a --- < message.txt',
    'use-code-cli talk use-stock-3a "done" --in-reply-to 1f0c… --one-way',
  ],
};
