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

/** INFO: One live Claude Code session, as written to ~/.claude/sessions/<pid>.json. */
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
  /** INFO: Process start stamp; it tells a reused pid apart. */
  procStart?: string;
  /** INFO: Features the session's messaging socket advertises. */
  peerFeatures?: string[];
  /** INFO: Messaging-protocol version the session speaks. */
  peerProtocol?: number;
  /** INFO: Epoch milliseconds when `status` or `waitingFor` last changed. */
  statusUpdatedAt?: number;
}

export interface SessionInfo extends SessionFile {
  online: boolean;
  /** INFO: True when the live process is frozen by SIGSTOP; such a session is reported as idle. */
  stopped?: boolean;
  /**
   * INFO: Folder the session ended in, when its transcript shows it moved with cd. Offline sessions only; `--filter-project` matches both folders.
   */
  latestCwd?: string;
}

/** INFO: Values of the `--filter-*` flags, each a comma-separated list. */
export interface SessionFilter {
  filterName?: string;
  filterStatus?: string;
  filterHero?: string;
  filterProject?: string;
}

/** INFO: ~/.claude/sessions/names.json: the names the user set, keyed by sessionId. */
export type SessionNameRegistry = Record<string, string>;

/** REASON: Claude Code deletes its pid file, which carries the derived name, on exit, so this registry is the only durable store of a custom name. */
export async function readSessionNames(): Promise<SessionNameRegistry> {
  try {
    const parsed = JSON.parse(await readFile(namesFile(), "utf8")) as Record<string, unknown>;
    const names: SessionNameRegistry = {};
    for (const [sessionId, name] of Object.entries(parsed)) {
      if (typeof name === "string") names[sessionId] = name;
    }
    return names;
  } catch {
    // REASON: With no readable registry, sessions keep their derived names.
    return {};
  }
}

/** REASON: The entry is keyed by sessionId, so the name survives Claude Code's pid-file lifecycle and wins over the derived name. */
export async function setSessionName(sessionId: string, name: string): Promise<void> {
  const names = await readSessionNames();
  names[sessionId] = name;
  await mkdir(sessionsDir(), { recursive: true });
  await writeFile(namesFile(), prettyJsonFile(names), "utf8");
}

/**
 * REASON: `claude --resume <name>` finds a session by the titles in its transcript, so a rename adds the same lines that Claude Code writes for `-n`.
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
    // REASON: The registry is the primary store, so a failed transcript write must not fail the rename.
  }
}

/**
 * INFO: `promptHistoryOnly` makes the entry show in `prompts` listings but not in the chat window. Returns the entry's 1-based line number, or
 * undefined if the transcript could not be written.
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
    // INFO: The web chat's send id, passed only by the web talk route. The message also carries it as its msg_id, so the reader shows that peer
    // message as the person's own.
    ...(note?.webSendId && { webSendId: note.webSendId }),
  });
}

/**
 * REASON: A typed message carries no id, so the hold queue writes this mark just before typing a chat page message, and the reader gives its id to
 * the next typed message. The mark holds no text because Claude Code records the prompt itself.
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

/** INFO: Creates the transcript if needed. Returns the new line's 1-based number, or undefined when the write fails. */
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
 * REASON: ~/.claude/history.jsonl feeds the CLI's up-arrow history. Writing there leaves the transcript alone, so the chat window gets no duplicate
 * entry.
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
 * REASON: `claude --resume <name>` finds a transcript only from its project folder. That folder comes from the transcript's location because s.cwd
 * may differ after the session moved with cd.
 */
