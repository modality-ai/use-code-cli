import { z } from "zod";
import { type CLICommand } from "modality-cli-kit";
import { listFailed, listPendingByTarget } from "../../lib/send-hold";
import { drainHoldQueue } from "../../lib/send-hold-drain";

const SendHoldArgsSchema = z.object({
  drain: z
    .boolean()
    .optional()
    .default(false)
    .describe("Drain every target's queue now (waits for each target to be idle) instead of only listing"),
  target: z
    .string()
    .optional()
    .describe("Target session name, pid or sessionId to drain (with --drain); omit to drain every target"),
});

export type SendHoldArgs = z.infer<typeof SendHoldArgsSchema>;

export interface SendHoldDeps {
  listPendingByTarget?: typeof listPendingByTarget;
  drainHoldQueue?: typeof drainHoldQueue;
}

function formatAge(ms: number): string {
  const secs = Math.max(0, Math.round(ms / 1000));
  if (secs < 60) return `${secs}s`;
  const mins = Math.round(secs / 60);
  if (mins < 60) return `${mins}m`;
  return `${Math.round(mins / 60)}h`;
}

/**
 * List (and optionally drain) the hold queue: messages sent to a busy session
 * that wait for it to go idle so they become their own turns.
 */
async function runSendHold(args: SendHoldArgs, deps?: SendHoldDeps) {
  const listFn = deps?.listPendingByTarget ?? listPendingByTarget;

  if (args.drain) {
    const drainFn = deps?.drainHoldQueue ?? drainHoldQueue;
    const targets = (await listFn()).filter(
      (t) => !args.target || String(t.targetPid) === args.target || t.items.some((i) => i.targetName === args.target || i.targetSessionId === args.target),
    );
    if (targets.length === 0) return { success: true, message: "Nothing queued to drain." };
    const lines: string[] = [];
    for (const t of targets) {
      const result = await drainFn(t.targetPid);
      lines.push(
        `${t.targetPid}: ${result.outcome} — delivered ${result.delivered.length}, remaining ${result.remaining}`,
      );
    }
    return { success: true, message: lines.join("\n"), data: { drained: targets.map((t) => t.targetPid) } };
  }

  const targets = await listFn();
  if (targets.length === 0) return { success: true, message: "No held messages." };
  const now = Date.now();
  const lines = ["TARGET  QUEUE ID  POS  AGE  STATUS  PREVIEW"];
  for (const t of targets) {
    // Exhausted deliveries are not queued any more, but they must not vanish
    // silently: they are listed last so the user can see what was never sent.
    const items = [...t.items, ...(await listFailed(t.targetPid))];
    for (const item of items) {
      const preview = item.body.replace(/\s+/g, " ").slice(0, 60);
      lines.push(
        `${item.targetName ?? item.targetSessionId ?? t.targetPid}  ${item.id}  ${item.seq}  ${formatAge(now - item.enqueuedAt)}  ${item.status}${item.lastError ? ` (${item.lastError})` : ""}  ${preview}`,
      );
    }
  }
  return {
    success: true,
    message: lines.join("\n"),
    data: { targets: targets.map((t) => ({ targetPid: t.targetPid, pending: t.items.length })) },
  };
}

export const sendHoldCommand: CLICommand<SendHoldDeps, SendHoldArgs, any> = {
  name: "send-hold",
  aliases: ["queue"],
  description: "List messages held for busy sessions (delivered when they go idle), or drain them now with --drain",
  inputSchema: SendHoldArgsSchema,
  positionalKeys: ["target"],
  execute: (args) => runSendHold(args),
  create: (deps) => (args) => runSendHold(args, deps),
  examples: ["use-code-cli send-hold", "use-code-cli send-hold --drain", "use-code-cli queue"],
};
