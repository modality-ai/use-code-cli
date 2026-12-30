import { basename, dirname, join } from "node:path";
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { appendFile, mkdir, open, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { liveSessionStatus, liveSessionWaitingFor } from "./status";
import { prettyJsonFile } from "./output/json";
import { matchesProjectFolder, splitFilterProjectTerms } from "./filterProject";
import { claudeDir } from "./state-paths";
import { classifySender, isHumanSender, TYPED_MARK, typedInput } from "./message-sender";
import { isProcessStopped } from "./process-info";
import { ShellTracker } from "./shell-tracker";

export function sessionsDir(): string {
  return join(claudeDir(), "sessions");
}
export function projectsDir(): string {
  return join(claudeDir(), "projects");
}
export function historyFile(): string {
  return join(claudeDir(), "history.jsonl");
}
export function namesFile(): string {
  return join(sessionsDir(), "names.json");
}

// Back-compat module-load values; prefer the functions above for HOME-aware resolution.
export let SESSIONS_DIR = sessionsDir();
export let PROJECTS_DIR = projectsDir();
export let NAMES_FILE = namesFile();
export function refreshSessionPaths(): void {
  SESSIONS_DIR = sessionsDir();
  PROJECTS_DIR = projectsDir();
  NAMES_FILE = namesFile();
}

/** One live Claude Code session, as written to ~/.claude/sessions/<pid>.json. */
export interface SessionFile {
  pid: number;
  sessionId: string;
  cwd: string;
  startedAt: number;
  version?: string;
  kind?: string;
  entrypoint?: string;
  name?: string;
  nameSource?: string;
  status?: string;
  waitingFor?: string;
  updatedAt?: number;
  messagingSocketPath?: string;
  /** Process start stamp; tells a reused pid apart. */
  procStart?: string;
  /** What the session's messaging socket advertises it serves. */
  peerFeatures?: string[];
  /** Messaging-protocol version the session speaks. */
  peerProtocol?: number;
  /** When `status`/`waitingFor` last changed (epoch ms). */
  statusUpdatedAt?: number;
}

export interface SessionInfo extends SessionFile {
  online: boolean;
  /** True when the live process is frozen (SIGSTOP); reported as idle. */
  stopped?: boolean;
  /**
   * Folder the session ended in, when a transcript shows it `cd`'d away from
   * where it launched. Offline sessions only; `--filter-project` matches both.
   */
  latestCwd?: string;
}

/** What `--filter-name` / `--filter-status` / `--filter-hero` / `--filter-project` narrow a session list to. */
export interface SessionFilter {
  filterName?: string;
  filterStatus?: string;
  filterHero?: string;
  filterProject?: string;
}

/** ~/.claude/sessions/names.json — the names the user set, keyed by sessionId. */
/** A user-set session name, keyed by the session it belongs to. */
export type SessionNameRegistry = Record<string, string>;

/**
 * The names the user set on sessions, from ~/.claude/sessions/names.json —
 * Claude Code deletes its pid file (which carries the derived name) on exit,
 * so the registry is the only durable store of a custom name.
 */
export async function readSessionNames(): Promise<SessionNameRegistry> {
  try {
    const parsed = JSON.parse(await readFile(namesFile(), "utf8")) as Record<string, unknown>;
    const names: SessionNameRegistry = {};
    for (const [sessionId, name] of Object.entries(parsed)) {
      if (typeof name === "string") names[sessionId] = name;
    }
    return names;
  } catch {
    // Missing or unreadable registry — fall back to the derived names.
    return {};
  }
}

/**
 * Pin a session's name: one entry in the registry, keyed by sessionId, so it
 * survives Claude Code's pid-file lifecycle and wins over the derived name.
 */
export async function setSessionName(sessionId: string, name: string): Promise<void> {
  const names = await readSessionNames();
  names[sessionId] = name;
  await mkdir(sessionsDir(), { recursive: true });
  await writeFile(namesFile(), prettyJsonFile(names), "utf8");
}

/**
 * Append a custom title to a session's transcript so Claude Code's
 * `--resume <name>` resolves the session by its user-set name. Claude Code
 * itself writes these lines when a session is named with `-n`; mirroring
 * them keeps CLI renames visible to Claude Code.
 */
export async function appendSessionTitle(s: SessionInfo, name: string): Promise<void> {
  const path = await transcriptPath(s);
  if (!path) return;
  const lines = [
    JSON.stringify({ type: "custom-title", customTitle: name, sessionId: s.sessionId }),
    JSON.stringify({ type: "agent-name", agentName: name, sessionId: s.sessionId }),
  ].join("\n") + "\n";
  try {
    await appendFile(path, lines, "utf8");
  } catch {
    // Best-effort: the registry is the primary store; a transcript write
    // failure shouldn't fail the rename (e.g. read-only or missing file).
  }
}

/**
 * Append a prompt the user (or this CLI) wants recorded, as a human-typed
 * entry marked promptHistoryOnly, so it shows up in `prompts` listings
 * without re-rendering in the chat window. Returns the 1-based line number
 * the new entry landed on, or undefined if the transcript could not be
 * written.
 */
export async function appendPrompt(
  s: { cwd: string; sessionId: string },
  text: string,
  note?: { webSendId?: string },
): Promise<number | undefined> {
  return appendRecord(s, {
    type: "user",
    message: { role: "user", content: text },
    origin: { kind: "human" },
    promptSource: "typed",
    turnOrigin: "human",
    timestamp: new Date().toISOString(),
    cwd: s.cwd,
    promptHistoryOnly: true,
    // The web chat's send id, which the message also carries as its msg_id:
    // the reader shows that peer message as the person's own. Only the web
    // talk route passes it.
    ...(note?.webSendId && { webSendId: note.webSendId }),
  });
}

/**
 * Mark that the hold queue is about to type a chat page message: a typed one
 * carries no id, so the reader gives this one to the next message the person
 * typed. It holds no text and is no prompt: Claude Code records that itself.
 */
export async function appendTypedMark(s: { cwd: string; sessionId: string }, webSendId: string, text: string): Promise<number | undefined> {
  return appendRecord(s, {
    type: TYPED_MARK,
    promptHistoryOnly: true,
    webSendId,
    ...(/^\/[\w:.-]+(?:\s|$)/.test(text) && { command: true }),
    timestamp: new Date().toISOString(),
  });
}

/** Add one line to a session's transcript, creating it; its 1-based number, or undefined. */
async function appendRecord(s: { cwd: string; sessionId: string }, entry: object): Promise<number | undefined> {
  let path = await transcriptPath(s);
  if (!path) {
    const dir = join(projectsDir(), encodeProjectDir(s.cwd));
    try {
      await mkdir(dir, { recursive: true });
    } catch {
      return undefined;
    }
    path = join(dir, `${s.sessionId}.jsonl`);
  }

  let lineCount = 0;
  try {
    const content = await readFile(path, "utf8");
    lineCount = content.split(/\n/).filter((l) => l.trim() !== "").length;
  } catch {
    lineCount = 0;
  }

  try {
    await appendFile(path, JSON.stringify(entry) + "\n", "utf8");
  } catch {
    return undefined;
  }
  return lineCount + 1;
}

/**
 * Record a prompt in Claude Code's own prompt history store
 * (~/.claude/history.jsonl) so it appears in the CLI's up-arrow history for
 * the target session. This does NOT touch the session transcript, so it cannot
 * create a duplicate entry in the chat window. Returns whether the write
 * succeeded.
 */
export async function appendPromptHistory(s: { cwd: string; sessionId: string }, text: string): Promise<boolean> {
  const entry = {
    display: text,
    pastedContents: {},
    timestamp: Date.now(),
    project: s.cwd,
    sessionId: s.sessionId,
  };
  try {
    await mkdir(dirname(historyFile()), { recursive: true });
    await appendFile(historyFile(), JSON.stringify(entry) + "\n", "utf8");
    return true;
  } catch {
    return false;
  }
}

/**
 * The project directory where Claude Code can find this session's transcript
 * by running `claude --resume <name>` from it. Derived from the transcript's
 * own location (not s.cwd, which may differ after the session cd'd elsewhere).
 */
export async function transcriptProjectCwd(s: SessionInfo): Promise<string | undefined> {
  const path = await transcriptPath(s);
  if (!path) return s.cwd;
  const projectDir = basename(dirname(path));
  // Scan the transcript for a cwd whose encoding matches the project dir.
  let text: string;
  try {
    const fh = await open(path, "r");
    try {
      const buf = Buffer.alloc(65536);
      const { bytesRead } = await fh.read(buf, 0, 65536, 0);
      text = buf.toString("utf8", 0, bytesRead);
    } finally {
      await fh.close();
    }
  } catch {
    return s.cwd;
  }
  const re = /"cwd":"((?:[^"\\]|\\.)*)"/g;
  const seen = new Set<string>();
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const raw = m[1];
    if (raw === undefined) continue;
    const cwd = unescapeJsonString(raw);
    if (seen.has(cwd)) continue;
    seen.add(cwd);
    if (encodeProjectDir(cwd) === projectDir) return cwd;
  }
  return s.cwd;
}
/**
 * Move a session's transcript into the project directory for `newCwd` so
 * Claude Code discovers it when run from that directory. Returns the new
 * transcript path, or undefined if there was no transcript to move.
 */
