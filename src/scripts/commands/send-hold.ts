import { z } from "zod";
import { type CLICommand } from "modality-cli-kit";
import { resolveOneSession } from "../../lib/session-candidates";
import { listFailed, listPendingByTarget, readTargetHold } from "../../lib/send-hold";
import { drainHoldQueue } from "../../lib/send-hold-drain";
import { interruptTarget } from "../../lib/session-interrupt";
import { readSessions, sessionLabel as label, type SessionInfo } from "../../lib/sessions";

const SendHoldArgsSchema = z.object({
  drain: z
    .boolean()
    .optional()
    .default(false)
    .describe("Drain every target's queue now (waits for each target to be idle) instead of only listing"),
  stop: z
    .boolean()
    .optional()
    .default(false)
    .describe(
      "Interrupt the target: stop its running turn and discard its held queue, leaving it idle so the next message sent starts a new turn (requires a target)",
    ),
  target: z
    .string()
    .optional()
    .describe(
      "Target session name, pid or sessionId; required with --stop, optional with --drain (omit to drain every target)",
    ),
});

export type SendHoldArgs = z.infer<typeof SendHoldArgsSchema>;

export interface SendHoldDeps {
  listPendingByTarget?: typeof listPendingByTarget;
  drainHoldQueue?: typeof drainHoldQueue;
  readSessions?: (all: boolean) => Promise<SessionInfo[]>;
  interruptTarget?: typeof interruptTarget;
  readTargetHold?: typeof readTargetHold;
}

function formatAge(ms: number): string {
  const secs = Math.max(0, Math.round(ms / 1000));
  if (secs < 60) return `${secs}s`;
  const mins = Math.round(secs / 60);
  if (mins < 60) return `${mins}m`;
  return `${Math.round(mins / 60)}h`;
}

/**
 * REASON: An interrupt always releases the hold at its end, also on an idle session, so another
 * interrupt clears a hold that a crashed one left behind.
 */
const CLEAR_HOLD_HINT = "use-code-cli send-hold <target> --stop";

/**
 * INFO: The queue holds messages for busy sessions. Each one waits until its session is idle and
 * then becomes a turn of its own.
 */
async function runSendHold(args: SendHoldArgs, deps?: SendHoldDeps) {
  const listFn = deps?.listPendingByTarget ?? listPendingByTarget;
  const readHoldFn = deps?.readTargetHold ?? readTargetHold;

  if (args.stop) {
    if (!args.target) {
      return { success: false, message: "--stop needs a target session (name, pid or sessionId)." };
    }
    const resolved = await resolveOneSession(args.target, deps?.readSessions ?? readSessions, { label });
    if ("error" in resolved) return { success: false, message: resolved.error };
    return (deps?.interruptTarget ?? interruptTarget)(resolved.session);
  }

  if (args.drain) {
    const drainFn = deps?.drainHoldQueue ?? drainHoldQueue;
    // REASON: The target is resolved to a pid because a held target with an empty queue has no
    // items whose labels could match, and labels accept no partial name.
    let wantedPid: number | undefined;
    if (args.target) {
      const resolved = await resolveOneSession(args.target, deps?.readSessions ?? readSessions, { label });
      // REASON: A target that is not found is no error, because a queue can outlive its session.
      // The given text can still match the pid or the labels of the items.
      if (!("error" in resolved)) wantedPid = resolved.session.pid;
    }
    const targets = (await listFn()).filter(
      (t) =>
        !args.target ||
        t.targetPid === wantedPid ||
        String(t.targetPid) === args.target ||
        t.items.some((i) => i.targetName === args.target || i.targetSessionId === args.target),
    );
    if (targets.length === 0) return { success: true, message: "Nothing queued to drain." };
    const lines: string[] = [];
    let anyHeld = false;
    for (const t of targets) {
      const result = await drainFn(t.targetPid);
      // REASON: The hold is read here too, because a held target with an empty queue drains as
      // "empty", which would hide the hold that blocks the next message.
      const held = result.outcome === "held" || (await readHoldFn(t.targetPid)) !== undefined;
      anyHeld ||= held;
      lines.push(
        `${t.targetPid}: ${held ? "held" : result.outcome} — delivered ${result.delivered.length}, remaining ${result.remaining}`,
      );
    }
    // REASON: A held target delivers nothing, so the answer must say what clears the hold.
    if (anyHeld) {
      lines.push("", `A held target delivers nothing. An interrupt clears the hold: ${CLEAR_HOLD_HINT}`);
    }
    return { success: true, message: lines.join("\n"), data: { drained: targets.map((t) => t.targetPid) } };
  }

  const targets = await listFn();
  if (targets.length === 0) return { success: true, message: "No held messages." };
  const now = Date.now();
  const lines = ["TARGET  QUEUE ID  POS  AGE  STATUS  PREVIEW"];
  const held: number[] = [];
  for (const t of targets) {
    const hold = await readHoldFn(t.targetPid);
    if (hold) held.push(t.targetPid);
    // REASON: Failed messages are no longer queued, but they are listed last so that the user sees
    // what was never sent.
    const items = [...t.items, ...(await listFailed(t.targetPid))];
    for (const item of items) {
      const preview = item.body.replace(/\s+/g, " ").slice(0, 60);
      lines.push(
        `${item.targetName ?? item.targetSessionId ?? t.targetPid}  ${item.id}  ${item.seq}  ${formatAge(now - item.enqueuedAt)}  ${item.status}${item.lastError ? ` (${item.lastError})` : ""}  ${preview}`,
      );
    }
    if (hold) {
      lines.push(
        `${t.targetPid}  —  —  ${formatAge(now - hold.at)}  ⏸ held  ${t.items.length} held, nothing delivers until it is released (stuck? ${CLEAR_HOLD_HINT})`,
      );
    }
  }
  return {
    success: true,
    message: lines.join("\n"),
    data: {
      targets: targets.map((t) => ({ targetPid: t.targetPid, pending: t.items.length })),
      held,
    },
  };
}

export const sendHoldCommand: CLICommand<SendHoldDeps, SendHoldArgs, any> = {
  name: "send-hold",
  aliases: ["queue"],
  description:
    "List messages held for busy sessions (delivered when they go idle), drain them now with --drain, or interrupt a target with --stop (stops its running turn and discards its held queue)",
  inputSchema: SendHoldArgsSchema,
  positionalKeys: ["target"],
  execute: (args) => runSendHold(args),
  create: (deps) => (args) => runSendHold(args, deps),
  examples: [
    "use-code-cli send-hold",
    "use-code-cli send-hold --drain",
    "use-code-cli send-hold alpha --stop",
    "use-code-cli queue",
  ],
};
