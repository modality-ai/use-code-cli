import { closeSync, openSync, readSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { SESSION_EVENTS_POLL_INTERVAL_MS, SESSION_PEERS_TTL_MS } from "../../../../../config/constants";
import { sseResponse } from "../../../../../lib/sse";
import type { ShellInfo, ShellsMessage } from "../../../../../lib/shells";
import { type TranscriptEntry } from "../../../../../lib/transcript";
import { readTranscriptTail, type TranscriptTailState } from "../../../../../lib/transcript-tail";
import { aiTool } from "../../../../../scripts/index";
import { processGone, processId, sessionOfProcess, sessionsDir, transcriptPath as transcriptPathOf, type SessionFile } from "../../../../../lib/sessions";
import { sendStates } from "../../../../../lib/send-hold";
import { projectPeers } from "../../../session/[name]/project-peers";
import { fetchEndedWithoutMessages, fetchSessionData, fetchSessionStatus, resolveSessionTarget, stripRedundantText, stripToolResults, stripThinking, type SessionData } from "../../../session/[name]/session-data";
import type { PeerSummary } from "../../../session/[name]/project-sessions";

const TOOL_MARKER = /"type"\s*:\s*"(?:tool_use|tool_result)"/;
const THINK_CLOSE_MARKER = /<\/think/;
/** Names the image of the message before it, which may be in an earlier batch. */
const IMAGE_NOTE_MARKER = /\[Image: source: /;

/**
 * Check raw bytes appended since the last read for markers that force a full
 * re-parse. Tool uses pair with results across lines, and a think block can be
 * split across tail batches — in both cases only a whole-file parse sees the
 * complete picture that parseTranscript's per-message coalescing needs.
 */
function appendedNeedsResync(path: string, state: TranscriptTailState): boolean {
  const start = state.offset + state.pending.length;
  try {
    const size = statSync(path).size;
    if (size <= start) return false;
    const fd = openSync(path, "r");
    try {
      const buf = Buffer.alloc(size - start);
      const read = readSync(fd, buf, 0, buf.length, start);
      const text = buf.toString("utf8", 0, read);
      return TOOL_MARKER.test(text) || THINK_CLOSE_MARKER.test(text) || IMAGE_NOTE_MARKER.test(text);
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}

/**
 * What the hold queue says, by send id. A held message can be delivered, fail
 * or be discarded by any process, so each push carries the state on disk and
 * the page looks up its own. Ids only; undefined (unknown) if unreadable.
 */
const heldSends = () => sendStates().catch(() => undefined);

let warnedNoMsgId = false;
/** Once per server process: the one sign that web messages lost their label. */
function warnNoMsgId(missing: TranscriptTailState["memory"]["idMissing"]): void {
  if (!missing || warnedNoMsgId) return;
  warnedNoMsgId = true;
  console.warn("[web-send] Claude Code recorded a message without msg_id: web messages will read Automated", {
    claudeCodeVersion: missing.version ?? "unknown",
  });
}

/** The process behind a live session, as its own registry file names it. */
async function processOf(pid: number | undefined): Promise<string | undefined> {
  if (!pid) return undefined;
  try {
    return processId(JSON.parse(await readFile(join(sessionsDir(), `${pid}.json`), "utf8")) as SessionFile);
  } catch {
    return undefined;
  }
}

/**
 * SSE stream of live transcript entries and status for one session.
 * Full snapshot on connect/resync; later pushes carry appended entries only,
 * while each poll refreshes status even when the transcript is unchanged.
 *
 * /clear gives a running process a new session id and transcript. The stream
 * follows its process there, and a page that reconnects names it (`?process=`),
 * so a /clear made while the tab was hidden is found too. Without that name the
 * session asked for is the one shown, also when it is an old one.
 */
export async function GET(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const name = url.searchParams.get("name") || "";
  // Opt-in: multiplexed same-project peers for the switcher strip.
  const wantPeers = url.searchParams.get("peers") === "1";
  if (!name) {
    return Response.json({ success: false, error: "missing name" }, { status: 400 });
  }

  // Resolve once: the same target feeds the `session` command and the status
  // snapshot, so a reconnect does not read the session list three times.
  const followed = await sessionOfProcess(url.searchParams.get("process"));
  // Nothing on disk to resolve then, and the command would scan every transcript to say so.
  const ended = followed ? null : await fetchEndedWithoutMessages(name);
  const target = followed ? String(followed.pid) : ended ? name : ((await resolveSessionTarget(name)) ?? name);
  type SessionResult = {
    success?: boolean;
    data?: {
      transcriptPath?: string | null;
      name?: string | null;
      online?: boolean;
      status?: string | null;
      waitingFor?: string | null;
      updatedAt?: number | string | null;
      statusUpdatedAt?: number | string | null;
      hero?: string | null;
      cwd?: string | null;
      pid?: number;
      sessionId?: string | null;
    };
    message?: string;
  };
  const readSession = async () => (await aiTool.execute({ command: "session", target, json: true })) as SessionResult;
  const result: SessionResult = ended ?? (await readSession());

  if (!result?.success) {
    return Response.json({ success: false, error: result?.message || "session not found" }, { status: 404 });
  }

  const process = result.data?.online ? await processOf(result.data.pid) : undefined;

  // Peers are throttled to SESSION_PEERS_TTL_MS, independently of the poll,
  // and re-read at once when a session file changes (peersDirty): a sibling
  // going busy/waiting shows up in the strip as fast as in the sessions page,
  // without a listing per poll. The last known list is re-sent on each push so
  // the strip never goes blank.
  let lastPeers: PeerSummary[] | undefined;
  let lastPeersAt = 0;
  let lastPeersCwd: string | null = null;
  let peersDirty = false;
  const peersStale = () => wantPeers && (peersDirty || Date.now() - lastPeersAt >= SESSION_PEERS_TTL_MS);
  const peersFor = async (cwd: string | null | undefined): Promise<PeerSummary[] | undefined> => {
    if (!wantPeers) return undefined;
    const now = Date.now();
    const fresh = !peersStale() && lastPeers !== undefined;
    // A project change must not show another project's chips.
    if (fresh && lastPeersCwd === (cwd ?? null)) return lastPeers;
    peersDirty = false;
    lastPeers = await projectPeers(cwd);
    lastPeersAt = now;
    lastPeersCwd = cwd ?? null;
    return lastPeers;
  };

  if (!result.data?.transcriptPath) {
    // No transcript file to watch yet. Without peers there is nothing to stream.
    if (!wantPeers) return new Response(null, { status: 204 });
    // The chat page still needs status and its switcher peers: poll them with
    // an empty snapshot, and end the stream once the transcript exists (same
    // check as above), so the client reconnects into the full stream below.
    let transcriptReady = false;
    let session = result;
    let first = true;
    return sseResponse(request, {
      debounceMs: 80,
      pollIntervalMs: SESSION_EVENTS_POLL_INTERVAL_MS,
      ended: () => transcriptReady,
      payload: async () => {
        if (!first) {
          try {
            // Ended without messages: back only once it is live again.
            const next = ended && !(await fetchSessionStatus(name, { includeHero: false })).success ? ended : await readSession();
            // The target may be a pid: never show another process that got it.
            const sameProcess = !process || !next?.data?.online || !!(await sessionOfProcess(process));
            if (next?.success && sameProcess) session = next;
          } catch {
            // Keep the last known status; the stream itself must survive.
          }
          // Its file went with the process, so the read above finds nothing.
          if (processGone(process) && session.data?.online)
            session = { ...session, data: { ...session.data, online: false, status: "offline", waitingFor: null } };
        }
        first = false;
        transcriptReady = !!session.data?.transcriptPath;
        const d = session.data;
        const peers = await peersFor(d?.cwd);
        return {
          success: true,
          append: false,
          appended: [],
          data: {
            name: d?.name || name,
            transcriptPath: null,
            sessionId: d?.sessionId ?? null,
            ...(process && { process }),
            entries: [],
            online: d?.online ?? false,
            status: d?.status ?? null,
            waitingFor: d?.waitingFor ?? null,
            updatedAt: d?.updatedAt ?? null,
            statusUpdatedAt: d?.statusUpdatedAt ?? null,
            hero: d?.hero ?? null,
            sends: await heldSends(),
            ...(peers ? { peers } : {}),
          },
        };
      },
    });
  }

  let transcriptPath = result.data.transcriptPath;
  let sessionId = result.data.sessionId ?? null;
  // What the status is asked by: the page's name, until the session moves on.
  let statusName = followed ? (sessionId ?? name) : name;

  // Resolve status once at connect; pushes reuse this snapshot. A reconnect
  // runs GET again, so it always gets fresh session data.
  let statusResult: SessionData;
  try {
    statusResult = await fetchSessionData(target, { includeEntries: false });
  } catch (error) {
    // A failed status read must not prevent the SSE stream from opening.
    statusResult = {
      success: false,
      error: error instanceof Error ? error.message : String(error),
      data: { name, online: false, status: null, waitingFor: null, updatedAt: null },
    };
  }
  let resolvedName = statusResult.data?.name || name;

  let currentStatus = statusResult;
  let pushed = false;

  let tailState: TranscriptTailState | undefined;
  let fullEntries: TranscriptEntry[] = [];

  // Fingerprint from the last completed payload build. Left unprimed until then
  // so unchanged() cannot suppress the full snapshot pushed on connect.
  let cachedStat: { size: number; mtimeMs: number } | null = null;
  const transcriptStat = () => {
    try {
      const { size, mtimeMs } = statSync(transcriptPath);
      return { size, mtimeMs };
    } catch {
      return null;
    }
  };

  /** After /clear: carry on with the new transcript, from its start. Until
   *  that file exists the old one stays, with the live session's status. */
  const followProcess = async () => {
    const now = process ? await sessionOfProcess(process) : undefined;
    if (!now || now.sessionId === sessionId) return;
    statusName = now.sessionId;
    const path = await transcriptPathOf(now);
    if (!path) return;
    transcriptPath = path;
    sessionId = now.sessionId;
    resolvedName = now.name || resolvedName;
    tailState = undefined;
    fullEntries = [];
    cachedStat = null;
  };

  // The running shells, as a message of their own: on connect and when they
  // change. If they cannot be read, none is sent and the page shows none.
  let lastShells: string | undefined;
  const shellsMessage = async (): Promise<ShellsMessage[]> => {
    // An offline session starts none, and finding it means reading its transcript.
    if (lastShells === "[]" && !currentStatus.data?.online) return [];
    try {
      const listed = (await aiTool.execute({ command: "session", target: sessionId ?? target, "shell-list": true, json: true })) as {
        success?: boolean;
        data?: Record<"shells" | "ended", (ShellInfo & { shortId: string; monitor: boolean })[]>;
      };
      if (!listed?.success || !listed.data) return [];
      const shells = [...listed.data.shells, ...listed.data.ended].sort((a, b) => a.startedAt - b.startedAt).map(({ shortId, monitor, ...info }) => info);
      const text = JSON.stringify(shells);
      if (text === lastShells) return [];
      lastShells = text;
      return [{ type: "shells", shells }];
    } catch {
      return [];
    }
  };

  const sessionFiles = sessionsDir();
  return sseResponse(request, {
    // The session files carry every peer's status, so a sibling's change wakes
    // this stream instead of waiting for the next peers refresh.
    watchDirs: wantPeers ? [dirname(transcriptPath), sessionFiles] : [dirname(transcriptPath)],
    // Watch the parent directory (per-file watches are unreliable under Bun
    // on macOS) and filter events down to this transcript's basename.
    watchFilter: (filename, dir) => {
      if (dir === sessionFiles) {
        peersDirty = true;
        return true;
      }
      return !filename || filename === basename(transcriptPath);
    },
    minIntervalMs: 200,
    debounceMs: 80,
    pollIntervalMs: SESSION_EVENTS_POLL_INTERVAL_MS,
    unchanged: (source?: string) => {
      // Poll must refresh status even when the transcript is byte-identical.
      if (source === "poll") return false;
      // Peers can change without our transcript changing (a sibling goes
      // idle): force a push when the peers list is due for a refresh. While it
      // is fresh, transcript bytes alone decide, exactly as before.
      if (peersStale()) return false;
      const current = transcriptStat();
      if (!current || !cachedStat) return false;
      return current.size === cachedStat.size && current.mtimeMs === cachedStat.mtimeMs;
    },
    payload: async () => {
      if (pushed) {
        try {
          await followProcess();
          // Hero changes only when transcript bytes change; skip the reverse
          // scan on status-only polls.
          const stat = transcriptStat();
          const heroUnchanged = !!(
            stat &&
            cachedStat &&
            stat.size === cachedStat.size &&
            stat.mtimeMs === cachedStat.mtimeMs
          );
          const refreshed = await fetchSessionStatus(statusName, {
            includeHero: !heroUnchanged,
          });
          // An ended session leaves the live list, and a loose page name may
          // then match another session: neither says this one is still online.
          const asked = refreshed.data?.sessionId;
          const ended = processGone(process) && !(refreshed.success && asked && (asked === sessionId || asked === statusName));
          if (ended) {
            if (currentStatus.data?.online) peersDirty = true;
            currentStatus = {
              ...currentStatus,
              data: { ...currentStatus.data, online: false, status: "offline", waitingFor: null, stopped: false },
            };
          } else if (refreshed.success && refreshed.data) {
            currentStatus = {
              ...currentStatus,
              data: {
                ...currentStatus.data,
                online: refreshed.data.online,
                status: refreshed.data.status,
                waitingFor: refreshed.data.waitingFor,
                updatedAt: refreshed.data.updatedAt,
                statusUpdatedAt: refreshed.data.statusUpdatedAt,
                stopped: refreshed.data.stopped,
                ...(refreshed.data.hero !== undefined
                  ? { hero: refreshed.data.hero }
                  : {}),
              },
            };
          }
        } catch {
          // Keep the last known status; the stream itself must survive.
        }
      }
      let entries: TranscriptEntry[] = [];
      let append = false;
      let appended: TranscriptEntry[] = [];
      try {
        let tail = readTranscriptTail(transcriptPath, tailState);
        if (tail.append && tailState && appendedNeedsResync(transcriptPath, tailState)) {
          // parseTranscript pairs tool uses and coalesces think blocks only
          // within one batch, so re-read the whole file when a batch can only
          // be interpreted alongside earlier lines.
          tail = readTranscriptTail(transcriptPath);
        }
        tailState = tail.state;
        warnNoMsgId(tail.state.memory.idMissing);
        append = tail.append;
        appended = tail.append ? tail.entries : [];
        fullEntries = tail.append ? [...fullEntries, ...tail.entries] : tail.entries;
        entries = fullEntries;
        // Lazy-load tool results and thinking: strip them from the pushed
        // payload so the browser only fetches when a fold is opened.
        stripToolResults(entries);
        stripThinking(entries);
        stripRedundantText(entries);
        cachedStat = transcriptStat();
      } catch {}
      pushed = true;
      const peers = await peersFor(currentStatus.data?.cwd);
      return {
        success: currentStatus.success,
        error: currentStatus.error,
        append,
        appended,
        data: {
          name: resolvedName,
          transcriptPath,
          sessionId,
          ...(process && { process }),
          // Append pushes carry only `appended`; the full array is for connect/resync.
          ...(append ? {} : { entries }),
          online: currentStatus.data?.online ?? false,
          status: currentStatus.data?.status ?? null,
          waitingFor: currentStatus.data?.waitingFor ?? null,
          updatedAt: currentStatus.data?.updatedAt ?? null,
          statusUpdatedAt: currentStatus.data?.statusUpdatedAt ?? null,
          hero: currentStatus.data?.hero ?? null,
          sends: await heldSends(),
          ...(peers ? { peers } : {}),
        },
      };
    },
    extra: shellsMessage,
  });
}

/** POST alias: the browser cannot use EventSource for a tunnel-safe stream. */
export async function POST(request: Request): Promise<Response> {
  return GET(request);
}