export async function moveTranscript(s: SessionInfo, newCwd: string): Promise<string | undefined> {
  const src = await transcriptPath(s);
  if (!src) return undefined;
  const destDir = join(projectsDir(), encodeProjectDir(newCwd));
  const dest = join(destDir, `${s.sessionId}.jsonl`);
  if (src === dest) return dest;
  await mkdir(destDir, { recursive: true });
  try {
    await rename(src, dest);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "EXDEV") throw err;
    const { copyFile, unlink } = await import("node:fs/promises");
    await copyFile(src, dest);
    await unlink(src);
  }
  return dest;
}

export function applySessionNames<T extends { sessionId: string; name?: string; nameSource?: string }>(
  sessions: T[],
  names: SessionNameRegistry,
): T[] {
  for (const s of sessions) {
    const custom = names[s.sessionId];
    if (custom !== undefined) {
      s.name = custom;
      s.nameSource = "user";
    }
  }
  return sessions;
}

/** Split a comma-separated flag value into trimmed, lowercase terms. */
export function splitFilterTerms(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((term) => term.trim().toLowerCase())
    .filter((term) => term !== "");
}

/**
 * True when a session passes the name/status/hero/folder filters; an absent or
 * empty filter passes. Each filter takes a comma-separated list and matches any
 * of its terms. Hero lives in the transcript, so callers supply it once read.
 */
export function matchesSessionFilter(
  s: {
    name?: string;
    status?: string;
    hero?: string | null;
    cwd?: string;
    latestCwd?: string;
  },
  filter: SessionFilter,
): boolean {
  const nameTerms = splitFilterTerms(filter.filterName);
  if (nameTerms.length > 0) {
    // Claude Code deletes the pid file that carried an offline session's name,
    // so fall back to its workspace folder — the label the name was derived from.
    const name = (s.name ?? basename(s.cwd ?? "")).toLowerCase();
    if (!nameTerms.some((term) => name.includes(term))) return false;
  }

  const statusTerms = splitFilterTerms(filter.filterStatus);
  if (statusTerms.length > 0 && !statusTerms.includes((s.status ?? "").toLowerCase())) {
    return false;
  }

  const heroTerms = splitFilterTerms(filter.filterHero);
  if (heroTerms.length > 0) {
    const hero = (s.hero ?? "").toLowerCase();
    if (!heroTerms.some((term) => hero.includes(term))) return false;
  }

  const folderTerms = splitFilterProjectTerms(filter.filterProject);
  if (folderTerms.length > 0) {
    // A session that moved during its life counts under both the launch and
    // the final folder. Delegate to the shared helper.
    if (!matchesProjectFolder([s.cwd, s.latestCwd], folderTerms)) {
      return false;
    }
  }
  return true;
}

/** The active filters spelled out for an empty result, e.g. ` matching --filter-status=busy`. */
export function describeSessionFilter(filter: SessionFilter): string {
  const parts: string[] = [];
  if (filter.filterName !== undefined) parts.push(`--filter-name=${filter.filterName}`);
  if (filter.filterStatus !== undefined) parts.push(`--filter-status=${filter.filterStatus}`);
  if (filter.filterHero !== undefined) parts.push(`--filter-hero=${filter.filterHero}`);
  if (filter.filterProject !== undefined) parts.push(`--filter-project=${filter.filterProject}`);
  return parts.length > 0 ? ` matching ${parts.join(" ")}` : "";
}

/** The parts of a session's transcript worth surfacing in `session <target>`. */
export interface TranscriptMeta {
  /** Last Counter hero deployed in the session, e.g. "WANDA". */
  hero?: string;
  /** Git branch the session's workspace was on. */
  branch?: string;
  /** Last prompt the session received: typed by the user, or sent by another session. */
  lastPrompt?: string;
}

/** The name a session goes by in output: its registered name, else its sessionId. */
export function sessionLabel(s: { name?: string; sessionId: string }): string {
  return s.name ?? s.sessionId;
}

/**
 * Fork a session's transcript into a new session id, copying the transcript
 * verbatim and pinning the original's name to the new session. Returns the new
 * sessionId and the path of the forked transcript (if any).
 */
