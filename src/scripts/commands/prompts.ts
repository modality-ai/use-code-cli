import { z } from "zod";
import { optionalValueFlag, type CLICommand } from "modality-cli-kit";
import { formatTime, oneLine, plural } from "../../lib/output/format";
import { filterStatusField } from "../../lib/flags";
import { describeTimeBound, parseTimeBound } from "../../lib/time-bound";
import { ambiguousSessionMessage, chooseSessionMessage } from "../../lib/session-candidates";
import {
  describeSessionFilter,
  findSessions,
  matchesSessionFilter,
  appendPrompt,
  readPrompts,
  readSessions,
  sessionLabel,
  type SessionFilter,
  type SessionInfo,
  type SessionPrompt,
} from "../../lib/sessions";

const PromptsArgsSchema = z.object({
  target: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Limit to one session: name, pid, or sessionId (a unique name prefix also works)",
    ),
  search: z
    .string()
    .min(1)
    .optional()
    .describe("Only prompts containing this text (case-insensitive)"),
  "filter-name": z
    .string()
    .optional()
    .describe(
      "Only prompts from sessions whose name matches any of these comma-separated texts (case-insensitive)",
    ),
  "filter-status": filterStatusField,
  since: z
    .string()
    .min(1)
    .refine((v) => parseTimeBound(v, { direction: "past" }) !== undefined, "must be a time like 30m, 2h, 7d, 08:15, or 2026-12-20")
    .optional()
    .describe("Only prompts at or after this time: an age (30m, 2h, 7d), a date (2026-12-20 = start of that day), or a time (08:15)"),
  until: z
    .string()
    .min(1)
    .refine((v) => parseTimeBound(v, { direction: "future", bareDateEnd: true }) !== undefined, "must be a time like 30m, 2h, 7d, 08:15, or 2026-12-20")
    .optional()
    .describe("Only prompts at or before this time: an age (30m, 2h, 7d), a date (2026-12-20 = all of that day), or a time (08:15)"),
  limit: optionalValueFlag("20")
    .refine(
      (v) => v === undefined || v === "" || (/^\d+$/.test(v) && Number(v) > 0),
      "must be a positive integer, e.g. --limit 5",
    )
    .describe("Show at most N prompts (20 when passed bare; every match with --search)"),
  show: z
    .string()
    // The list prints the reference as `L389`; accept it verbatim so the number
    // can be copied straight out of the list into --show.
    .refine((v) => /^L?\d+$/i.test(v) && Number(v.replace(/^L/i, "")) > 0, "must be a prompt line number, e.g. --show 389")
    .optional()
    .describe("Print one prompt's full text, addressed by its line number"),
  add: z
    .string()
    .min(1)
    .optional()
    .describe("Record this prompt in a session's transcript so it appears in `prompts` listings"),
});

export type PromptsArgs = z.infer<typeof PromptsArgsSchema>;

export interface PromptsDeps {
  readSessions?: (includeOffline: boolean) => Promise<SessionInfo[]>;
  readPrompts?: (s: SessionInfo) => Promise<SessionPrompt[]>;
  appendPrompt?: (s: SessionInfo, text: string) => Promise<number | undefined>;
}

interface Row {
  name: string;
  sessionId: string;
  cwd: string;
  kind: "typed" | "peer";
  timestamp: number;
  line: number;
  text: string;
}

/** How many transcripts to read at once — enough to hide I/O latency, few enough to spare fds. */
const READ_CONCURRENCY = 8;

