import { z } from "zod";
import type { CLICommand } from "modality-cli-kit";
import { ambiguousSessionMessage } from "../../lib/session-candidates";
import { findSessions, readSessions, sessionLabel as label } from "../../lib/sessions";
import { currentModel, DEFAULT_MODEL_KEYWORD, servesControlRequests, setModel } from "../../lib/peer";

const ModelArgsSchema = z.object({
  target: z
    .string()
    .min(1)
    .describe("Session name, pid, or sessionId (a unique name prefix also works)"),
  model: z
    .string()
    .min(1)
    .optional()
    .describe(
      `Model id or alias to switch to. "${DEFAULT_MODEL_KEYWORD}" resets the session to the model it started with ` +
        "(the CLI treats an omitted, null or \"default\" model as the same reset). Omit to print the current model instead.",
    ),
});

type ModelArgs = z.infer<typeof ModelArgsSchema>;

/** Socket timings for set_model; omitted keeps peer.ts's production defaults. Tests shorten them. */
interface ModelDeps {
  timing?: { idleMs?: number; settleMs?: number; deadlineMs?: number };
}

async function model(args: ModelArgs, deps: ModelDeps = {}) {
  const matches = findSessions(await readSessions(false), args.target);
  if (matches.length === 0) {
    return { success: false, message: `No live session matches "${args.target}". Try: use-code-cli sessions` };
  }
  if (matches.length > 1) {
    return { success: false, message: ambiguousSessionMessage(args.target, matches) };
  }
  const s = matches[0]!;
  const name = label(s);

  if (args.model === undefined) {
    const { model: current, source } = await currentModel(s);
    if (!current) {
      return {
        success: false,
        message:
          `No model recorded for session ${name} yet — the transcript has no assistant turn.\n` +
          "  The control protocol reports current_model only in the initialize handshake, so there is nothing else to read.",
        data: { sessionId: s.sessionId, pid: s.pid, name, model: null, source },
      };
    }
    return {
      success: true,
      message: `${name} is running ${current}\n  source: newest assistant turn in the transcript`,
      data: { sessionId: s.sessionId, pid: s.pid, name, model: current, source },
    };
  }

  const resets = args.model.trim().toLowerCase() === DEFAULT_MODEL_KEYWORD;
  try {
    const result = await setModel(s, args.model, deps.timing);
    const effective = result.model ?? (resets ? "the session default" : args.model);
    return {
      success: true,
      message: `${name} switched to ${effective}${result.model ? "" : " (acknowledged with no payload)"}`,
      data: {
        sessionId: s.sessionId,
        pid: s.pid,
        name,
        requestId: result.requestId,
        requested: resets ? null : args.model,
        model: result.model ?? null,
        reset: resets,
      },
    };
  } catch (err) {
    return {
      success: false,
      message: err instanceof Error ? err.message : String(err),
      data: {
        sessionId: s.sessionId,
        pid: s.pid,
        name,
        requested: resets ? null : args.model,
        servesControlRequests: servesControlRequests(s),
        peerFeatures: s.peerFeatures ?? null,
      },
    };
  }
}

export const modelCommand: CLICommand<ModelDeps, ModelArgs, any> = {
  name: "model",
  description:
    "Read or switch a live session's model. With no model it prints the model the session's last turn ran on " +
    `(read from the transcript). With a model it sends the control protocol's set_model request; "${DEFAULT_MODEL_KEYWORD}" ` +
    "resets the session to the model it started with, exactly as omitting the model does on the wire. " +
    "Claude Code 2.1.332 serves set_model on its SDK stream-json, IDE and Remote Control transports, not on the " +
    "cross-session messaging socket, so a switch there fails closed instead of reporting a silent success.",
  inputSchema: ModelArgsSchema,
  positionalKeys: ["target", "model"],
  execute: (args) => model(args as ModelArgs),
  create: (deps) => (args) => model(args as ModelArgs, deps),
  examples: [
    "use-code-cli model po-use-code-cli",
    "use-code-cli model po-use-code-cli claude-opus-5",
    "use-code-cli model po-use-code-cli default",
    "use-code-cli model 48541 --json",
  ],
};