export async function transcriptProjectCwd(s: SessionInfo): Promise<string | undefined> {
  const path = await transcriptPath(s);
  if (!path) return s.cwd;
  const projectDir = basename(dirname(path));
  // INFO: The project dir name is an encoded path, so the matching cwd is looked up in the transcript's first 64 KiB.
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
 * REASON: Claude Code looks for a transcript only in the project directory of the folder it runs from. Returns the new path, or undefined when there
 * is no transcript.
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

export function splitFilterTerms(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((term) => term.trim().toLowerCase())
    .filter((term) => term !== "");
}

/**
 * INFO: An absent or empty filter passes; a comma-separated one matches any of its terms. The hero is in the transcript, so callers pass it in once
 * read.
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
    // REASON: Claude Code deletes the pid file that held an offline session's name, so the workspace folder, from which that name was derived, stands
    // in.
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
    // REASON: A session that moved counts under both its launch folder and its final folder.
    if (!matchesProjectFolder([s.cwd, s.latestCwd], folderTerms)) {
      return false;
    }
  }
  return true;
}

/** INFO: Text for an empty result, e.g. ` matching --filter-status=busy`. */
export function describeSessionFilter(filter: SessionFilter): string {
  const parts: string[] = [];
  if (filter.filterName !== undefined) parts.push(`--filter-name=${filter.filterName}`);
  if (filter.filterStatus !== undefined) parts.push(`--filter-status=${filter.filterStatus}`);
  if (filter.filterHero !== undefined) parts.push(`--filter-hero=${filter.filterHero}`);
  if (filter.filterProject !== undefined) parts.push(`--filter-project=${filter.filterProject}`);
  return parts.length > 0 ? ` matching ${parts.join(" ")}` : "";
}

/** INFO: The transcript facts that `session <target>` shows. */
export interface TranscriptMeta {
  /** INFO: Last Counter hero deployed in the session, e.g. "WANDA". */
  hero?: string;
  /** INFO: Git branch of the session's workspace. */
  branch?: string;
  /** INFO: Last prompt the session received, typed by the user or sent by another session. */
  lastPrompt?: string;
}

export function sessionLabel(s: { name?: string; sessionId: string }): string {
  return s.name ?? s.sessionId;
}

/** INFO: The returned transcriptPath is undefined when the original has no transcript, although an empty one is created for the new session. */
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

  // REASON: The new session id has no name of its own, so the original's effective name is pinned to it.
  await setSessionName(newSessionId, sessionLabel(s));

  return {
    newSessionId,
    transcriptPath: src ? dest : undefined,
    pinnedName: sessionLabel(s),
  };
}

/** INFO: Also removes the pinned name. transcriptRemoved is false when there was no transcript or it could not be deleted. */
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
    // REASON: A registry failure must not fail the delete.
  }
  return { transcriptRemoved };
}

/** INFO: An exact name, sessionId or pid wins; otherwise the target is a name prefix, so `session my-app` finds `my-app-05`. */
export function findSessions(sessions: SessionInfo[], target: string): SessionInfo[] {
  // REASON: A numeric target matches only that pid, because falling back to a name or sessionId could stop the wrong process.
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
 * REASON: A session's page URL goes stale when the session is auto-titled later, e.g. use-code-cli-d3 becomes "Interrupt button on use-code-cli-d3".
 * So with no exact or prefix match, any name containing the target counts; callers choose among several with pickBestSession.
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
    // INFO: EPERM means the process exists but this user may not signal it.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function isStopped(pid: number): boolean {
  return isProcessStopped(pid);
}

/** INFO: Bytes read from each end of a transcript when only a cwd is needed. */
const CWD_SCAN_BYTES = 65536;

const CWD_PATTERN = /"cwd":"((?:[^"\\]|\\.)*)"/g;

function lastCwdIn(text: string): string | undefined {
  const cwd = lastMatch(CWD_PATTERN, text);
  return cwd === undefined ? undefined : unescapeJsonString(cwd);
}

/**
 * REASON: A session that moves with cd keeps writing the new path, so the last cwd in the final 64 KiB tells `--filter-project` where it ended.
 * `start` is the last cwd in the first 64 KiB.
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

/** INFO: Undefined when the file is unreadable or its first 64 KiB holds no cwd. */
export async function readTranscriptCwd(path: string): Promise<string | undefined> {
  return (await readTranscriptCwds(path)).start;
}

/**
 * REASON: Another process may reuse a pid. /clear keeps the process but gives it a new session id, so this value tells a cleared session from a
 * stranger under the same pid.
 */
export function processId(s: { pid: number; procStart?: string; startedAt?: number }): string | undefined {
  const start = s.procStart ?? s.startedAt;
  return s.pid > 0 && start !== undefined ? `${s.pid}@${start}` : undefined;
}

/** INFO: The session the process runs now, which a /clear may have changed; undefined when that very process is gone. */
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

/** REASON: An unreadable session file does not prove that a process ended, so only its pid is checked. */
export function processGone(id: string | undefined): boolean {
  const pid = /^(\d+)@/.exec(id ?? "")?.[1];
  return !!pid && !isAlive(Number(pid));
}

/** INFO: Includes stale session files; `online` tells them apart. */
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
      // REASON: One unreadable or malformed session file must not hide the others.
    }
  }
  return sessions;
}

