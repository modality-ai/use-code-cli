import { z } from "zod";
import { type CLICommand } from "modality-cli-kit";
import { resolveOneSession } from "../../lib/session-candidates";
import { listFailed, listPendingByTarget, readTargetPause } from "../../lib/send-hold";
import { drainHoldQueue } from "../../lib/send-hold-drain";
import { pauseTarget, resumeTarget } from "../../lib/session-pause";
import { readSessions, sessionLabel as label, type SessionInfo } from "../../lib/sessions";

const SendHoldArgsSchema = z.object({
  drain: z
    .boolean()
    .optional()
    .default(false)
    .describe("Drain every target's queue now (waits for each target to be idle) instead of only listing"),
  pause: z
    .boolean()
    .optional()
    .default(false)
    .describe(
      "Pause the target: stop its running turn and hold its queue, so no held message can start a new turn (requires a target)",
    ),
  resume: z
    .boolean()
    .optional()
    .default(false)
    .describe(
      "Resume the target: wake a frozen process, release its queue, and deliver anything held during the pause (requires a target)",
    ),
  target: z
    .string()
    .optional()
    .describe(
      "Target session name, pid or sessionId; required with --pause/--resume, optional with --drain (omit to drain every target)",
    ),
});

export type SendHoldArgs = z.infer<typeof SendHoldArgsSchema>;

export interface SendHoldDeps {
  listPendingByTarget?: typeof listPendingByTarget;
  drainHoldQueue?: typeof drainHoldQueue;
  readSessions?: (all: boolean) => Promise<SessionInfo[]>;
  pauseTarget?: typeof pauseTarget;
  resumeTarget?: typeof resumeTarget;
  readTargetPause?: typeof readTargetPause;
}

function formatAge(ms: number): string {
  const secs = Math.max(0, Math.round(ms / 1000));
  if (secs < 60) return `${secs}s`;
  const mins = Math.round(secs / 60);
  if (mins < 60) return `${mins}m`;
  return `${Math.round(mins / 60)}h`;
}

/**
 * List (and optionally drain, pause or resume) the hold queue: messages sent to
 * a busy session that wait for it to go idle so they become their own turns.
 */
async function runSendHold(args: SendHoldArgs, deps?: SendHoldDeps) {
  const listFn = deps?.listPendingByTarget ?? listPendingByTarget;
  const readPauseFn = deps?.readTargetPause ?? readTargetPause;

  if (args.pause || args.resume) {
    if (args.pause && args.resume) {
      return { success: false, message: "Use either --pause or --resume, not both." };
    }
    if (!args.target) {
      const flag = args.pause ? "--pause" : "--resume";
      return { success: false, message: `${flag} needs a target session (name, pid or sessionId).` };
    }
    const resolved = await resolveOneSession(args.target, deps?.readSessions ?? readSessions, { label });
    if ("error" in resolved) return { success: false, message: resolved.error };
    return args.pause
      ? (deps?.pauseTarget ?? pauseTarget)(resolved.session)
      : (deps?.resumeTarget ?? resumeTarget)(resolved.session);
  }

  if (args.drain) {
    const drainFn = deps?.drainHoldQueue ?? drainHoldQueue;
    const targets = (await listFn()).filter(
      (t) => !args.target || String(t.targetPid) === args.target || t.items.some((i) => i.targetName === args.target || i.targetSessionId === args.target),
    );
    if (targets.length === 0) return { success: true, message: "Nothing queued to drain." };
    const lines: string[] = [];
    let anyPaused = false;
    for (const t of targets) {
      const result = await drainFn(t.targetPid);
      // The gate is read here as well as in the drainer: a paused target with
      // an empty queue drains as "empty", which hides the pause the user has to
      // clear before anything they send next can be delivered.
      const paused = result.outcome === "paused" || (await readPauseFn(t.targetPid)) !== undefined;
      anyPaused ||= paused;
      const outcome = paused ? "paused" : result.outcome;
      lines.push(
        `${t.targetPid}: ${outcome} — delivered ${result.delivered.length}, remaining ${result.remaining}`,
      );
    }
    // A paused target delivers nothing; say what clears it instead of leaving
    // the user to wonder why the drain did nothing.
    if (anyPaused) {
      lines.push("", "Paused targets deliver nothing. Release one with: use-code-cli send-hold <target> --resume");
    }
    return { success: true, message: lines.join("\n"), data: { drained: targets.map((t) => t.targetPid) } };
  }

  const targets = await listFn();
  if (targets.length === 0) return { success: true, message: "No held messages." };
  const now = Date.now();
  const lines = ["TARGET  QUEUE ID  POS  AGE  STATUS  PREVIEW"];
  const paused: number[] = [];
  for (const t of targets) {
    const pause = await readPauseFn(t.targetPid);
    if (pause) paused.push(t.targetPid);
    // Exhausted deliveries are not queued any more, but they must not vanish
    // silently: they are listed last so the user can see what was never sent.
    const items = [...t.items, ...(await listFailed(t.targetPid))];
    for (const item of items) {
      const preview = item.body.replace(/\s+/g, " ").slice(0, 60);
      lines.push(
        `${item.targetName ?? item.targetSessionId ?? t.targetPid}  ${item.id}  ${item.seq}  ${formatAge(now - item.enqueuedAt)}  ${item.status}${item.lastError ? ` (${item.lastError})` : ""}  ${preview}`,
      );
    }
    if (pause) {
      lines.push(
        `${t.targetPid}  —  —  ${formatAge(now - pause.at)}  ⏸ paused${pause.frozen ? " (process frozen)" : ""}  ${t.items.length} held, nothing delivers until --resume`,
      );
    }
  }
  return {
    success: true,
    message: lines.join("\n"),
    data: {
      targets: targets.map((t) => ({ targetPid: t.targetPid, pending: t.items.length })),
      paused,
    },
  };
}

export const sendHoldCommand: CLICommand<SendHoldDeps, SendHoldArgs, any> = {
  name: "send-hold",
  aliases: ["queue"],
  description:
    "List messages held for busy sessions (delivered when they go idle), drain them now with --drain, or pause/resume a target with --pause/--resume (pause stops its turn and holds its queue)",
  inputSchema: SendHoldArgsSchema,
  positionalKeys: ["target"],
  execute: (args) => runSendHold(args),
  create: (deps) => (args) => runSendHold(args, deps),
  examples: [
    "use-code-cli send-hold",
    "use-code-cli send-hold --drain",
    "use-code-cli send-hold alpha --pause",
    "use-code-cli send-hold alpha --resume",
    "use-code-cli queue",
  ],
};