export async function duplicateSession(
  s: SessionInfo,
): Promise<{ newSessionId: string; transcriptPath?: string; pinnedName?: string }> {
  const src = await transcriptPath(s);
  const newSessionId = crypto.randomUUID();

  const destDir = src
    ? dirname(src)
    : join(projectsDir(), encodeProjectDir(s.cwd));
  await mkdir(destDir, { recursive: true });
  const dest = join(destDir, `${newSessionId}.jsonl`);

  if (src) {
    const { copyFile } = await import("node:fs/promises");
    await copyFile(src, dest);
  } else {
    const { writeFile } = await import("node:fs/promises");
    await writeFile(dest, "", "utf8");
  }

  // Pin the original's effective name to the new session id so the fork keeps
  // the session's identity (and any pinned name carries over).
  await setSessionName(newSessionId, sessionLabel(s));

  return {
    newSessionId,
    transcriptPath: src ? dest : undefined,
    pinnedName: sessionLabel(s),
  };
}

/**
 * Delete a session: remove its transcript file and its pinned name from the
 * registry. Returns whether a transcript was actually removed.
 */
export async function deleteSession(s: SessionInfo): Promise<{ transcriptRemoved: boolean }> {
  const path = await transcriptPath(s);
  let transcriptRemoved = false;
  if (path) {
    try {
      const { unlink } = await import("node:fs/promises");
      await unlink(path);
      transcriptRemoved = true;
    } catch {
      transcriptRemoved = false;
    }
  }
  try {
    const names = await readSessionNames();
    if (Object.prototype.hasOwnProperty.call(names, s.sessionId)) {
      delete names[s.sessionId];
      await mkdir(sessionsDir(), { recursive: true });
      await writeFile(namesFile(), prettyJsonFile(names), "utf8");
    }
  } catch {
    // Best-effort: registry cleanup shouldn't fail the delete.
  }
  return { transcriptRemoved };
}

/**
 * Sessions a target names. Exact name / sessionId / pid wins; otherwise a name
 * prefix, so `session use-design` finds `use-design-05`.
 */
export function findSessions(sessions: SessionInfo[], target: string): SessionInfo[] {
  // A numeric target is always treated as a pid: match only that pid, never
  // fall back to a shared name/sessionId that would resolve to a different
  // process and stop the wrong one.
  if (/^\d+$/.test(target)) {
    const exact = sessions.filter((s) => s.pid !== 0 && String(s.pid) === target);
    return exact;
  }
  const exact = sessions.filter(
    (s) => s.name === target || s.sessionId === target,
  );
  if (exact.length > 0) return exact;
  return sessions.filter((s) => s.name?.startsWith(target));
}

/**
 * Forgiving variant for web page URLs: same exact/prefix matching, but when
 * nothing matched it falls back to a case-insensitive substring match on the
 * name. A session's URL slug goes stale when it is auto-titled later (e.g.
 * /my/session/use-code-cli-d3 → "Interrupt button on use-code-cli-d3"); callers
 * disambiguate multiple hits with pickBestSession.
 */
export function findSessionsFuzzy(sessions: SessionInfo[], target: string): SessionInfo[] {
  const matches = findSessions(sessions, target);
  if (matches.length > 0 || !target) return matches;
  const lower = target.toLowerCase();
  return sessions.filter((s) => (s.name ?? "").toLowerCase().includes(lower));
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but we lack permission to signal it.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function isStopped(pid: number): boolean {
  return isProcessStopped(pid);
}

/** How much of a transcript's head and tail to read when only a cwd is needed. */
const CWD_SCAN_BYTES = 65536;

const CWD_PATTERN = /"cwd":"((?:[^"\\]|\\.)*)"/g;

/** The workspace path recorded last in `text`, unescaped. */
function lastCwdIn(text: string): string | undefined {
  const cwd = lastMatch(CWD_PATTERN, text);
  return cwd === undefined ? undefined : unescapeJsonString(cwd);
}

/**
 * The workspace paths a transcript records: the last cwd in its first 64 KiB,
 * and the last cwd in its last 64 KiB. A session that `cd`s elsewhere keeps
 * writing the new path, so the tail is what `--filter-project` needs to still
 * find the folder a session moved to.
 */
export async function readTranscriptCwds(
  path: string,
): Promise<{ start?: string; end?: string }> {
  try {
    const { size } = await stat(path);
    const start = lastCwdIn(await readChunk(path, 0, Math.min(CWD_SCAN_BYTES, size)));
    if (size <= CWD_SCAN_BYTES) return { start, end: start };
    const tail = await readChunk(path, size - CWD_SCAN_BYTES, CWD_SCAN_BYTES);
    return { start, end: lastCwdIn(tail) };
  } catch {
    return {};
  }
}

/**
 * The workspace path recorded near the top of a transcript. Returns undefined
 * when the file is unreadable or records no cwd.
 */
export async function readTranscriptCwd(path: string): Promise<string | undefined> {
  return (await readTranscriptCwds(path)).start;
}

/**
 * Names one process, unlike its pid alone, which another process may get later.
 * /clear keeps the process and gives it a new session id, so this is what tells
 * "the same session, cleared" from "a stranger under that pid".
 */
export function processId(s: { pid: number; procStart?: string; startedAt?: number }): string | undefined {
  const start = s.procStart ?? s.startedAt;
  return s.pid > 0 && start !== undefined ? `${s.pid}@${start}` : undefined;
}

/** The session a live process runs now; undefined when that very process is gone. Reads one small file. */
export async function sessionOfProcess(id: unknown): Promise<SessionFile | undefined> {
  const pid = typeof id === "string" ? /^(\d+)@/.exec(id)?.[1] : undefined;
  if (!pid) return undefined;
  try {
    const s = JSON.parse(await readFile(join(sessionsDir(), `${pid}.json`), "utf8")) as SessionFile;
    return processId(s) === id && isAlive(s.pid) ? s : undefined;
  } catch {
    return undefined;
  }
}

/** Whether the process a processId names has ended. An unreadable session file is not proof of that; its pid is. */
export function processGone(id: string | undefined): boolean {
  const pid = /^(\d+)@/.exec(id ?? "")?.[1];
  return !!pid && !isAlive(Number(pid));
}

/** Every session file, live or stale — `online` tells them apart. */
export async function readSessionsLive(): Promise<SessionInfo[]> {
  let files: string[];
  try {
    files = await readdir(sessionsDir());
  } catch {
    return [];
  }

  const sessions: SessionInfo[] = [];
  for (const file of files.filter((f) => f.endsWith(".json") && f !== basename(namesFile()))) {
    try {
      const data = JSON.parse(
        await readFile(join(sessionsDir(), file), "utf8"),
      ) as SessionFile;
      const online = isAlive(data.pid);
      const stopped = online && isStopped(data.pid);
      sessions.push({ ...data, online, stopped, status: liveSessionStatus(stopped, data.status), waitingFor: liveSessionWaitingFor(stopped, data.waitingFor) });
    } catch {
      // Skip unreadable or malformed session files.
    }
  }
  return sessions;
}

/**
 * Claude Code removes ~/.claude/sessions/<pid>.json when a session exits, but
 * keeps the transcript at ~/.claude/projects/<project>/<sessionId>.jsonl.
 * Offline sessions are recovered from those transcripts.
 */