/**
 * REASON: Every naming record's `type` ("custom-title", "agent-name", "ai-title") ends with one of these. A needle starting with "-" is rare in JSON;
 * one starting with `"` makes the byte search about 2.5x slower.
 */
const NAME_RECORD_MARKERS = ['-title"', '-name"'].map((m) => Buffer.from(m));
const NEWLINE = 0x0a;

/**
 * REASON: Transcripts run to many MB, and a byte search is far cheaper than parsing every line. The caller still checks each candidate's `type`, so a
 * loose marker costs only a few extra parses. Lines come back in file order.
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
 * INFO: Claude Code writes `custom-title` or `agent-name` when the user names a session, and `ai-title` for its generated name. The user's name wins
 * even when an ai-title was written later.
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
      // REASON: A malformed line must not hide the names on other lines.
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

/** INFO: The name the user pinned wins over the one in the transcript. */
export async function offlineSessionName(sessionId: string, path: string): Promise<string | undefined> {
  return (await readSessionNames())[sessionId] ?? (await readTranscriptSessionName(path));
}

/**
 * REASON: The full scan and the by-sessionId lookup share this function so that both report the same cwd and name. It throws when the transcript
 * cannot be stat'ed.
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

/**
 * REASON: Claude Code removes ~/.claude/sessions/<pid>.json when a session exits but keeps its transcript at
 * ~/.claude/projects/<project>/<sessionId>.jsonl, so offline sessions are recovered from transcripts.
 */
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
        // REASON: One unreadable transcript must not hide the other sessions.
      }
    }
  }
  return out;
}

/**
 * REASON: The scan reads every transcript and takes about 1.4s with 1400 sessions. A changed projects dir drops the cache at once; a new transcript
 * inside a project dir does not change that mtime, so the TTL bounds how stale the cache gets.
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

export function clearOfflineSessionsCache(): void {
  offlineScanCache.clear();
}

async function cachedOfflineSessions(known: Set<string>): Promise<SessionInfo[]> {
  const key = projectsDir();
  const mtimeMs = await projectsMtimeMs();
  const cached = offlineScanCache.get(key);
  const fresh = cached && Date.now() - cached.at < OFFLINE_SCAN_TTL_MS && cached.mtimeMs === mtimeMs;
  // REASON: The scan covers live sessions too, because one may go offline within the TTL and must not vanish then.
  const sessions = fresh ? cached.sessions : await readOfflineSessions(new Set());
  if (!fresh) offlineScanCache.set(key, { at: Date.now(), mtimeMs, sessions });
  // REASON: readSessions renames entries in place, so the cached ones are copied.
  return sessions.filter((s) => !known.has(s.sessionId)).map((s) => ({ ...s }));
}

/** INFO: Newest activity first. */
export async function readSessions(includeOffline: boolean): Promise<SessionInfo[]> {
  const sessions = await readSessionsLive();
  if (includeOffline) {
    const known = new Set(sessions.map((s) => s.sessionId));
    sessions.push(...(await cachedOfflineSessions(known)));
  }
  // REASON: A derived pid-file name, e.g. "use-code-cli-53", says less than the transcript's title, so the title replaces it. User-set names stay.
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

/** INFO: Claude Code's directory name for a workspace path, e.g. "/w/my.app" becomes "-w-my-app". */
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

/** REASON: The scan of every project dir is a fallback, so that a changed directory encoding never hides the transcript. */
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
 * INFO: Reads only this session's transcript, yet reports the same cwd and name as the full scan. Null when no transcript exists or it cannot be
 * read.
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
  // REASON: A pinned registry name beats the transcript's, as in the full scan.
  applySessionNames([session], await readSessionNames());
  return { ...session, stopped: false, waitingFor: undefined };
}

/** INFO: Looks for <sessionId>.jsonl in each project directory and reads no transcript. */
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
 * REASON: The git branch and last prompt are written throughout a session, so 1 MiB from each end covers them without reading a huge transcript in
 * full.
 */
const SCAN_BYTES = 1024 * 1024;

/** REASON: A Deploy call or a model id is shorter than this many bytes, so chunks that overlap by it show one straddling a chunk boundary whole. */
const CHUNK_OVERLAP_BYTES = 512;

