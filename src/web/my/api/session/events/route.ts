import { closeSync, openSync, readSync, statSync } from "node:fs";
import { basename, dirname } from "node:path";
import { SESSION_EVENTS_POLL_INTERVAL_MS, SESSION_PEERS_TTL_MS } from "../../../../../config/constants";
import { sseResponse } from "../../../../../lib/sse";
import { type TranscriptEntry } from "../../../../../lib/transcript";
import { readTranscriptTail, type TranscriptTailState } from "../../../../../lib/transcript-tail";
import { aiTool } from "../../../../../scripts/index";
import { fetchSessions } from "../../../../../lib/live";
import { fetchSessionData, fetchSessionStatus, resolveSessionTarget, stripRedundantText, stripToolResults, stripThinking, type SessionData } from "../../../session/[name]/session-data";
import type { PeerSummary } from "../../../session/[name]/project-sessions";

/**
 * Same-project session summaries for the chat page's switcher strip, so the
 * page needs only ONE long-lived stream (this one) instead of also opening
 * /my/api/sessions/events. Summaries only: no transcripts, no entries.
 * Membership is exact cwd equality, matching sameProject() on the client.
 */
export async function projectPeers(cwd: string | null | undefined): Promise<PeerSummary[]> {
  if (!cwd) return [];
  let list: Awaited<ReturnType<typeof fetchSessions>>;
  try {
    list = await fetchSessions();
  } catch {
    // The strip degrades to empty rather than failing the stream.
    return [];
  }
  return list
    .filter((s) => s.cwd === cwd)
    .map((s): PeerSummary => ({
      sessionId: s.sessionId,
      name: s.name,
      status: s.status,
      waitingFor: s.waitingFor,
      hero: s.hero,
      updatedAt: s.updatedAt,
      statusUpdatedAt: s.statusUpdatedAt,
      cwd: s.cwd,
      branch: s.branch,
      lastPrompt: s.lastPrompt,
      launchedBy: s.launchedBy,
    }));
}

const TOOL_MARKER = /"type"\s*:\s*"(?:tool_use|tool_result)"/;
const THINK_CLOSE_MARKER = /<\/think/;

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
      return TOOL_MARKER.test(text) || THINK_CLOSE_MARKER.test(text);
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}

/**
 * SSE stream of live transcript entries and status for one session.
 * Full snapshot on connect/resync; later pushes carry appended entries only,
 * while each poll refreshes status even when the transcript is unchanged.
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
  const target = (await resolveSessionTarget(name)) ?? name;
  const readSession = async () =>
    (await aiTool.execute({ command: "session", target, json: true })) as {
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
      };
      message?: string;
    };
  const result = await readSession();

  if (!result?.success) {
    return Response.json({ success: false, error: result?.message || "session not found" }, { status: 404 });
  }

  // Peers are throttled to SESSION_PEERS_TTL_MS, independently of the poll.
  // The last known list is re-sent on each push so the strip never goes blank.
  let lastPeers: PeerSummary[] | undefined;
  let lastPeersAt = 0;
  let lastPeersCwd: string | null = null;
  const peersFor = async (cwd: string | null | undefined): Promise<PeerSummary[] | undefined> => {
    if (!wantPeers) return undefined;
    const now = Date.now();
    const fresh = lastPeers !== undefined && now - lastPeersAt < SESSION_PEERS_TTL_MS;
    // A project change must not show another project's chips.
    if (fresh && lastPeersCwd === (cwd ?? null)) return lastPeers;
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
            const next = await readSession();
            if (next?.success) session = next;
          } catch {
            // Keep the last known status; the stream itself must survive.
          }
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
            entries: [],
            online: d?.online ?? false,
            status: d?.status ?? null,
            waitingFor: d?.waitingFor ?? null,
            updatedAt: d?.updatedAt ?? null,
            statusUpdatedAt: d?.statusUpdatedAt ?? null,
            hero: d?.hero ?? null,
            ...(peers ? { peers } : {}),
          },
        };
      },
    });
  }

  const transcriptPath = result.data.transcriptPath;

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
  const resolvedName = statusResult.data?.name || name;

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

  return sseResponse(request, {
    watchDirs: [dirname(transcriptPath)],
    // Watch the parent directory (per-file watches are unreliable under Bun
    // on macOS) and filter events down to this transcript's basename.
    watchFilter: (filename) => !filename || filename === basename(transcriptPath),
    minIntervalMs: 200,
    debounceMs: 80,
    pollIntervalMs: SESSION_EVENTS_POLL_INTERVAL_MS,
    unchanged: (source?: string) => {
      // Poll must refresh status even when the transcript is byte-identical.
      if (source === "poll") return false;
      // Peers can change without our transcript changing (a sibling goes
      // idle): force a push when the peers list is due for a refresh. While it
      // is fresh, transcript bytes alone decide, exactly as before.
      if (wantPeers && Date.now() - lastPeersAt >= SESSION_PEERS_TTL_MS) return false;
      const current = transcriptStat();
      if (!current || !cachedStat) return false;
      return current.size === cachedStat.size && current.mtimeMs === cachedStat.mtimeMs;
    },
    payload: async () => {
      if (pushed) {
        try {
          // Hero changes only when transcript bytes change; skip the reverse
          // scan on status-only polls.
          const stat = transcriptStat();
          const heroUnchanged = !!(
            stat &&
            cachedStat &&
            stat.size === cachedStat.size &&
            stat.mtimeMs === cachedStat.mtimeMs
          );
          const refreshed = await fetchSessionStatus(name, {
            includeHero: !heroUnchanged,
          });
          if (refreshed.success && refreshed.data) {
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
          // Append pushes carry only `appended`; the full array is for connect/resync.
          ...(append ? {} : { entries }),
          online: currentStatus.data?.online ?? false,
          status: currentStatus.data?.status ?? null,
          waitingFor: currentStatus.data?.waitingFor ?? null,
          updatedAt: currentStatus.data?.updatedAt ?? null,
          statusUpdatedAt: currentStatus.data?.statusUpdatedAt ?? null,
          hero: currentStatus.data?.hero ?? null,
          ...(peers ? { peers } : {}),
        },
      };
    },
  });
}

/** POST alias: the browser cannot use EventSource for a tunnel-safe stream. */
export async function POST(request: Request): Promise<Response> {
  return GET(request);
}
