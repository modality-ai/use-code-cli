import { z } from "zod";
import { isJsonMode, optionalValueFlag, renderTable, type CLICommand } from "modality-cli-kit";
import { formatTime, oneLine } from "../../lib/output/format";
import { filterStatusField } from "../../lib/flags";
import { listJobs } from "../../lib/pty";
import { findPtyLaunch } from "../../lib/session-pty-id";
import { classifyWaiting, waitingFull, type WaitingKind } from "../../lib/waiting-text";
import { readAskedQuestion } from "../../lib/asks-user";
import {
  describeSessionFilter,
  matchesSessionFilter,
  readSessions,
  readTranscriptMeta,
  searchTranscript,
  transcriptPath,
  type SessionFilter,
  type SessionInfo,
  type TranscriptMeta,
} from "../../lib/sessions";

// Quoted, kebab-case keys: the CLI normalises camelCase fields to `--kebab-case`
// flags, so a camelCase key here would never receive the flag's value.
const SessionsArgsSchema = z.object({
  all: z
    .boolean()
    .optional()
    .default(false)
    .describe("Also list offline sessions (process no longer running)"),
  "filter-name": z
    .string()
    .optional()
    .describe(
      "Only sessions whose name — or workspace folder, for offline sessions — matches any of these comma-separated texts (case-insensitive)",
    ),
  "filter-status": filterStatusField,
  "filter-hero": z
    .string()
    .optional()
    .describe(
      "Only sessions whose hero matches any of these comma-separated names (case-insensitive)",
    ),
  "filter-project": optionalValueFlag(process.cwd())
    .describe(
      "Only sessions whose workspace folder name — where it launched or where it ended — matches any of these comma-separated keywords (case-insensitive). Passed bare, defaults to the current working directory.",
    ),
  waiting: z
    .boolean()
    .optional()
    .default(false)
    .describe("Only sessions in the waiting state; each row reports whether it is approvable"),
  recent: optionalValueFlag("10")
    .refine(
      (v) => v === undefined || v === "" || (/^\d+$/.test(v) && Number(v) > 0),
      "must be a positive integer, e.g. --recent 10",
    )
    .describe("Show only the newest N sessions, each with a transcript summary (10 when passed bare)"),
  search: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Search every session's transcript for this text (case-insensitive) and show each hit with its first match",
    ),
});

export type SessionsArgs = z.infer<typeof SessionsArgsSchema>;

type OutputArgs = { json?: boolean; human?: boolean };

function wantsHumanOutput(args: SessionsArgs): boolean {
  const { json, human } = (args ?? {}) as OutputArgs;
  if (json === true) return false;
  if (human === true) return true;
  return !isJsonMode();
}

export interface SessionsDeps {
  readSessions?: (includeOffline?: boolean) => Promise<import("../../lib/sessions").SessionInfo[]>;
  readTranscriptMeta?: (s: import("../../lib/sessions").SessionInfo) => Promise<import("../../lib/sessions").TranscriptMeta>;
  searchTranscript?: (s: import("../../lib/sessions").SessionInfo, term: string) => Promise<{ matches: number; line: number; snippet: string }>;
  listJobs?: ListJobs;
  findPtyLaunch?: typeof findPtyLaunch;
  /** The question an idle session's last reply ended on, else null. */
  readAskedQuestion?: (s: SessionInfo) => Promise<string | null>;
}

async function askedQuestionOf(s: SessionInfo): Promise<string | null> {
  return readAskedQuestion(await transcriptPath(s));
}

type ListJobs = typeof listJobs;

interface Row {
  state: string;
  pid: number;
  name: string;
  status: string;
  cwd: string;
  sessionId: string;
  version: string;
  updatedAt: string;
  /** When status/waitingFor last changed, ISO; the freshness of waitingFor. */
  statusUpdatedAt?: string | null;
  branch?: string | null;
  hero?: string | null;
  lastPrompt?: string | null;
  waitingFor?: string | null;
  /** Shared wording for waitingFor; null when the session is not waiting. */
  waitingLabel?: string | null;
  waitingKind?: WaitingKind | null;
  /** The reason is older than the freshness threshold, so it may have moved on. */
  waitingStale?: boolean;
  /** The question an idle session's last reply ended on: it needs the user too. */
  asksUser?: string | null;
  matches?: number;
  line?: number;
  snippet?: string;
  jobId?: string | null;
  approvable: boolean;
  /** "pty" when the session's process tree belongs to a pty job, else null. */
  launchedBy?: "pty" | null;
  /**
   * The pty job the session's process tree belongs to (its web terminal is
   * /my/terminal/<ptyJobId>), else null. Same match as `session`'s pty job:
   * findPtyLaunch's ancestor walk. Unlike `jobId`, it does not need a
   * reachable control socket.
   */
  ptyJobId?: string | null;
}