/**
 * Every naming record's `type` ("custom-title", "agent-name", "ai-title") ends
 * with one of these. They start with "-", which is rare in JSON, whereas a
 * needle starting with the ubiquitous `"` makes the byte search ~2.5x slower.
 */
const NAME_RECORD_MARKERS = ['-title"', '-name"'].map((m) => Buffer.from(m));
const NEWLINE = 0x0a;

/**
 * Lines (in file order) that could be naming records: those containing a
 * marker. Transcripts run to many MB of messages and a byte search is far
 * cheaper than JSON-parsing every line; candidates are still parsed and
 * checked by `type`, so a looser marker only costs a few extra parses.
 */
function nameRecordCandidateLines(buf: Buffer): string[] {
  const starts = new Set<number>();
  for (const marker of NAME_RECORD_MARKERS) {
    for (let i = buf.indexOf(marker); i !== -1; i = buf.indexOf(marker, i + marker.length)) {
      starts.add(buf.lastIndexOf(NEWLINE, i) + 1);
    }
  }
  return [...starts]
    .sort((a, b) => a - b)
    .map((start) => {
      const end = buf.indexOf(NEWLINE, start);
      return buf.toString("utf8", start, end === -1 ? buf.length : end);
    });
}

/**
 * The name a transcript records for its session, if any, so an offline session
 * whose pid file is gone can still recover it. Claude Code writes a
 * `custom-title` / `agent-name` line when a session is named with `-n` or
 * renamed, and an `ai-title` line for its auto-generated display name. A
 * user-set name wins even if an ai-title was written later.
 */
export function parseTranscriptSessionName(contents: string | Buffer): string | undefined {
  const buf = typeof contents === "string" ? Buffer.from(contents) : contents;
  let lastCustom: string | undefined;
  let lastAi: string | undefined;
  for (const line of nameRecordCandidateLines(buf)) {
    try {
      const entry = JSON.parse(line) as {
        type?: string;
        customTitle?: unknown;
        agentName?: unknown;
        aiTitle?: unknown;
      };
      if (entry.type === "custom-title" && typeof entry.customTitle === "string" && entry.customTitle !== "") {
        lastCustom = entry.customTitle;
      }
      if (entry.type === "agent-name" && typeof entry.agentName === "string" && entry.agentName !== "") {
        lastCustom = entry.agentName;
      }
      if (entry.type === "ai-title" && typeof entry.aiTitle === "string" && entry.aiTitle !== "") {
        lastAi = entry.aiTitle;
      }
    } catch {
      // Skip malformed lines.
    }
  }
  return lastCustom ?? lastAi;
}

async function readTranscriptSessionName(path: string): Promise<string | undefined> {
  try {
    return parseTranscriptSessionName(await readFile(path));
  } catch {
    return undefined;
  }
}

/** An offline session's name: the one the user pinned, else the one its transcript records. */
export async function offlineSessionName(sessionId: string, path: string): Promise<string | undefined> {
  return (await readSessionNames())[sessionId] ?? (await readTranscriptSessionName(path));
}

/**
 * One offline session as its transcript describes it. Shared by the full scan
 * and the by-sessionId lookup so both report the same cwd and name. Throws
 * when the transcript cannot be stat'ed.
 */
async function offlineSessionFromTranscript(
  path: string,
  sessionId: string,
  fallbackCwd: string,
): Promise<SessionInfo> {
  const st = await stat(path);
  const { start, end } = await readTranscriptCwds(path);
  const transcriptName = await readTranscriptSessionName(path);
  return {
    pid: 0,
    sessionId,
    cwd: start ?? fallbackCwd,
    latestCwd: end,
    startedAt: st.birthtimeMs,
    updatedAt: st.mtimeMs,
    status: "offline",
    online: false,
    ...(transcriptName !== undefined ? { name: transcriptName, nameSource: "transcript" } : {}),
  };
}

async function readOfflineSessions(known: Set<string>): Promise<SessionInfo[]> {
  const out: SessionInfo[] = [];
  let projects: string[];
  try {
    projects = await readdir(projectsDir());
  } catch {
    return out;
  }

  for (const project of projects) {
    let files: string[];
    try {
      files = await readdir(join(projectsDir(), project));
    } catch {
      continue;
    }
    for (const file of files.filter((f) => f.endsWith(".jsonl"))) {
      const sessionId = file.slice(0, -".jsonl".length);
      if (known.has(sessionId)) continue;
      const path = join(projectsDir(), project, file);
      try {
        out.push(await offlineSessionFromTranscript(path, sessionId, project));
      } catch {
        // Skip unreadable transcripts.
      }
    }
  }
  return out;
}

/**
 * Short-TTL cache for the offline-transcript scan: it walks every project dir
 * and reads each transcript's head, which costs ~1.4s with 1400+ sessions.
 * Entries are keyed per state dir and dropped as soon as the projects dir's
 * mtime changes (a project dir added/removed; transcripts inside a project
 * dir do not touch it, so the TTL bounds their staleness). Errors are never
 * cached.
 */
const OFFLINE_SCAN_TTL_MS = 1500;
const offlineScanCache = new Map<string, { at: number; mtimeMs: number; sessions: SessionInfo[] }>();

async function projectsMtimeMs(): Promise<number> {
  try {
    return (await stat(projectsDir())).mtimeMs;
  } catch {
    return -1;
  }
}

/** Drop every cached offline scan (tests / explicit invalidation). */
export function clearOfflineSessionsCache(): void {
  offlineScanCache.clear();
}

async function cachedOfflineSessions(known: Set<string>): Promise<SessionInfo[]> {
  const key = projectsDir();
  const mtimeMs = await projectsMtimeMs();
  const cached = offlineScanCache.get(key);
  const fresh = cached && Date.now() - cached.at < OFFLINE_SCAN_TTL_MS && cached.mtimeMs === mtimeMs;
  // Scan with an empty `known` set: a session that is live now may be offline
  // on the next call within the TTL, and must not vanish then.
  const sessions = fresh ? cached.sessions : await readOfflineSessions(new Set());
  if (!fresh) offlineScanCache.set(key, { at: Date.now(), mtimeMs, sessions });
  // Copies: readSessions renames entries in place (applySessionNames).
  return sessions.filter((s) => !known.has(s.sessionId)).map((s) => ({ ...s }));
}

