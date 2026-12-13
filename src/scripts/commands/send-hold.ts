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
 * How a hold is cleared, now that an interrupt is the only thing that clears one.
 *
 * The hold exists only for the seconds an interrupt's stop ladder takes, and
 * interruptTarget always releases it at the end - including on an idle session,
 * where the ladder stops nothing. So an interrupt is also the recovery for a
 * hold left behind by one that died mid-stop.
 */
const CLEAR_HOLD_HINT = "use-code-cli send-hold <target> --stop";

/**
 * List (and optionally drain or interrupt) the hold queue: messages sent to a
 * busy session that wait for it to go idle so they become their own turns.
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
    // Resolve the target to a pid first. The item labels alone cannot match a
    // held target whose queue is empty - it is reported with no items at all,
    // and that is exactly the target whose hold the user has to be told about -
    // and they accept no partial name, while --stop does.
    let wantedPid: number | undefined;
    if (args.target) {
      const resolved = await resolveOneSession(args.target, deps?.readSessions ?? readSessions, { label });
      // A queue outlives its session (a dead pid can still hold messages), so an
      // unresolvable target is not an error here: the raw string still matches
      // below against the pid and the queued items' own labels.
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
      // The hold is read here as well as in the drainer: a held target with an
      // empty queue drains as "empty", which hides the hold the user has to
      // clear before anything they send next can be delivered.
      const held = result.outcome === "held" || (await readHoldFn(t.targetPid)) !== undefined;
      anyHeld ||= held;
      lines.push(
        `${t.targetPid}: ${held ? "held" : result.outcome} — delivered ${result.delivered.length}, remaining ${result.remaining}`,
      );
    }
    // A held target delivers nothing; say what clears it instead of leaving the
    // user to wonder why the drain did nothing.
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
    // Exhausted deliveries are not queued any more, but they must not vanish
    // silently: they are listed last so the user can see what was never sent.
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