/** How many transcripts to search at once — enough to hide I/O latency, few enough to spare fds. */
const SEARCH_CONCURRENCY = 8;

function summaryLine(meta: { branch?: string; lastPrompt?: string }): string {
  return [
    meta.branch ? `branch=${meta.branch}` : "",
    meta.lastPrompt ? `last="${oneLine(meta.lastPrompt, 140)}"` : "",
  ]
    .filter(Boolean)
    .join("  ");
}

function baseRow(s: SessionInfo, meta: TranscriptMeta = {}): Row {
  return {
    state: s.online ? "active" : "offline",
    pid: s.pid,
    name: s.name ?? "",
    status: s.status ?? "",
    waitingFor: s.waitingFor ?? null,
    approvable: false,
    cwd: s.cwd,
    sessionId: s.sessionId,
    version: s.version ?? "",
    updatedAt: s.updatedAt ? new Date(s.updatedAt).toISOString() : "",
    statusUpdatedAt: s.statusUpdatedAt ? new Date(s.statusUpdatedAt).toISOString() : null,
    hero: meta.hero ?? null,
  };
}

async function searchRows(
  list: SessionInfo[],
  term: string,
  metas: Map<SessionInfo, TranscriptMeta>,
  searchTranscriptFn: (s: SessionInfo, term: string) => Promise<{ matches: number; line: number; snippet: string }>,
  readTranscriptMetaFn: (s: SessionInfo) => Promise<TranscriptMeta>,
): Promise<Row[]> {
  const rows: Row[] = [];
  for (let i = 0; i < list.length; i += SEARCH_CONCURRENCY) {
    const batch = list.slice(i, i + SEARCH_CONCURRENCY);
    const found = await Promise.all(
      batch.map(async (s) => {
        const [match, meta] = await Promise.all([
          searchTranscriptFn(s, term),
          metas.get(s) ?? readTranscriptMetaFn(s),
        ]);
        return { s, meta, match };
      }),
    );
    for (const { s, meta, match } of found) {
      if (match.matches === 0) continue;
      rows.push({
        ...baseRow(s, meta),
        matches: match.matches,
        line: match.line,
        snippet: match.snippet,
      });
    }
  }
  return rows;
}