/** All known sessions, newest activity first. */
export async function readSessions(includeOffline: boolean): Promise<SessionInfo[]> {
  const sessions = await readSessionsLive();
  if (includeOffline) {
    const known = new Set(sessions.map((s) => s.sessionId));
    sessions.push(...(await cachedOfflineSessions(known)));
  }
  // Online sessions: a derived pid-file name (e.g. "use-code-cli-53") is only a
  // fallback; Claude Code's own display title (custom-title / ai-title) is more
  // useful, so override it. User-set names (nameSource "user") are preserved.
  for (const s of sessions) {
    if (!s.online) continue;
    if (s.name !== undefined && s.nameSource !== "derived") continue;
    const path = await transcriptPath(s);
    if (!path) continue;
    const transcriptName = await readTranscriptSessionName(path);
    if (transcriptName !== undefined) {
      s.name = transcriptName;
      s.nameSource = "transcript";
    }
  }
  applySessionNames(sessions, await readSessionNames());
  return sessions.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
}

/** Claude Code's directory name for a workspace path: every non-alphanumeric → "-". */
export function encodeProjectDir(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, "-");
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Locate a session's transcript. The direct path is tried first; the directory
 * scan is the fallback so a changed encoding never hides the transcript.
 */
export async function transcriptPath(s: { cwd: string; sessionId: string }): Promise<string | undefined> {
  const direct = join(projectsDir(), encodeProjectDir(s.cwd), `${s.sessionId}.jsonl`);
  if (await exists(direct)) return direct;

  let projects: string[];
  try {
    projects = await readdir(projectsDir());
  } catch {
    return undefined;
  }
  for (const project of projects) {
    const candidate = join(projectsDir(), project, `${s.sessionId}.jsonl`);
    if (await exists(candidate)) return candidate;
  }
  return undefined;
}

/**
 * The offline session with this sessionId, described exactly as the full scan
 * would (cwd, name) but from its own transcript only. Returns null when no
 * transcript exists or it cannot be read.
 */
export async function resolveOfflineSession(sessionId: string): Promise<SessionInfo | null> {
  const tp = await findOfflineTranscriptPath(sessionId);
  if (!tp) return null;
  let session: SessionInfo;
  try {
    session = await offlineSessionFromTranscript(tp, sessionId, basename(dirname(tp)));
  } catch {
    return null;
  }
  // Same naming as the full scan: a pinned registry name beats the transcript's.
  applySessionNames([session], await readSessionNames());
  return { ...session, stopped: false, waitingFor: undefined };
}

/**
 * Locate an offline session's transcript by sessionId alone, without scanning
 * every transcript's contents. Scans project directories for `<id>.jsonl`.
 * Returns the path if found, else undefined. O(number of project dirs).
 */
export async function findOfflineTranscriptPath(sessionId: string): Promise<string | undefined> {
  if (!sessionId) return undefined;
  let projects: string[];
  try {
    projects = await readdir(projectsDir());
  } catch {
    return undefined;
  }
  for (const project of projects) {
    const candidate = join(projectsDir(), project, `${sessionId}.jsonl`);
    if (await exists(candidate)) return candidate;
  }
  return undefined;
}

async function readChunk(path: string, start: number, length: number): Promise<string> {
  const fh = await open(path, "r");
  try {
    const buf = Buffer.alloc(length);
    const { bytesRead } = await fh.read(buf, 0, length, start);
    return buf.toString("utf8", 0, bytesRead);
  } finally {
    await fh.close();
  }
}

/**
 * How much of the transcript to scan for git branch / last prompt. Both are
 * written throughout a session, so the head and the tail together cover them
 * without reading a multi-megabyte transcript in full.
 */
const SCAN_BYTES = 1024 * 1024;

/**
 * Longest span a Deploy match can cover. Consecutive hero chunks overlap by this
 * much so a call straddling a chunk boundary is still seen whole.
 */
const HERO_OVERLAP_BYTES = 512;

const DEPLOY_PATTERN =
  /"name"\s*:\s*"mcp__Counter___Counter__Deploy"\s*,\s*"input"\s*:\s*\{\s*"callSign"\s*:\s*"([A-Za-z0-9_-]+)"/g;

function lastMatch(re: RegExp, text: string): string | undefined {
  return lastMatchAt(re, text)?.value;
}

/** The last match of `re` in `text`: where it starts, plus its first capture. */
function lastMatchAt(re: RegExp, text: string): { at: number; value: string } | undefined {
  let found: { at: number; value: string } | undefined;
  for (const m of text.matchAll(re)) found = { at: m.index, value: m[1] ?? "" };
  return found;
}

/** What the user typed, as Claude Code records it. */
const LAST_PROMPT_PATTERN =
  /"type"\s*:\s*"last-prompt"\s*,\s*"lastPrompt"\s*:\s*"((?:[^"\\]|\\.)*)"/g;

/**
 * A message another Claude session delivered into this one. It arrives as a
 * plain user message, so it counts as a prompt too. The capture starts after
 * the boilerplate prefix, which is never shown.
 */
const PEER_PROMPT_PATTERN =
  /"type"\s*:\s*"user"[^\n]*?"content"\s*:\s*"Another Claude session sent a message:\\n((?:[^"\\]|\\.)*)"/g;

/** Claude Code's wrapper around a delivered peer message; its markup is not text. */
const PEER_ENVELOPE_PATTERN = /<\/?cross-session-message[^>]*>/g;

/** Claude Code's trailing note that a peer message was not typed by the user. */
const PEER_WRAPPER_PATTERN = /This came from another Claude session — not typed by your user\./g;

/** The entry a prompt the human typed or sent was recorded as. */
const HUMAN_PROMPT_PATTERN = /"type"\s*:\s*"user"[^\n]*?"turnOrigin"\s*:\s*"human"/g;

/**
 * The newest prompt in `text`: the typed one, or a message another session sent
 * in. Claude Code rewrites the `last-prompt` record every turn while keeping the
 * old value, so the record's own position cannot tell whether a peer message
 * came after the last typed prompt — the typed prompt's entry can. Transcripts
 * old enough to lack that marker fall back to the record's position.
 */
function lastPromptIn(text: string): string | undefined {
  const typed = lastMatchAt(LAST_PROMPT_PATTERN, text);
  const peer = lastMatchAt(PEER_PROMPT_PATTERN, text);
  if (!peer) return typed ? unescapeJsonString(typed.value) : undefined;

  const typedAt = lastMatchAt(HUMAN_PROMPT_PATTERN, text)?.at ?? typed?.at ?? -1;
  if (peer.at > typedAt) {
    return unescapeJsonString(peer.value).replace(PEER_ENVELOPE_PATTERN, "").replace(PEER_WRAPPER_PATTERN, "").trim();
  }
  return typed ? unescapeJsonString(typed.value) : undefined;
}

/**
 * The hero can be redeployed at any point in a session, so the latest Deploy
 * may sit far from both ends. Scan backwards from the end of the file and stop
 * at the first chunk that holds one: that is the newest.
 */
async function findHero(path: string, size: number): Promise<string | undefined> {
  let end = size;
  while (end > 0) {
    const start = Math.max(0, end - SCAN_BYTES);
    const chunk = await readChunk(path, start, end - start + HERO_OVERLAP_BYTES);
    const hero = lastMatch(DEPLOY_PATTERN, chunk);
    if (hero) return hero;
    end = start;
  }
  return undefined;
}

