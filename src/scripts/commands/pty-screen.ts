import { z } from "zod";
import { isJsonMode, type CLICommand } from "modality-cli-kit";
import { getScreen, listJobs, readJobScreen } from "../../lib/pty";

const PtyScreenArgsSchema = z.object({
  jobId: z.string().min(1).describe("PTY job id"),
});

type PtyScreenArgs = z.infer<typeof PtyScreenArgsSchema>;
type ListJobs = typeof listJobs;
type ReadScreen = typeof readJobScreen;

interface PtyScreenDeps {
  getScreen?: typeof getScreen;
  listJobs?: ListJobs;
  readScreen?: ReadScreen;
}

async function ptyScreen(args: PtyScreenArgs, deps?: PtyScreenDeps) {
  const jobId = String(args?.jobId ?? "").trim();
  if (!jobId) {
    return { success: false, message: "missing jobId", data: { statusCode: 400 } };
  }
  const local = (deps?.getScreen ?? getScreen)(jobId);
  let screen = local;
  if (screen === null) {
    const jobs = await (deps?.listJobs ?? listJobs)();
    const controlPath = jobs.find((job) => job.jobId === jobId)?.controlPath;
    if (controlPath) screen = await (deps?.readScreen ?? readJobScreen)(controlPath);
  }
  if (screen === null) {
    return {
      success: false,
      message: `No screen buffer for job ${jobId} (job missing or exited).`,
      data: { statusCode: 404 },
    };
  }
  // JSON/JSONL consumers read `data.screen` from the result envelope.
  if (!isJsonMode()) console.log(screen);
  return { success: true, message: "ok", data: { screen, statusCode: 200 } };
}

export const ptyScreenCommand: CLICommand<PtyScreenDeps, PtyScreenArgs, any> = {
  name: "pty-screen",
  aliases: ["pty-screen"],
  description: "Print the last rendered screen of a PTY job",
  inputSchema: PtyScreenArgsSchema,
  positionalKeys: ["jobId"],
  execute: (args) => ptyScreen(args as PtyScreenArgs),
  create: (deps) => (args) => ptyScreen(args as PtyScreenArgs, deps),
  examples: [
    "use-code-cli pty-screen pty-1-12345",
  ],
};
