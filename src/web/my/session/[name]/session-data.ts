import { readFileSync } from "node:fs";
import { normalizeText } from "../../../../lib/output/format";
import { LABEL_META_KEY, matchToolKey } from "../../../../lib/web/tool-label-meta";
import { sessionStatusRank } from "../../../../lib/status";
import { encodeProjectDir, findSessionsFuzzy, readSessions, findOfflineTranscriptPath } from "../../../../lib/sessions";
import { isSessionId } from "../../../../lib/session-id";
import { getProjectPo } from "../../../../lib/stores/project-store";
import { parseTranscript } from "../../../../lib/transcript";
import { aiTool } from "../../../../scripts/index";
import { isPtyLaunched } from "../../../../lib/session-pty-id";
import { endedSession } from "../../../../lib/ended-session";
import { projectPeers } from "./project-peers";
import type { PeerSummary } from "./project-sessions";

/** Pick the best candidate from a list of sessions (pure). */
export function pickBestSession<T extends { online?: boolean; status?: string; updatedAt?: number }>(matches: T[]): T | null {
  if (matches.length === 0) return null;
  if (matches.length === 1) return matches[0] ?? null;
  const sorted = [...matches].sort((a, b) => {
    if (a.online !== b.online) return a.online ? -1 : 1;
    const r = sessionStatusRank(b.status) - sessionStatusRank(a.status);
    if (r !== 0) return r;
    return (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
  });
  return sorted[0] ?? null;
}

function metadataInput(tool: any): Record<string, string> | null {
  const toolName = String(tool?.name ?? "")
    .trim()
    .toLowerCase();
  const keyName = matchToolKey(toolName);
  const key = keyName ? LABEL_META_KEY[keyName] : undefined;
  if (key === "description") {
    const description = normalizeText(tool?.input?.description);
    return description ? { description } : null;
  }
  if (key === "file_path") {
    const filePath =
      normalizeText(tool?.input?.file_path) || normalizeText(tool?.input?.path);
    return filePath ? { file_path: filePath } : null;
  }
  if (key === "method") {
    const method = normalizeText(tool?.input?.method);
    return method ? { method } : null;
  }
  return null;
}

/** Strip tool payloads but keep only label metadata inside input so folds can
 *  be labeled before their full payload is fetched. */
export function stripToolResults(entries: any[]): void {
  for (const e of entries) {
    if (!Array.isArray(e?.tools)) continue;
    e.tools = e.tools.map((t: any) => {
      const { input: _i, result: _r, resultHtml: _h, fileDiffs: _d, ...keep } = t ?? {};
      const nextInput = metadataInput(t);
      return { ...keep, ...(nextInput ? { input: nextInput } : {}) };
    });
  }
}

/** Strip thinking content from every entry (mutates in place). */
export function stripThinking(entries: any[]): void {
  for (const e of entries) {
    if (e && "thinking" in e) {
      (e as any).hasThinking = !!(e as any).thinking;
      delete (e as any).thinking;
    }
  }
}

/**
 * Drop `text` where `html` carries the same body (mutates in place). The
 * browser renders html first, so text was the larger half of the payload sent
 * twice. User entries keep text: the pinned-row teaser and the optimistic-send
 * reconcile in SessionView compare against it.
 */
export function stripRedundantText(entries: any[]): void {
  for (const e of entries) {
    if (e && e.role !== "user" && e.html && "text" in e) delete e.text;
  }
}

/** Newest transcript entries server-rendered into the session page, so it
 *  never opens on an empty "Loading" screen; the SSE snapshot fills the rest. */
export const SSR_TAIL_ENTRIES = 50;

/**
 * Parse a transcript into browser-ready entries, stripped exactly like the API
 * and SSE payloads. `tail` keeps only the newest N (stripping runs on those
 * only). The whole file is parsed either way: tool results pair with earlier
 * tool uses, so a tail of raw lines would parse differently.
 */
export function readBrowserEntries(transcriptPath: string, tail?: number): any[] {
  const lines = readFileSync(transcriptPath, "utf-8").split(/\n/).filter(Boolean);
  let entries: any[] = parseTranscript(lines);
  if (tail !== undefined) entries = tail > 0 ? entries.slice(-tail) : [];
  // Lazy-load tool results and thinking: the browser fetches them when a fold opens.
  stripToolResults(entries);
  stripThinking(entries);
  stripRedundantText(entries);
  return entries;
}

/** SSR tail for the status-only path; never fails the page (SSE recovers). */
function tailEntriesOf(path: string | undefined, tail: number | undefined): any[] {
  if (!path || !tail) return [];
  try {
    return readBrowserEntries(path, tail);
  } catch {
    return [];
  }
}

/** Find the tool with the given id across all entries; returns its data or undefined. */
export function findToolById(
  entries: any[],
  toolId: string,
): { input?: any; result?: string; resultHtml?: string; fileDiffs?: (string | null)[] } | undefined {
  for (const e of entries) {
    if (!Array.isArray(e?.tools)) continue;
    for (const t of e.tools) {
      if (t?.id === toolId) {
        return { input: t.input, result: t.result, resultHtml: t.resultHtml, ...(t.fileDiffs && { fileDiffs: t.fileDiffs }) };
      }
    }
  }
  return undefined;
}

/**
 * When a name is ambiguous (multiple sessions share it), pick the best candidate
 * instead of failing. Prefer live sessions, then "busy"/"waiting"/"active" over
 * "shell", then the most recently updated. Returns a unique target (sessionId or pid)
 * that the `session` command can resolve unambiguously, or null if none.
 */
export async function resolveSessionTarget(
  name: string,
  readSessionsFn: (includeOffline: boolean) => Promise<any[]> = readSessions,
): Promise<string | null> {
  if (!name) return null;
  // Prefer the cheap live-only read; fall back to the full offline scan only
  // when no live session matches (avoids the ~2s cost on the hot path).
  let all = await readSessionsFn(false);
  let matches = findSessionsFuzzy(all, name);
  if (matches.length === 0) {
    // Fast offline path: direct lookup by sessionId (O(project dirs)) avoids
    // the ~1.8s full readSessions(true) scan. Falls back to the full scan for
    // name/prefix matching.
    const tp = await findOfflineTranscriptPath(name);
    if (tp) return name;
    all = await readSessionsFn(true);
    matches = findSessionsFuzzy(all, name);
  }
  if (matches.length === 0) return null;
  const pick = pickBestSession(matches);
  if (!pick) return null;
  return pick.pid ? String(pick.pid) : pick.sessionId;
}

export interface SessionData {
  success: boolean;
  error?: string;
  data?: {
    name?: string | null;
    transcriptPath?: string | null;
    entries?: any[];
    online?: boolean;
    status?: string | null;
    waitingFor?: string | null;
    /** Session file `updatedAt` (epoch ms or ISO). */
    updatedAt?: number | string | null;
    /** When status/waitingFor last changed: how fresh the waiting reason is. */
    statusUpdatedAt?: number | string | null;
    stopped?: boolean;
    hero?: string | null;
    /** Session identity: the same-project session switcher keys off it. */
    sessionId?: string | null;
    /** The live process behind it (processId): stays the same over /clear. */
    process?: string;
    cwd?: string | null;
    /** "pty" when the session's process was launched by our pty host. */
    launchedBy?: "pty" | null;
    /** Live sessions sharing this cwd (incl. this one), when requested: lets
     *  the page reserve the switcher strip before the peers arrive. */
    projectSize?: number;
    /** The project's PO session name (`use-code-cli project` prints `po`), when
     *  requested: the switcher marks that session and only it. */
    projectPo?: string;
    /** The switcher strip's chips, when requested: the page renders them in
     *  its HTML, so they no longer wait for the stream's first push. Absent
     *  (never empty) when the listing failed, which keeps the placeholders. */
    peers?: PeerSummary[];
  };
  message?: string;
}

/** Hero from transcript metadata is authoritative; session-list data is a fallback. */
async function sessionHero(
  s: { cwd?: string; sessionId?: string; hero?: string | null } | null | undefined,
  readMeta: (s: { cwd: string; sessionId: string }) => Promise<{ hero?: string | null }>,
): Promise<string | null> {
  const fallback = s?.hero ?? null;
  if (!s?.cwd || !s?.sessionId) return fallback;
  try {
    const meta = await readMeta({ cwd: s.cwd, sessionId: s.sessionId });
    return typeof meta?.hero === "string" && meta.hero.trim()
      ? meta.hero
      : fallback;
  } catch {
    return fallback;
  }
}

/** "pty" when the session's process tree belongs to a pty job, else null. */
async function launchedByForPid(pid: number | null | undefined): Promise<"pty" | null> {
  return (await isPtyLaunched(pid)) ? "pty" : null;
}

/** An offline session's page data, before its entries and project. */
function endedData(sessionId: string, known: { name?: string; cwd?: string | null }): NonNullable<SessionData["data"]> {
  return {
    name: known.name ?? sessionId,
    transcriptPath: null,
    entries: [],
    online: false,
    status: "offline",
    waitingFor: null,
    updatedAt: null,
    statusUpdatedAt: null,
    stopped: false,
    hero: null,
    sessionId,
    cwd: known.cwd ?? null,
    launchedBy: null,
  };
}

/**
 * A session that ended before its first message: not live, no transcript, but
 * known to have run. Null for every other session, and for an unknown id.
 */
export async function fetchEndedWithoutMessages(sessionId: string): Promise<SessionData | null> {
  if (!isSessionId(sessionId)) return null;
  const libs = await import("../../../../lib/sessions");
  if ((await libs.readSessionsLive()).some((s) => s.online && s.sessionId === sessionId)) return null;
  if (await libs.findOfflineTranscriptPath(sessionId)) return null;
  const ended = await endedSession(sessionId);
  return ended && { success: true, data: endedData(sessionId, ended) };
}

/** Live-only status refresh for SSE pushes; reads transcript hero metadata
 *  unless the caller knows the transcript has not changed. */
export async function fetchSessionStatus(
  name: string,
  options?: { includeHero?: boolean }
): Promise<SessionData> {
  if (!name) return { success: false, error: "missing name" };
  const libs = await import("../../../../lib/sessions");
  const all = await libs.readSessionsLive();
  const matches = libs.findSessionsFuzzy(all, name);
  const s = pickBestSession(matches);
  if (!s) return { success: false, error: "session not found" };
  return {
    success: true,
    data: {
      name: s.name ?? name,
      transcriptPath: null,
      entries: [],
      online: s.online ?? false,
      status: s.status ?? null,
      waitingFor: s.waitingFor ?? null,
      updatedAt: s.updatedAt ?? null,
      statusUpdatedAt: s.statusUpdatedAt ?? null,
      stopped: s.stopped ?? false,
      hero:
        options?.includeHero === false
          ? undefined
          : await sessionHero(s, libs.readTranscriptMeta),
      sessionId: s.sessionId ?? null,
      cwd: s.cwd ?? null,
      launchedBy: await launchedByForPid(s.pid),
    },
  };
}

// Shared by the API route (/api/session) and the page's loadData (SSR initial
// render of the transcript) so both read the session identically.
export async function fetchSessionData(
  name: string,
  options?: {
    includeEntries?: boolean;
    /** With includeEntries: false, still return the newest N stripped entries
     *  (the page's SSR first paint) while keeping the cheap status path. */
    tailEntries?: number;
    /** With includeEntries: false, also report data.projectSize (free: counted
     *  from the live session list this path reads anyway). */
    projectSize?: boolean;
    /** With includeEntries: false, also report data.projectPo (the session the
     *  project names as its PO) so the switcher marks exactly one. */
    projectPo?: boolean;
    /** With includeEntries: false, also report data.peers (the switcher's
     *  same-project chips) — one shared session listing, cached for the
     *  stream connect that follows. */
    peers?: boolean;
  },
): Promise<SessionData> {
  const includeEntries = options?.includeEntries !== false;
  const tail = options?.tailEntries;
  if (!name) return { success: false, error: "missing name" };

  // Lightweight status-only path: resolve the session directly from the
  // in-memory/on-disk session list without running the `session` command
  // (which reads transcript metadata / crons / monitors) — keeps the 1s poll
  // cheap.
  if (!includeEntries) {
    const libs = await import("../../../../lib/sessions");
    let all = await libs.readSessions(false);
    const live = all;
    // Project size for the switcher strip, from the list already read (no
    // extra I/O). Counts this session once even when offline (absent from
    // `live`): the strip shows live peers plus the current page.
    const sizeOf = (self: { cwd?: string | null; sessionId?: string | null }) =>
      options?.projectSize && self.cwd
        ? { projectSize: live.filter((x: any) => x?.cwd === self.cwd && x?.sessionId !== self.sessionId).length + 1 }
        : {};
    // The PO the project names (stored override or `po-<folder>`). A pure
    // file read of the project state, so it costs nothing per request.
    const poOf = (self: { cwd?: string | null }) =>
      options?.projectPo && self.cwd ? { projectPo: getProjectPo(encodeProjectDir(self.cwd), self.cwd) } : {};
    // Chips for the switcher strip, from the same listing the stream uses
    // (shared cache), so the SSR markup and the first push agree. A live
    // session is in its own list, so an empty one means the listing failed:
    // omit the field and let the placeholders stand until the stream answers.
    // An offline session is not: empty then means no live session here.
    const peersOf = async (self: { cwd?: string | null; online?: boolean }) => {
      if (!options?.peers || !self.cwd) return {};
      const peers = await projectPeers(self.cwd);
      return peers.length || !self.online ? { peers } : {};
    };
    let matches = libs.findSessionsFuzzy(all, name);
    if (matches.length === 0) {
      const tp = await libs.findOfflineTranscriptPath(name);
      const offline = async (self: { name?: string; cwd: string | null }): Promise<SessionData> => {
        const at = { cwd: self.cwd, sessionId: name, online: false };
        return { success: true, data: { ...endedData(name, self), entries: tailEntriesOf(tp, tail), ...sizeOf(at), ...poOf(at), ...(await peersOf(at)) } };
      };
      if (tp) {
        // From the transcript's first lines, as the full scan reads it: its
        // project brings the switcher strip, without that scan's ~1.4s.
        const cwd = (await libs.readTranscriptCwd(tp)) ?? null;
        return offline({ cwd, name: (await libs.offlineSessionName(name, tp)) ?? (await endedSession(name))?.name });
      }
      // A UUID that has no transcript on disk can never match a session: the
      // full offline scan would only cost ~1.4s before failing. Non-UUID names
      // still get the scan (they may match an offline session by name).
      if (isSessionId(name)) {
        const ended = await endedSession(name);
        return ended ? offline({ name: ended.name, cwd: ended.cwd ?? null }) : { success: false, error: "session not found" };
      }
      all = await libs.readSessions(true);
      matches = libs.findSessionsFuzzy(all, name);
    }
    const s = pickBestSession(matches);
    if (!s) return { success: false, error: "session not found" };
    const path = tail && s.cwd && s.sessionId ? await libs.transcriptPath({ cwd: s.cwd, sessionId: s.sessionId }) : undefined;
    return {
      success: true,
      data: {
        name: (s.name ?? name),
        transcriptPath: null,
        entries: tailEntriesOf(path, tail),
        online: s.online ?? false,
        status: s.status ?? null,
        waitingFor: s.waitingFor ?? null,
        updatedAt: s.updatedAt ?? null,
        statusUpdatedAt: s.statusUpdatedAt ?? null,
        stopped: s.stopped ?? false,
        hero: await sessionHero(s, libs.readTranscriptMeta),
        sessionId: s.sessionId ?? null,
        ...(s.online && { process: libs.processId(s) }),
        cwd: s.cwd ?? null,
        launchedBy: await launchedByForPid(s.pid),
        ...sizeOf(s),
        ...poOf(s),
        ...(await peersOf(s)),
      },
    };
  }

  const target = (await resolveSessionTarget(name)) ?? name;
  const result = (await aiTool.execute({ command: "session", target, json: true })) as {
    success?: boolean;
    data?: { transcriptPath?: string | null; name?: string | null; online?: boolean; status?: string | null; waitingFor?: string | null; updatedAt?: string | null; statusUpdatedAt?: string | null; stopped?: boolean; hero?: string | null; sessionId?: string | null; cwd?: string | null; pid?: number };
    message?: string;
  };

  if (!result?.success) {
    return (await fetchEndedWithoutMessages(name)) ?? { success: false, error: result?.message || "session not found" };
  }

  const transcriptPath = result.data?.transcriptPath ?? null;
  if (!transcriptPath) {
    // No transcript yet (e.g. a freshly started session): show session info
    // with an empty entry list instead of a 404.
    return {
      success: true,
      data: {
        name: result.data?.name || name,
        transcriptPath: null,
        entries: [],
        online: result.data?.online ?? false,
        status: result.data?.status ?? null,
        waitingFor: result.data?.waitingFor ?? null,
        updatedAt: result.data?.updatedAt ?? null,
        statusUpdatedAt: result.data?.statusUpdatedAt ?? null,
        stopped: result.data?.stopped ?? false,
        hero: result.data?.hero ?? null,
        sessionId: result.data?.sessionId ?? null,
        cwd: result.data?.cwd ?? null,
        launchedBy: await launchedByForPid(result.data?.pid),
      },
    };
  }

  try {
    const entries = readBrowserEntries(transcriptPath);
    return {
      success: true,
      data: {
        name: result.data?.name || name,
        transcriptPath,
        entries,
        online: result.data?.online ?? false,
        status: result.data?.status ?? null,
        waitingFor: result.data?.waitingFor ?? null,
        updatedAt: result.data?.updatedAt ?? null,
        statusUpdatedAt: result.data?.statusUpdatedAt ?? null,
        stopped: result.data?.stopped ?? false,
        hero: result.data?.hero ?? null,
        sessionId: result.data?.sessionId ?? null,
        cwd: result.data?.cwd ?? null,
        launchedBy: await launchedByForPid(result.data?.pid),
      },
    };
  } catch {
    return { success: false, error: "cannot read transcript" };
  }
}

export interface ToolResultData {
  success: boolean;
  input?: any;
  result?: string;
  resultHtml?: string;
  /** Bash file-change diff bodies, one per fileChanges row. */
  fileDiffs?: (string | null)[];
  error?: string;
}

/** Shared loader: resolve the session and parse its transcript into entries.
 *  Returns either `{ entries }` on success or `{ error }` on failure, so the
 *  two lazy-fetch endpoints (tool results and thinking) stay in sync. */
async function loadTranscriptEntries(name: string): Promise<{ entries: ReturnType<typeof parseTranscript> } | { error: string }> {
  const target = (await resolveSessionTarget(name)) ?? name;
  const result = (await aiTool.execute({ command: "session", target, json: true })) as {
    success?: boolean;
    data?: { transcriptPath?: string | null };
    message?: string;
  };
  if (!result?.success) return { error: result?.message || "session not found" };
  const transcriptPath = result.data?.transcriptPath ?? null;
  if (!transcriptPath) return { error: "no transcript" };
  try {
    const lines = readFileSync(transcriptPath, "utf-8").split(/\n/).filter(Boolean);
    return { entries: parseTranscript(lines) };
  } catch {
    return { error: "cannot read transcript" };
  }
}

export async function fetchToolResult(name: string, toolId: string): Promise<ToolResultData> {
  if (!name || !toolId) return { success: false, error: "missing name or toolId" };
  const loaded = await loadTranscriptEntries(name);
  if ("error" in loaded) return { success: false, error: loaded.error };
  const tool = findToolById(loaded.entries, toolId);
  if (tool) {
    return { success: true, input: tool.input, result: tool.result, resultHtml: tool.resultHtml, ...(tool.fileDiffs && { fileDiffs: tool.fileDiffs }) };
  }
  return { success: false, error: "tool not found" };
}

export interface ThinkingData {
  success: boolean;
  thinking?: string;
  error?: string;
}

export async function fetchThinking(name: string, entryId: number): Promise<ThinkingData> {
  if (!name || entryId === undefined || entryId === null || Number.isNaN(entryId) || !Number.isInteger(entryId)) {
    return { success: false, error: "missing name or index" };
  }
  const loaded = await loadTranscriptEntries(name);
  if ("error" in loaded) return { success: false, error: loaded.error };
  // Prefer identity-based lookup (physical line id) so a shifted transcript
  // can't return the wrong entry; fall back to positional index for older
  // transcripts whose entries carry no id.
  const hasIds = loaded.entries.some((e: any) => typeof e?.id === "number");
  const entry = hasIds
    ? loaded.entries.find((e: any) => e?.id === entryId)
    : loaded.entries[entryId];
  if (!entry) return { success: false, error: "entry not found" };
  return { success: true, thinking: entry.thinking };
}
