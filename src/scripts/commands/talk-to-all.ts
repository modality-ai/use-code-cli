import { z } from "zod";
import type { CLICommand } from "modality-cli-kit";
import { ancestorPids, liveSessions } from "../../lib/peer";
import { filterStatusField } from "../../lib/flags";
import { sendWithReply, type SendWithReplyDeps } from "../../lib/reply-send";
import {
  describeSessionFilter,
  matchesSessionFilter,
  readTranscriptMeta,
  type SessionFilter,
} from "../../lib/sessions";

// Quoted, kebab-case keys: the CLI normalises camelCase fields to `--kebab-case`
// flags, so a camelCase key here would never receive the flag's value.
const TalkToAllArgsSchema = z.object({
  message: z.string().min(1).describe("Message to deliver to every active session's agent"),
  self: z
    .boolean()
    .optional()
    .default(false)
    .describe("Also send to the session running this command (skipped by default)"),
  "filter-name": z
    .string()
    .optional()
    .describe(
      "Only send to sessions whose name matches any of these comma-separated texts (case-insensitive)",
    ),
  "filter-status": filterStatusField,
  "filter-hero": z
    .string()
    .optional()
    .describe(
      "Only send to sessions whose deployed hero matches any of these comma-separated names (case-insensitive)",
    ),
});

export type TalkToAllArgs = z.infer<typeof TalkToAllArgsSchema>;

export interface TalkToAllDeps {
  liveSessions?: () => Promise<import("../../lib/peer").LiveSession[]>;
  ancestorPids?: () => Set<number>;
  /** Passed through to sendWithReply (delivery, hold queue, sender lookup). */
  send?: SendWithReplyDeps;
  readTranscriptMeta?: (s: import("../../lib/peer").LiveSession) => Promise<{ hero?: string | null }>;
}

/** One row of the broadcast; `queued` marks a busy target whose copy waits for idle. */
interface BroadcastResult {
  ok: boolean;
  pid: number;
  name: string;
  msgId: string;
  error: string;
  queued?: true;
  queueId?: string;
}

async function talkToAll(args: TalkToAllArgs, deps?: TalkToAllDeps) {
  const liveSessionsFn = deps?.liveSessions ?? liveSessions;
  const ancestorPidsFn = deps?.ancestorPids ?? ancestorPids;
  const readTranscriptMetaFn = deps?.readTranscriptMeta ?? readTranscriptMeta;
  const filter: SessionFilter = {
    filterName: args["filter-name"],
    filterStatus: args["filter-status"],
    filterHero: args["filter-hero"],
  };

  let all = await liveSessionsFn();
  // Hero lives in the transcript, not the live session file, so read each
  // candidate's meta when filtering by hero.
  if (filter.filterHero !== undefined) {
    const metas = await Promise.all(
      all.map(async (s) => ({ s, meta: await readTranscriptMetaFn(s) })),
    );
    all = metas.map(({ s, meta }) => ({ ...s, hero: meta.hero ?? null }));
  }

  // The calling Claude session is this process's ancestor — the walk covers the
  // shell a `!` command runs through, which ppid alone would miss.
  const skip = args.self ? new Set<number>() : ancestorPidsFn();
  const targets = all.filter((s) => !skip.has(s.pid) && matchesSessionFilter(s, filter));

  if (targets.length === 0) {
    const filters = describeSessionFilter(filter);
    return {
      success: false,
      message: `No active sessions${filters} to send to. Try: use-code-cli sessions`,
    };
  }

  // The same send path as talk and talk-hero, so a busy (or mid-interrupt)
  // target gets the broadcast held until idle instead of folded into its
  // running turn. One-way: a broadcast asks for no answers, so N targets do
  // not each reply. `all` is passed so the sender lookup never re-scans.
  const results = await Promise.all(
    targets.map(async (s): Promise<BroadcastResult> => {
      const label = s.name ?? s.sessionId;
      try {
        const r = await sendWithReply({ session: s, message: args.message, sessions: all, oneWay: true, deps: deps?.send });
        if (!r.success) return { ok: false, pid: s.pid, name: label, msgId: "", error: r.message };
        const { data } = r;
        return {
          ok: true,
          pid: s.pid,
          name: label,
          msgId: data?.msgId ?? "",
          error: "",
          ...(data?.held && { queued: true, queueId: data.queueId }),
        };
      } catch (err) {
        return { ok: false, pid: s.pid, name: label, msgId: "", error: (err as Error).message };
      }
    }),
  );

  const sent = results.filter((r) => r.ok).length;
  const queued = results.filter((r) => r.queued).length;
  const lines = results.map((r) => {
    if (!r.ok) return `  FAIL  ${r.name} (pid ${r.pid}): ${r.error}`;
    if (r.queued) return `  queued ${r.name} (pid ${r.pid}): busy, delivered when idle (queue id ${r.queueId})`;
    return `  ok    ${r.name} (pid ${r.pid})`;
  });
  const queuedNote = queued > 0 ? ` (${queued} queued until idle)` : "";
  return {
    success: sent > 0,
    message: `Sent to ${sent}/${results.length} active sessions${queuedNote}\n${lines.join("\n")}`,
    data: results,
  };
}

export const talkToAllCommand: CLICommand<TalkToAllDeps, TalkToAllArgs, any> = {
  name: "talk-to-all",
  positionalKeys: ["message"],
  description: "Talk to all active Claude Code sessions",
  inputSchema: TalkToAllArgsSchema,
  execute: (args) => talkToAll(args as TalkToAllArgs),
  create: (deps) => (args) => talkToAll(args as TalkToAllArgs, deps),
};