async function sessions(args: SessionsArgs, deps?: SessionsDeps) {
  const readSessionsFn = deps?.readSessions ?? readSessions;
  const readTranscriptMetaFn = deps?.readTranscriptMeta ?? readTranscriptMeta;
  const searchTranscriptFn = deps?.searchTranscript ?? searchTranscript;
  const listJobsFn = deps?.listJobs ?? listJobs;
  const findPtyLaunchFn = deps?.findPtyLaunch ?? findPtyLaunch;
  const readAskedQuestionFn = deps?.readAskedQuestion ?? askedQuestionOf;
  // Name, status, and workspace folder are in the session file; hero is only in
  // the transcript, so it is checked in its own pass once each candidate's meta
  // is read.
  const fieldFilter: SessionFilter = {
    filterName: args["filter-name"],
    filterStatus: args["filter-status"],
    filterProject: args["filter-project"],
  };
  const filter: SessionFilter = { ...fieldFilter, filterHero: args["filter-hero"] };
  // Bare --recent arrives as "10"; absent and --no-recent mean no limit.
  const limit = args.recent ? Number(args.recent) : undefined;
  // Searching reads transcripts, so it applies to every known session, not just live ones.
  const includeOffline = args.all || args.search !== undefined;

  const all = await readSessionsFn(includeOffline);
  const matching = (includeOffline ? all : all.filter((s) => s.online)).filter((s) =>
    matchesSessionFilter(s, fieldFilter),
  );
  const statusMatches = args.waiting ? matching.filter((s) => s.status === "waiting") : matching;

  // Only a job with a reachable control socket can accept a keystroke. The
  // first one for a pid supplies the jobId the `approve` command needs.
  const jobList = await listJobsFn();
  const approvableJobByPid = new Map<number, string>();
  for (const job of jobList) {
    if (job.approvable && !approvableJobByPid.has(job.pid)) approvableJobByPid.set(job.pid, job.jobId);
  }
  // The same job list answers "which pty job was this launched from?", so the
  // match costs a parent walk per online session and no extra state read.
  const ptyJobFor = (s: SessionInfo) =>
    findPtyLaunchFn(s.online ? s.pid : null, { listJobs: async () => jobList });

  // Hero is only in the transcript, so narrowing on it reads each candidate's
  // meta up front — before --recent trims the list. Keep the metas for rendering.
  const metas = new Map<SessionInfo, TranscriptMeta>();
  let candidates = statusMatches;
  if (filter.filterHero !== undefined) {
    const read = await Promise.all(
      statusMatches.map(async (s) => ({ s, meta: await readTranscriptMetaFn(s) })),
    );
    for (const { s, meta } of read) metas.set(s, meta);
    candidates = read
      .filter(({ s, meta }) => matchesSessionFilter({ ...s, hero: meta.hero }, filter))
      .map(({ s }) => s);
  }

  const list = limit === undefined ? candidates : candidates.slice(0, limit);
  const hidden = candidates.length - list.length;

  let rows: Row[];
  if (args.search !== undefined) {
    rows = await searchRows(list, args.search, metas, searchTranscriptFn, readTranscriptMetaFn);
  } else {
    rows = await Promise.all(
      list.map(async (s) => {
        const meta = metas.get(s) ?? (await readTranscriptMetaFn(s));
        return {
          ...baseRow(s, meta),
          branch: meta.branch ?? null,
          lastPrompt: meta.lastPrompt ?? null,
        };
      }),
    );
  }

  const ptyJobBySessionId = new Map<string, { jobId: string | null } | null>();
  await Promise.all(
    list.map(async (s) => {
      const match = await ptyJobFor(s);
      ptyJobBySessionId.set(s.sessionId, match ? { jobId: match.jobId ?? null } : null);
    }),
  );
  // Only live idle sessions: busy means the question was answered, and a
  // real wait wins.
  const askedBySessionId = new Map<string, string | null>();
  await Promise.all(
    list
      .filter((s) => s.online && s.status === "idle")
      .map(async (s) => {
        askedBySessionId.set(s.sessionId, await readAskedQuestionFn(s).catch(() => null));
      }),
  );
  const now = Date.now();
  rows = rows.map((r) => {
    const jobId = approvableJobByPid.get(r.pid) ?? null;
    const asksUser = askedBySessionId.get(r.sessionId) ?? null;
    const waiting = classifyWaiting({ status: r.status, waitingFor: r.waitingFor, statusUpdatedAt: r.statusUpdatedAt, updatedAt: r.updatedAt, now, asksUser });
    const needs = r.status === "waiting" || waiting.kind === "question";
    return {
      ...r,
      jobId,
      // Fail closed: a live PTY job AND a reason that reads as a permission prompt.
      approvable: jobId !== null && waiting.approvable,
      asksUser,
      waitingLabel: needs ? waiting.label : null,
      waitingKind: needs ? waiting.kind : null,
      waitingStale: needs ? waiting.stale : false,
      launchedBy: ptyJobBySessionId.get(r.sessionId) ? "pty" : null,
      ptyJobId: ptyJobBySessionId.get(r.sessionId)?.jobId ?? null,
    };
  });

  if (rows.length > 0 && wantsHumanOutput(args)) {
    let headers: string[];
    if (args.waiting) {
      headers = ["state", "name", "hero", "status", "why", "pid", "jobId", "approvable"];
    } else if (args.search !== undefined) {
      headers = ["state", "name", "hero", "status", "pid", "matches", "line"];
    } else {
      headers = ["state", "name", "hero", "status", "pid", "branch"];
    }
    const tableRows = rows.map((r) => {
      const hero = r.hero ?? "-";
      const pid = String(r.pid);
      if (args.waiting) {
        return [r.state, r.name || r.sessionId, hero, r.status, r.waitingLabel ?? "-", pid, r.jobId ?? "-", r.approvable ? "yes" : "no"];
      }
      if (args.search !== undefined) {
        return [r.state, r.name || r.sessionId, hero, r.status, pid, String(r.matches ?? 0), String(r.line ?? 0)];
      }
      return [r.state, r.name || r.sessionId, hero, r.status, pid, r.branch ?? ""];
    });
    renderTable(headers, tableRows);

    const largeLines: string[] = [];
    if (args.search !== undefined) {
      for (const r of rows) {
        largeLines.push(`${r.name || r.sessionId}:`);
        largeLines.push(`  match: ${r.matches} hit${r.matches === 1 ? "" : "s"} · line ${r.line} · "${r.snippet}"`);
        largeLines.push(`  id:   ${r.sessionId}`);
        largeLines.push(`  cwd:  ${r.cwd}`);
        const updatedAt = Date.parse(r.updatedAt);
        largeLines.push(`  updated: ${Number.isFinite(updatedAt) ? formatTime(updatedAt) : "—"}`);
        largeLines.push("");
      }
    } else {
      for (const r of rows) {
        largeLines.push(`${r.name || r.sessionId}:`);
        if (r.lastPrompt) {
          largeLines.push(`  last: "${oneLine(r.lastPrompt, 1000)}"`);
        }
        if (r.status === "waiting") {
          largeLines.push(`  waiting: ${oneLine(waitingFull(classifyWaiting({ status: r.status, waitingFor: r.waitingFor, statusUpdatedAt: r.statusUpdatedAt, updatedAt: r.updatedAt, now })), 1000)}`);
        } else if (r.waitingKind === "question") {
          largeLines.push(`  needs you: ${oneLine(waitingFull(classifyWaiting({ status: r.status, asksUser: r.asksUser, now })), 1000)}`);
        }
        if (args.waiting) {
          if (r.approvable) {
            largeLines.push(`  approvable: yes — use-code-cli approve ${r.jobId} --blind`);
          } else {
            largeLines.push("  approvable: no — no live PTY job waiting on a permission prompt");
          }
        }
        largeLines.push(`  id:   ${r.sessionId}`);
        largeLines.push(`  cwd:  ${r.cwd}`);
        largeLines.push("");
      }
    }
    if (largeLines.length > 0) {
      console.log();
      for (const l of largeLines) console.log(l);
    }
  }
  if (hidden > 0 && wantsHumanOutput(args)) {
    console.log(`\u2026 ${hidden} older session${hidden === 1 ? "" : "s"} hidden; raise --recent to see more.`);
  }

  const baseFilters = describeSessionFilter(filter);
  const filters = args.waiting ? `${baseFilters || " matching"} --waiting` : baseFilters;
  const message =
    rows.length === 0
      ? args.search !== undefined
        ? `No sessions contain "${args.search}"${filters} (searched ${list.length}).`
        : args.all
          ? `No sessions found${filters}.`
          : `No active sessions${filters}. Use --all to include offline sessions.`
      : undefined;

  return { success: true, message, data: rows };
}

export const sessionsCommand: CLICommand<SessionsDeps, SessionsArgs, any> = {
  name: "sessions",
  aliases: ["ls"],
  description: "List Claude Code CLI sessions (active by default). To message a peer by hero name, use talk-hero directly — no need to list sessions first.",
  inputSchema: SessionsArgsSchema,
  positionalKeys: [],
  execute: (args) => sessions(args as SessionsArgs),
  create: (deps) => (args) => sessions(args as SessionsArgs, deps),
  examples: [
    "use-code-cli sessions",
    "use-code-cli sessions --all",
    "use-code-cli sessions --all --recent",
    "use-code-cli sessions --all --recent 30",
    "use-code-cli sessions --waiting",
    "use-code-cli sessions --waiting --json",
    "use-code-cli sessions --filter-status busy",
    "use-code-cli sessions --filter-hero JAMES",
    "use-code-cli sessions --filter-hero JAMES,WANDA",
    "use-code-cli sessions --filter-name use-design,use-stock",
    "use-code-cli sessions --filter-project use-code-cli",
    "use-code-cli sessions --filter-project design,stock",
    'use-code-cli sessions --search "use-code-cli talk"',
  ],
};