function unescapeJsonString(s: string): string {
  try {
    return JSON.parse(`"${s}"`);
  } catch {
    return s;
  }
}

/**
 * Read the small facts a transcript holds about its session: the deployed
 * hero, the workspace's git branch, and the last prompt.
 */
export async function readTranscriptMeta(s: { cwd: string; sessionId: string }): Promise<TranscriptMeta> {
  const path = await transcriptPath(s);
  if (!path) return {};

  let size: number;
  try {
    size = (await stat(path)).size;
  } catch {
    return {};
  }

  const head = await readChunk(path, 0, Math.min(SCAN_BYTES, size));
  const tailStart = Math.max(0, size - SCAN_BYTES);
  const tail = tailStart > 0 ? await readChunk(path, tailStart, SCAN_BYTES) : "";
  const text = `${head}\n${tail}`;

  const hero = await findHero(path, size);
  const branch = lastMatch(/"gitBranch"\s*:\s*"((?:[^"\\]|\\.)*)"/g, text);
  const lastPrompt = lastPromptIn(text);

  return {
    hero,
    branch: branch ? unescapeJsonString(branch) : undefined,
    lastPrompt,
  };
}

/**
 * The model id on the newest assistant entry of a session's transcript.
 *
 * The control protocol reports `current_model` only in the initialize
 * handshake (CLI 2.1.332 `getInitializeState()`), and the session file records
 * no model, so the transcript is the only local record of what the session's
 * last turn actually ran on.
 */
const ASSISTANT_MODEL_PATTERN = /"model"\s*:\s*"((?:[^"\\]|\\.)*)"/g;
/** Placeholder the CLI writes on its own locally-generated assistant entries; never a real model. */
const SYNTHETIC_MODEL = "<synthetic>";
/** The newest real model, or undefined when this chunk holds none. */
function lastRealModel(chunk: string): string | undefined {
  // A local command's reply carries "<synthetic>" as its model, and it lands
  // after the real turn, so skip placeholders and take the newest real one.
  return [...chunk.matchAll(ASSISTANT_MODEL_PATTERN)]
    .map((m) => unescapeJsonString(m[1] ?? "").trim())
    .filter((model) => model !== "" && model !== SYNTHETIC_MODEL)
    .at(-1);
}

export async function readTranscriptModel(s: { cwd: string; sessionId: string }): Promise<string | undefined> {
  const path = await transcriptPath(s);
  if (!path) return undefined;
  let size: number;
  try {
    size = (await stat(path)).size;
  } catch {
    return undefined;
  }
  // Only the tail matters: the newest turn names the model in force now. Walk
  // backwards a chunk at a time, as findHero does, so a match cut by the chunk
  // boundary is retried in the next chunk rather than returned half-read.
  let end = size;
  while (end > 0) {
    const start = Math.max(0, end - SCAN_BYTES);
    const chunk = await readChunk(path, start, end - start);
    const model = lastRealModel(chunk);
    if (model) return model;
    end = start;
  }
  return undefined;
}

/** A prompt a session received, as its transcript records it. */
export interface SessionPrompt {
  /** Who sent it: the human at the keyboard, or another Claude session. */
  kind: "typed" | "peer";
  /** 1-based transcript line number. */
  line: number;
  /** When the prompt arrived, in epoch milliseconds. */
  timestamp?: number;
  /** Prompt text, with the cross-session envelope removed. */
  text: string;
}

/** The prefix Claude Code puts on a message another session delivered. */
const PEER_PREFIX = "Another Claude session sent a message:\n";

interface TranscriptUserEntry {
  type?: string;
  isSidechain?: boolean;
  isMeta?: boolean;
  toolUseResult?: unknown;
  timestamp?: string;
  origin?: { kind?: string };
  turnOrigin?: string;
  message?: { content?: unknown };
}

/** The text blocks of a message's content; images and tool noise are dropped. */
function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) =>
      block && typeof block === "object" && typeof (block as { text?: unknown }).text === "string"
        ? (block as { text: string }).text
        : "",
    )
    .filter(Boolean)
    .join(" ");
}

/**
 * The prompt one transcript line records, or undefined for everything else.
 * Tool results and system-injected entries also have `type: "user"`, so the
 * human/peer origin marker is what separates a real prompt from them.
 */
export function promptFromLine(raw: string, line: number): SessionPrompt | undefined {
  let entry: TranscriptUserEntry;
  try {
    entry = JSON.parse(raw) as TranscriptUserEntry;
  } catch {
    return undefined;
  }
  if (entry.type !== "user" || entry.isSidechain || entry.toolUseResult !== undefined) {
    return undefined;
  }

  // Claude Code records a message another session delivered as a plain user
  // entry whose content is wrapped in the cross-session envelope, without an
  // origin/turnOrigin marker. Recognise those as peer prompts so they show up
  // in prompt history instead of being silently dropped.
  let kind = entry.origin?.kind ?? entry.turnOrigin;
  if (kind !== "human" && kind !== "peer") {
    const text = contentText(entry.message?.content);
    if (/Another Claude session sent a message:/.test(text) || /<cross-session-message/i.test(text)) {
      kind = "peer";
    }
  }
  if (kind !== "human" && kind !== "peer") return undefined;

  const text = contentText(entry.message?.content);
  if (!text) return undefined;
  // turnOrigin says whose turn it is, not who wrote the line: the output of a
  // command the person ran carries "human" too. The chat's own rule decides.
  const facts = { origin: entry.origin, isMeta: entry.isMeta, text };
  if (kind === "human" && !isHumanSender(classifySender(facts))) return undefined;
  const cleaned = (
    kind === "peer"
      ? text.replace(PEER_PREFIX, "").replace(PEER_ENVELOPE_PATTERN, "").replace(PEER_WRAPPER_PATTERN, "")
      : (typedInput(facts)?.text ?? text)
  ).trim();
  if (!cleaned) return undefined;

  const timestamp = entry.timestamp ? Date.parse(entry.timestamp) : Number.NaN;
  return {
    kind: kind === "peer" ? "peer" : "typed",
    line,
    timestamp: Number.isNaN(timestamp) ? undefined : timestamp,
    text: cleaned,
  };
}

/** One cron job a session scheduled, recovered from its transcript. */
export interface SessionCron {
  /** Job id Claude Code assigned, as CronCreate's result reported it. */
  id: string;
  /** Cron expression the job was created with, e.g. "2-59/5 * * * *". */
  cron: string;
  /** Human schedule from the result, e.g. "Every 5 minutes". */
  schedule?: string;
  recurring: boolean;
  /** The prompt the job runs each tick. */
  prompt: string;
  /** When the job was created, in epoch milliseconds. */
  createdAt?: number;
  /** 1-based transcript line of the CronCreate call. */
  line: number;
}