const DEPLOY_PATTERN =
  /"name"\s*:\s*"mcp__Counter___Counter__Deploy"\s*,\s*"input"\s*:\s*\{\s*"callSign"\s*:\s*"([A-Za-z0-9_-]+)"/g;

function lastMatch(re: RegExp, text: string): string | undefined {
  return lastMatchAt(re, text)?.value;
}

/** INFO: `at` is where the last match starts; `value` is its first capture. */
function lastMatchAt(re: RegExp, text: string): { at: number; value: string } | undefined {
  let found: { at: number; value: string } | undefined;
  for (const m of text.matchAll(re)) found = { at: m.index, value: m[1] ?? "" };
  return found;
}

/** INFO: The record of the prompt the user typed last. */
const LAST_PROMPT_PATTERN =
  /"type"\s*:\s*"last-prompt"\s*,\s*"lastPrompt"\s*:\s*"((?:[^"\\]|\\.)*)"/g;

/**
 * REASON: A message from another Claude session arrives as a plain user message, so it counts as a prompt. The capture starts after the fixed prefix,
 * which is never shown.
 */
const PEER_PROMPT_PATTERN =
  /"type"\s*:\s*"user"[^\n]*?"content"\s*:\s*"Another Claude session sent a message:\\n((?:[^"\\]|\\.)*)"/g;

/** INFO: The markup Claude Code wraps around a message from another session. */
const PEER_ENVELOPE_PATTERN = /<\/?cross-session-message[^>]*>/g;

/** INFO: The note Claude Code appends to a message from another session. */
const PEER_WRAPPER_PATTERN = /This came from another Claude session — not typed by your user\./g;

/** INFO: The transcript entry of a prompt that the human typed or sent. */
const HUMAN_PROMPT_PATTERN = /"type"\s*:\s*"user"[^\n]*?"turnOrigin"\s*:\s*"human"/g;

/**
 * REASON: Claude Code rewrites the `last-prompt` record every turn with the old value, so its position cannot show whether a peer message came later;
 * the typed prompt's own entry can. Old transcripts without that entry's marker fall back to the record's position.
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
 * REASON: A hero can be redeployed at any point, so the latest Deploy may be far from both ends. The scan runs backwards and stops at the first chunk
 * that holds one.
 */
async function findHero(path: string, size: number): Promise<string | undefined> {
  let end = size;
  while (end > 0) {
    const start = Math.max(0, end - SCAN_BYTES);
    const chunk = await readChunk(path, start, end - start + CHUNK_OVERLAP_BYTES);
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
 * REASON: The transcript is the only local record of the model a session's last turn ran on. The control protocol reports `current_model` only in the
 * initialize handshake (CLI 2.1.332), and the session file has no model.
 */
const ASSISTANT_MODEL_PATTERN = /"model"\s*:\s*"((?:[^"\\]|\\.)*)"/g;
/** INFO: Placeholder model on assistant entries that the CLI generates itself. */
const SYNTHETIC_MODEL = "<synthetic>";
function lastRealModel(chunk: string): string | undefined {
  // REASON: A local command's reply has the placeholder model and lands after the real turn, so placeholders are skipped.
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
  // REASON: The newest turn names the current model, so the scan runs backwards from the end and stops at the first chunk that holds one.
  let end = size;
  while (end > 0) {
    const start = Math.max(0, end - SCAN_BYTES);
    const chunk = await readChunk(path, start, end - start + CHUNK_OVERLAP_BYTES);
    const model = lastRealModel(chunk);
    if (model) return model;
    end = start;
  }
  return undefined;
}

export interface SessionPrompt {
  /** INFO: "typed" is the human at the keyboard; "peer" is another Claude session. */
  kind: "typed" | "peer";
  /** INFO: 1-based transcript line number. */
  line: number;
  /** INFO: Epoch milliseconds when the prompt arrived. */
  timestamp?: number;
  /** INFO: Prompt text without the cross-session envelope. */
  text: string;
}

/** INFO: The prefix Claude Code puts on a message from another session. */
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

/** INFO: Only text blocks count; images and tool blocks are dropped. */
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
 * REASON: Tool results and system-injected entries also have `type: "user"`, so only a human or peer origin marks a real prompt. Undefined for any
 * other line.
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

  // REASON: Claude Code records a message from another session as a plain user entry with no origin or turnOrigin, so its envelope text marks it as a
  // peer prompt.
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
  // REASON: turnOrigin says whose turn it is, not who wrote the line: the output of a command the person ran is "human" too. So the sender rule that
  // the chat uses decides.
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