async function prompts(args: PromptsArgs, deps?: PromptsDeps) {
  const readSessionsFn = deps?.readSessions ?? readSessions;
  const readPromptsFn = deps?.readPrompts ?? readPrompts;
  const appendPromptFn = deps?.appendPrompt ?? appendPrompt;

  // Resolve the time bounds once, against the same clock, so a row cannot fall
  // in or out of the window as the command runs.
  const now = Date.now();
  const since = args.since !== undefined ? parseTimeBound(args.since, { now, direction: "past" }) : undefined;
  const until = args.until !== undefined
    ? parseTimeBound(args.until, { now, direction: "future", bareDateEnd: true })
    : undefined;
  const windowed = since !== undefined || until !== undefined;
  // A prompt with no recorded timestamp cannot be shown to fall inside a
  // window, so a window excludes it; without one it is listed as before.
  const inRange = (ts: number | undefined) =>
    !windowed ||
    (ts !== undefined && (since === undefined || ts >= since) && (until === undefined || ts <= until));
  const windowText = windowed
    ? `${since !== undefined ? ` since ${describeTimeBound(since)}` : ""}${until !== undefined ? ` until ${describeTimeBound(until)}` : ""}`
    : "";
  // An empty window is a typo, not "no prompts": say which bound is wrong.
  if (since !== undefined && until !== undefined && since > until) {
    return {
      success: false,
      message: `--since (${describeTimeBound(since)}) is after --until (${describeTimeBound(until)}); swap them or widen the window.`,
    };
  }

  async function promptRows(list: SessionInfo[], term: string | undefined): Promise<Row[]> {
    const rows: Row[] = [];
    for (let i = 0; i < list.length; i += READ_CONCURRENCY) {
      const batch = list.slice(i, i + READ_CONCURRENCY);
      const found = await Promise.all(
        batch.map(async (s) => ({ s, prompts: await readPromptsFn(s) })),
      );
      for (const { s, prompts } of found) {
        for (const p of prompts) {
          if (term !== undefined && !p.text.toLowerCase().includes(term)) continue;
          if (!inRange(p.timestamp)) continue;
          rows.push({
            name: sessionLabel(s),
            sessionId: s.sessionId,
            cwd: s.cwd,
            kind: p.kind,
            timestamp: p.timestamp ?? 0,
            line: p.line,
            text: p.text,
          });
        }
      }
    }
    return rows;
  }

  const filter: SessionFilter = {
    filterName: args["filter-name"],
    filterStatus: args["filter-status"],
  };
  const term = args.search?.toLowerCase();

  // --add records a prompt into a session's transcript so it appears in this
  // command's listings.
  if (args.add !== undefined) {
    const all = await readSessionsFn(true);
    let matches: SessionInfo[] = [];
    if (args.target !== undefined) {
      matches = findSessions(all, args.target);
    } else {
      const filtered = all.filter((s) => matchesSessionFilter(s, filter));
      if (filtered.length === 1) matches = filtered;
      else if (filtered.length === 0) matches = [];
      else {
        return {
          success: false,
          message: chooseSessionMessage("Multiple sessions match; specify a target", filtered),
        };
      }
    }

    if (matches.length === 0) {
      return {
        success: false,
        message: args.target !== undefined
          ? `No session matches "${args.target}". Try: use-code-cli sessions --all`
          : "No session matches. Pass a target: use-code-cli prompts <session> --add \"...\"",
      };
    }
    if (matches.length > 1) {
      return {
        success: false,
        message: ambiguousSessionMessage(args.target!, matches),
      };
    }
    const s = matches[0]!;
    const line = await appendPromptFn(s, args.add);
    if (line === undefined) {
      return {
        success: false,
        message: `Could not write prompt to transcript for ${sessionLabel(s)}.`,
      };
    }
    const now = new Date().toISOString();
    return {
      success: true,
      message: `Added prompt to ${sessionLabel(s)} (L${line}).`,
      data: [
        {
          name: sessionLabel(s),
          sessionId: s.sessionId,
          cwd: s.cwd,
          kind: "typed" as const,
          timestamp: now,
          line,
          text: args.add,
        },
      ],
    };
  }

  // Prompts are historical, so offline sessions are searched too. Listing shows
  // the newest 20 by default; a search or time window shows every match unless
  // --limit is set.
  const limit = args.limit ? Number(args.limit) : term !== undefined || windowed ? undefined : 20;

  const all = await readSessionsFn(true);
  let scope: SessionInfo[];
  let scopeLabel: string | undefined;
  if (args.target !== undefined) {
    // An explicit target wins over the session filters.
    const matches = findSessions(all, args.target);
    const only = matches.length === 1 ? matches[0] : undefined;
    if (!only) {
      if (matches.length > 1) {
        return {
          success: false,
          message: ambiguousSessionMessage(args.target, matches),
        };
      }
      return {
        success: false,
        message: `No session matches "${args.target}". Try: use-code-cli sessions --all. To search every session: use-code-cli prompts --search "${args.target}"`,
      };
    }
    scope = [only];
    scopeLabel = sessionLabel(only);
  } else {
    scope = all.filter((s) => matchesSessionFilter(s, filter));
  }

  const rows = await promptRows(scope, term);
  rows.sort((a, b) => b.timestamp - a.timestamp);

  // --show dumps exactly one prompt: no list, no truncation, nothing else, so a
  // long prompt arrives whole and is not lost in a table of rows.
  if (args.show !== undefined) {
    const line = Number(args.show.replace(/^L/i, ""));
    const row = rows.find((r) => r.line === line);
    if (!row) {
      const where = scopeLabel
        ? ` in ${scopeLabel}`
        : term !== undefined
          ? ` matching "${args.search}"`
          : "";
      return {
        success: false,
        message: `No prompt at line ${line}${where}${windowText ? ` (${windowText.trim()})` : ""}. Try: use-code-cli prompts --limit 5`,
      };
    }
    // `result`, not `message`: the human renderer prefixes a message with "✓",
    // which would land on the first line of a multi-line prompt.
    return {
      success: true,
      result: row.text,
      data: [
        {
          name: row.name,
          sessionId: row.sessionId,
          cwd: row.cwd,
          kind: row.kind,
          timestamp: row.timestamp ? new Date(row.timestamp).toISOString() : null,
          line: row.line,
          text: row.text,
        },
      ],
    };
  }

  const shown = limit === undefined ? rows : rows.slice(0, limit);
  const hidden = rows.length - shown.length;

  const lines = shown.map(
    (r) =>
      `${formatTime(r.timestamp) || "—"}  ${r.name}  [${r.kind}]  L${r.line}  "${oneLine(r.text, 140)}"`,
  );
  if (hidden > 0) {
    lines.push(
      `… ${hidden} older prompt${hidden === 1 ? "" : "s"} hidden; raise --limit to see more.`,
    );
  }

  const filters = describeSessionFilter(filter);
  // One blank line between rows: a wrapped prompt stays visually separate from
  // the next row instead of reading as its continuation.
  const message = lines.length
    ? lines.join("\n\n")
    : term !== undefined
      ? scopeLabel
        ? `No prompts contain "${args.search}"${windowText} in ${scopeLabel}.`
        : `No prompts contain "${args.search}"${windowText}${filters} (searched ${plural(scope.length, "session")}).`
      : scopeLabel
        ? `No prompts found${windowText} in ${scopeLabel}.`
        : `No prompts found${windowText}${filters}.`;

  return {
    success: true,
    message,
    data: shown.map((r) => ({
      name: r.name,
      sessionId: r.sessionId,
      cwd: r.cwd,
      kind: r.kind,
      timestamp: r.timestamp ? new Date(r.timestamp).toISOString() : null,
      line: r.line,
      text: r.text,
    })),
  };
}