interface CronToolBlock {
  type?: string;
  id?: string;
  name?: string;
  tool_use_id?: string;
  content?: unknown;
  input?: { cron?: unknown; prompt?: unknown; recurring?: unknown };
}

/** The scheduled job a CronCreate result describes, with its human schedule. */
const SCHEDULED_PATTERN =
  /Scheduled\s+(?:recurring\s+|one-shot\s+|one-time\s+|single\s+)?job\s+([A-Za-z0-9_-]+)(?:\s*\(([^)]*)\))?/;

/** The job a CronDelete result confirms it cancelled. */
const CANCELLED_PATTERN = /Cancelled\s+job\s+([A-Za-z0-9_-]+)/;

/**
 * The content blocks each transcript line records, with the line's parse time
 * and 1-based position. Lines that fail to parse or carry no content blocks
 * are skipped, but still counted, so `line` keeps indexing the real transcript.
 * `cleared`: a /clear started this transcript.
 */
async function* readTranscriptBlocks<TBlock>(
  s: SessionInfo,
): AsyncGenerator<{ at: number; line: number; blocks: TBlock[]; cleared?: boolean }> {
  const path = await transcriptPath(s);
  if (!path) return;

  const lines = createInterface({
    input: createReadStream(path, "utf8"),
    crlfDelay: Infinity,
  });

  let lineNo = 0;
  for await (const raw of lines) {
    lineNo++;
    let entry: { type?: string; sessions?: { via?: string }[]; timestamp?: string; message?: { content?: unknown } };
    try {
      entry = JSON.parse(raw) as typeof entry;
    } catch {
      continue;
    }
    const content = entry.message?.content;
    if (entry.type === "derived-from" && Array.isArray(entry.sessions) && entry.sessions.some((from) => from?.via === "clear")) {
      yield { at: Number.NaN, line: lineNo, blocks: [], cleared: true };
    }
    if (!Array.isArray(content)) continue;
    const at = entry.timestamp ? Date.parse(entry.timestamp) : Number.NaN;
    yield { at, line: lineNo, blocks: content as TBlock[] };
  }
}

/**
 * Cron jobs a session's transcript still has scheduled: every CronCreate whose
 * result assigned an id, minus every job a CronDelete confirmed it cancelled.
 * Claude Code keeps cron jobs in memory only, so the transcript is the only
 * durable record — after the session exits, the list is what it last held.
 */
export async function readCronJobs(s: SessionInfo): Promise<SessionCron[]> {
  /** CronCreate calls waiting for the result that carries the job id. */
  const pending = new Map<
    string,
    { cron: string; prompt: string; recurring: boolean; createdAt?: number; line: number }
  >();
  const active = new Map<string, SessionCron>();

  for await (const { at, line, blocks } of readTranscriptBlocks<CronToolBlock>(s)) {
    for (const block of blocks) {
      if (!block || typeof block !== "object") continue;

      if (block.type === "tool_use" && block.name === "CronCreate") {
        const input = block.input ?? {};
        if (typeof block.id !== "string") continue;
        if (typeof input.cron !== "string" || typeof input.prompt !== "string") continue;
        pending.set(block.id, {
          cron: input.cron,
          prompt: input.prompt,
          recurring: input.recurring !== false,
          createdAt: Number.isNaN(at) ? undefined : at,
          line,
        });
        continue;
      }

      if (block.type !== "tool_result") continue;
      const text = contentText(block.content);

      const cancelled = CANCELLED_PATTERN.exec(text)?.[1];
      if (cancelled) {
        active.delete(cancelled);
        continue;
      }

      const scheduled = SCHEDULED_PATTERN.exec(text);
      const jobId = scheduled?.[1];
      const created = block.tool_use_id ? pending.get(block.tool_use_id) : undefined;
      if (!jobId || !created || !block.tool_use_id) continue;
      active.set(jobId, {
        id: jobId,
        cron: created.cron,
        schedule: scheduled[2] || undefined,
        recurring: created.recurring,
        prompt: created.prompt,
        createdAt: created.createdAt,
        line: created.line,
      });
      pending.delete(block.tool_use_id);
    }
  }

  return [...active.values()];
}

interface MonitorToolBlock {
  type?: string;
  id?: string;
  name?: string;
  tool_use_id?: string;
  content?: unknown;
  input?: { description?: unknown; timeout_ms?: unknown };
}

/** The task a Monitor result assigns when it starts watching. */
const STARTED_PATTERN = /Monitor started \(task ([A-Za-z0-9_-]+)/;

/** One background monitor a session started, recovered from its transcript. */
export interface SessionMonitor {
  /** Task id Claude Code assigned, as the Monitor result reported it. */
  id: string;
  /** Human-readable description of the watch. */
  description?: string;
  /** Milliseconds the watch stays alive unless its source ends first. */
  timeoutMs?: number;
  /** When the watch was started, in epoch milliseconds. */
  createdAt?: number;
  /** 1-based transcript line of the Monitor call; none for one from before a /clear. */
  line?: number;
}

/**
 * Background monitors a session's transcript still has running: every Monitor
 * whose result assigned a task id, minus those that ended. ShellTracker decides
 * that, as for the session's shells; it reads the transcript once more, but only
 * where a monitor was started, or a /clear may have left one running before it.
 * Like cron jobs, monitors live only in the session's memory.
 */
export async function readMonitors(s: SessionInfo): Promise<SessionMonitor[]> {
  /** Monitor calls waiting for the result that carries the task id. */
  const pending = new Map<
    string,
    { description?: string; timeoutMs?: number; createdAt?: number; line: number }
  >();
  const active = new Map<string, SessionMonitor>();
  let afterClear = false;

  for await (const { at, line, blocks, cleared } of readTranscriptBlocks<MonitorToolBlock>(s)) {
    if (cleared) afterClear = true;
    for (const block of blocks) {
      if (!block || typeof block !== "object") continue;

      if (block.type === "tool_use" && block.name === "Monitor") {
        const input = block.input ?? {};
        if (typeof block.id !== "string") continue;
        pending.set(block.id, {
          description: typeof input.description === "string" ? input.description : undefined,
          timeoutMs: typeof input.timeout_ms === "number" ? input.timeout_ms : undefined,
          createdAt: Number.isNaN(at) ? undefined : at,
          line,
        });
        continue;
      }

      if (block.type !== "tool_result") continue;
      const text = contentText(block.content);

      const started = STARTED_PATTERN.exec(text);
      if (started) {
        const taskId = started[1];
        const created = block.tool_use_id ? pending.get(block.tool_use_id) : undefined;
        if (taskId && created && block.tool_use_id) {
          active.set(taskId, {
            id: taskId,
            description: created.description,
            timeoutMs: created.timeoutMs,
            createdAt: created.createdAt,
            line: created.line,
          });
          pending.delete(block.tool_use_id);
        }
      }
    }
  }

  const path = active.size > 0 || afterClear ? await transcriptPath(s) : undefined;
  if (!path) return [...active.values()];
  const tracker = new ShellTracker(path);
  try {
    tracker.update(s);
  } catch {
    return [...active.values()];
  }
  return [...(afterClear ? tracker.carriedMonitors(s) : []), ...[...active.values()].filter((m) => !tracker.taskEnded(m.id, s))];
}

/** Every prompt a session's transcript records, oldest first. */
export async function readPrompts(s: SessionInfo): Promise<SessionPrompt[]> {
  const path = await transcriptPath(s);
  if (!path) return [];

  const lines = createInterface({
    input: createReadStream(path, "utf8"),
    crlfDelay: Infinity,
  });

  const prompts: SessionPrompt[] = [];
  let lineNo = 0;
  for await (const raw of lines) {
    lineNo++;
    const prompt = promptFromLine(raw, lineNo);
    if (prompt) prompts.push(prompt);
  }
  return prompts;
}

/** Where a search term occurred in a transcript. */
export interface TranscriptMatch {
  /** Total occurrences across the whole transcript. */
  matches: number;
  /** 1-based line number of the first occurrence. */
  line: number;
  /** Readable context around the first occurrence, on one line. */
  snippet: string;
}

const NO_MATCH: TranscriptMatch = { matches: 0, line: 0, snippet: "" };

/** Non-overlapping occurrences of `needle` in `haystack`; both already lowercase. */
function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, at + needle.length)) {
    count++;
  }
  return count;
}