/** INFO: One cron job a session scheduled, recovered from its transcript. */
export interface SessionCron {
  /** INFO: Job id from CronCreate's result. */
  id: string;
  /** INFO: Cron expression, e.g. "2-59/5 * * * *". */
  cron: string;
  /** INFO: Readable schedule from the result, e.g. "Every 5 minutes". */
  schedule?: string;
  recurring: boolean;
  /** INFO: The prompt the job runs each time it fires. */
  prompt: string;
  /** INFO: Epoch milliseconds when the job was created. */
  createdAt?: number;
  /** INFO: 1-based transcript line of the CronCreate call. */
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

/** INFO: A CronCreate result, e.g. "Scheduled recurring job ab12 (Every 5 minutes)". Captures the job id and the schedule. */
const SCHEDULED_PATTERN =
  /Scheduled\s+(?:recurring\s+|one-shot\s+|one-time\s+|single\s+)?job\s+([A-Za-z0-9_-]+)(?:\s*\(([^)]*)\))?/;

/** INFO: A CronDelete result, e.g. "Cancelled job ab12". */
const CANCELLED_PATTERN = /Cancelled\s+job\s+([A-Za-z0-9_-]+)/;

/**
 * INFO: `line` is the 1-based position in the transcript, skipped lines included. `at` is in epoch milliseconds, or NaN without a timestamp.
 * `cleared` means that a /clear started this transcript.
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
 * REASON: Claude Code keeps cron jobs in memory only, so the transcript is the only durable record. A job counts when a CronCreate result gave it an
 * id and no CronDelete result cancelled it.
 */
export async function readCronJobs(s: SessionInfo): Promise<SessionCron[]> {
  /** INFO: CronCreate calls, keyed by tool_use id, waiting for the result that carries the job id. */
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

/** INFO: A Monitor result, e.g. "Monitor started (task ab12". Captures the task id. */
const STARTED_PATTERN = /Monitor started \(task ([A-Za-z0-9_-]+)/;

/** INFO: One background monitor a session started, recovered from its transcript. */
export interface SessionMonitor {
  /** INFO: Task id from the Monitor result. */
  id: string;
  description?: string;
  /** INFO: Milliseconds the watch stays alive unless its source ends first. */
  timeoutMs?: number;
  /** INFO: Epoch milliseconds when the watch was started. */
  createdAt?: number;
  /** INFO: 1-based transcript line of the Monitor call; unset for a monitor started before a /clear. */
  line?: number;
}

/**
 * REASON: Monitors live only in the session's memory, so they are recovered from the transcript. ShellTracker decides which ones ended, as it does
 * for shells. It reads the transcript again, so it runs only after a monitor started or a /clear.
 */
export async function readMonitors(s: SessionInfo): Promise<SessionMonitor[]> {
  /** INFO: Monitor calls, keyed by tool_use id, waiting for the result that carries the task id. */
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

/** INFO: Oldest first. */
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

export interface TranscriptMatch {
  /** INFO: Occurrences across the whole transcript. */
  matches: number;
  /** INFO: 1-based line number of the first occurrence. */
  line: number;
  /** INFO: One line of readable context around the first occurrence. */
  snippet: string;
}

const NO_MATCH: TranscriptMatch = { matches: 0, line: 0, snippet: "" };

/** INFO: Both strings must already be lowercase. Occurrences do not overlap. */
function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, at + needle.length)) {
    count++;
  }
  return count;
}

/** REASON: A hit can sit in any JSON field, such as tool input, so a line with no readable text comes back raw. */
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
    // REASON: A line that is not JSON comes back raw.
  }
  return raw;
}

/** INFO: One line of up to `width` characters, with an ellipsis on each side that was cut. */
function snippetAround(text: string, index: number, width = 100): string {
  const start = Math.max(0, index - Math.floor(width / 2));
  const end = Math.min(text.length, start + width);
  const body = text.slice(start, end).trim();
  return `${start > 0 ? "…" : ""}${body}${end < text.length ? "…" : ""}`;
}

/** REASON: The file is streamed so that a multi-megabyte transcript is never held in memory at once. The search ignores case. */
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

/** INFO: Cuts strings longer than `max` characters, at any depth, and notes how many characters were cut. */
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

/**
 * REASON: Every line stays valid JSON so that Claude Code can still resume the session. A given `summary` replaces the whole transcript with one
 * assistant entry.
 */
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