export const promptsCommand: CLICommand<PromptsDeps, PromptsArgs, any> = {
  name: "prompts",
  aliases: ["prompt-search"],
  description:
    "List the prompts sessions received; search only prompts with --search, or limit to one session with a target",
  inputSchema: PromptsArgsSchema,
  usage: [
    "use-code-cli prompts [target] [search] [--filter-name <names>] [--filter-status <statuses>] [--since <time>] [--until <time>] [--limit <n>] [--show <line>] [--add <text>]",
  ],
  positionalKeys: ["target", "search"],
  execute: (args) => prompts(args as PromptsArgs),
  create: (deps) => (args) => prompts(args as PromptsArgs, deps),
  examples: [
    "use-code-cli prompts",
    "use-code-cli prompts --limit 5",
    "use-code-cli prompts --since 2h",
    "use-code-cli prompts --since 08:00 --until 09:00",
    "use-code-cli prompts --since 2026-12-20 --show 61",
    "use-code-cli prompts --show 389",
    'use-code-cli prompts <session> --add "new prompt"',
    'use-code-cli prompts --search "deploy"',
    'use-code-cli prompts use-design-da "deploy"',
    "use-code-cli prompts 6385fd14-5baa-402e-a032-d11792946b19 deploy",
    'use-code-cli prompts use-design-da --search "deploy" --json',
  ],
};