/**
 * The human-readable text of a transcript line. A hit can sit in any JSON field
 * (tool input, prompt, reply), so unreadable lines fall back to their raw form.
 */
function readableLine(raw: string): string {
  try {
    const entry = JSON.parse(raw) as { message?: { content?: unknown }; lastPrompt?: unknown };
    const content = entry.message?.content;
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      const texts = content
        .map((block) =>
          block && typeof block === "object" && typeof (block as { text?: unknown }).text === "string"
            ? (block as { text: string }).text
            : "",
        )
        .filter(Boolean);
      if (texts.length > 0) return texts.join(" ");
    }
    if (typeof entry.lastPrompt === "string") return entry.lastPrompt;
  } catch {
    // Not JSON — the raw line is all there is.
  }
  return raw;
}

/** A one-line window of `text` around `index`, padded with ellipses. */
function snippetAround(text: string, index: number, width = 100): string {
  const start = Math.max(0, index - Math.floor(width / 2));
  const end = Math.min(text.length, start + width);
  const body = text.slice(start, end).trim();
  return `${start > 0 ? "…" : ""}${body}${end < text.length ? "…" : ""}`;
}

/**
 * Search one session's whole transcript for `term` (case-insensitive), streaming
 * the file so a multi-megabyte transcript never lands in memory at once.
 */
export async function searchTranscript(s: SessionInfo, term: string): Promise<TranscriptMatch> {
  const path = await transcriptPath(s);
  if (!path) return NO_MATCH;

  const needle = term.toLowerCase();
  const lines = createInterface({
    input: createReadStream(path, "utf8"),
    crlfDelay: Infinity,
  });

  let matches = 0;
  let first: { line: number; snippet: string } | undefined;
  let lineNo = 0;

  for await (const raw of lines) {
    lineNo++;
    const hits = countOccurrences(raw.toLowerCase(), needle);
    if (hits === 0) continue;
    matches += hits;
    if (first) continue;

    const readable = readableLine(raw).replace(/\s+/g, " ").trim();
    const at = readable.toLowerCase().indexOf(needle);
    const text = at >= 0 ? readable : raw.replace(/\s+/g, " ").trim();
    const index = at >= 0 ? at : text.toLowerCase().indexOf(needle);
    first = { line: lineNo, snippet: snippetAround(text, Math.max(0, index)) };
  }

  return first ? { matches, line: first.line, snippet: first.snippet } : NO_MATCH;
}

/**
 * Compress a transcript in place by trimming bulky string payloads (tool
 * results, tool inputs, and other oversized fields) while keeping every line
 * valid JSON so Claude Code can still resume the session. Returns byte counts.
 */
/** Trim bulky string payloads (and recursively arrays/objects) to at most `max` chars. */
export function trimValue(value: unknown, max: number = 800): unknown {
  if (typeof value === "string") {
    if (value.length <= max) return value;
    return `${value.slice(0, max)}… [compressed: ${value.length - max} more chars]`;
  }
  if (Array.isArray(value)) return value.map((v) => trimValue(v, max));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = trimValue(v, max);
    }
    return out;
  }
  return value;
}

export async function compressTranscript(
  path: string,
  summary?: string,
  cwd?: string,
): Promise<{
  originalBytes: number;
  newBytes: number;
  entries: number;
}> {
  const { readFile, writeFile, rename } = await import("node:fs/promises");
  const text = await readFile(path, "utf8");
  const originalBytes = Buffer.byteLength(text, "utf8");
  const MAX = 800;

  if (summary !== undefined) {
    const sessionId = path.split("/").pop()?.replace(/\.jsonl$/, "") ?? "";
    const msgId = randomUUID();
    const entryUuid = randomUUID();
    const requestRef = randomUUID();
    const compacted = JSON.stringify({
      parentUuid: null,
      isSidechain: false,
      message: {
        id: msgId,
        type: "message",
        role: "assistant",
        content: [{ type: "text", text: summary }],
        model: "beam-free",
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: {
          input_tokens: 0,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
          output_tokens: 0,
          output_tokens_details: { thinking_tokens: 0 },
          server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
          service_tier: "standard",
          cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 },
          inference_geo: "",
          iterations: [],
          speed: "standard",
          fallback_credit: null,
        },
      },
      apiBlockIndex: 1,
      requestRef,
      requestedModel: "beam-free",
      type: "assistant",
      uuid: entryUuid,
      timestamp: new Date().toISOString(),
      effort: "high",
      perTurnEffort: null,
      session_id: sessionId,
      sessionId,
      userType: "external",
      entrypoint: "cli",
      cwd,
      gitBranch: "main",
    });
    const newText = `${compacted}\n`;
    const tmp = `${path}.compact.tmp`;
    await writeFile(tmp, newText, "utf8");
    await rename(tmp, path);
    return {
      originalBytes,
      newBytes: Buffer.byteLength(newText, "utf8"),
      entries: 1,
    };
  }

  const lines = text.split(/\r?\n/);
  const out: string[] = [];
  let entries = 0;
  for (const line of lines) {
    if (line.trim() === "") {
      out.push(line);
      continue;
    }
    try {
      const obj = JSON.parse(line);
      out.push(JSON.stringify(trimValue(obj, MAX)));
      entries++;
    } catch {
      out.push(line);
    }
  }
  const newText = out.join("\n");
  const tmp = `${path}.compress.tmp`;
  await writeFile(tmp, newText, "utf8");
  await rename(tmp, path);
  return { originalBytes, newBytes: Buffer.byteLength(newText, "utf8"), entries };
}
