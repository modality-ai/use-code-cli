import { z } from "zod";
import { readFile, writeFile, rename } from "node:fs/promises";
import type { CLICommand } from "modality-cli-kit";
import { prettyJsonFile } from "../../lib/output/json";
import {
  CROSS_SESSION_INBOUND as KEY,
  decidedLabel,
  formatGate,
  gatePaths,
  resolveInboundGate,
} from "../../lib/inbound-gate";

const VALUES = ["accept", "hold", "refuse", "unset"] as const;

const InboundArgsSchema = z.object({
  value: z
    .enum(VALUES)
    .optional()
    .describe("accept | hold | refuse | unset (omit to show the effective gate)"),
});

type InboundArgs = z.infer<typeof InboundArgsSchema>;

function settingsPath(): string {
  return gatePaths().user;
}

async function readSettings(): Promise<Record<string, unknown>> {
  let text: string;
  try {
    text = await readFile(settingsPath(), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw err;
  }
  if (text.trim() === "") return {};
  const parsed = JSON.parse(text);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${settingsPath()} is not a JSON object`);
  }
  return parsed as Record<string, unknown>;
}

async function inbound(args: InboundArgs) {
  let settings: Record<string, unknown>;
  try {
    settings = await readSettings();
  } catch (err) {
    return { success: false, message: `Cannot read settings: ${(err as Error).message}` };
  }

  const current = settings[KEY];
  if (args.value === undefined) {
    const resolution = await resolveInboundGate();
    return {
      success: true,
      message: formatGate(resolution),
      data: {
        setting: KEY,
        value: resolution.value,
        decidedBy: resolution.decidedBy,
        user: current ?? null,
        sources: resolution.sources,
        notes: resolution.notes,
      },
    };
  }

  if (args.value === "unset") delete settings[KEY];
  else settings[KEY] = args.value;

  // Write atomically so a crash cannot corrupt the user's settings.
  const tmp = `${settingsPath()}.tmp.${process.pid}`;
  await writeFile(tmp, prettyJsonFile(settings));
  await rename(tmp, settingsPath());

  // Re-resolve: a managed or repository setting may keep the user's value from
  // taking effect, and the user should see that immediately.
  const resolution = await resolveInboundGate();
  const written = args.value === "unset" ? "removed" : `set to "${args.value}"`;
  const summary =
    `${KEY} ${written} in ${settingsPath()}. Effective: ${resolution.value ?? "unset"} — decided by ${decidedLabel(resolution)}.`;
  return {
    success: true,
    message: resolution.notes.length > 0 ? `${summary}\n${formatGate(resolution)}` : summary,
    data: {
      previous: current ?? null,
      value: args.value === "unset" ? null : args.value,
      effective: resolution.value,
      decidedBy: resolution.decidedBy,
      sources: resolution.sources,
      notes: resolution.notes,
    },
  };
}

export const talkPermitCommand: CLICommand = {
  name: "talk-permit",
  description:
    "Show the effective crossSessionInbound gate across managed/user/repo settings, or set it in ~/.claude/settings.json (accept | hold | refuse | unset)",
  inputSchema: InboundArgsSchema,
  positionalKeys: ["value"],
  execute: inbound,
  examples: ["use-code-cli talk-permit", "use-code-cli talk-permit accept", "use-code-cli talk-permit unset"],
};
