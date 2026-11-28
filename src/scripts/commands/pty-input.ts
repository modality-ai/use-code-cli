import { z } from "zod";
import type { CLICommand } from "modality-cli-kit";
import { ControlTransportError, getJob, listJobs, sendJobInput } from "../../lib/pty";

const PtyInputArgsSchema = z.object({
  jobId: z.string().min(1).describe("PTY job id"),
  data: z.string().describe("Keystrokes/data to write to the job terminal"),
});

type PtyInputArgs = z.infer<typeof PtyInputArgsSchema>;
type ListJobs = typeof listJobs;
type SendInput = typeof sendJobInput;

interface PtyInputDeps {
  getJob?: typeof getJob;
  listJobs?: ListJobs;
  sendInput?: SendInput;
}

async function ptyInput(args: PtyInputArgs, deps?: PtyInputDeps) {
  const jobId = String(args?.jobId ?? "").trim();
  const data = args?.data;
  if (!jobId || typeof data !== "string") {
    return { success: false, message: "missing jobId or data", data: { statusCode: 400 } };
  }
  if (data.length > 65_536) {
    return { success: false, message: "data too large", data: { statusCode: 413 } };
  }

  const local = (deps?.getJob ?? getJob)(jobId);
  if (local) {
    if (!local.proc.terminal) {
      return { success: false, message: "job does not accept terminal input", data: { statusCode: 400 } };
    }
    try {
      local.proc.terminal.write(data);
      return { success: true, message: "ok", data: { statusCode: 200 } };
    } catch (e) {
      return { success: false, message: String(e), data: { statusCode: 500 } };
    }
  }

  // The owning process may be a detached host or the web server.
  const jobs = await (deps?.listJobs ?? listJobs)();
  const controlPath = jobs.find((job) => job.jobId === jobId)?.controlPath;
  if (!controlPath) {
    return { success: false, message: "job not found or already exited", data: { statusCode: 404 } };
  }
  let sent: boolean;
  try {
    sent = await (deps?.sendInput ?? sendJobInput)(controlPath, data);
  } catch (e) {
    const statusCode = e instanceof ControlTransportError ? e.statusCode : 500;
    return { success: false, message: "PTY control request failed", data: { statusCode } };
  }
  if (!sent) {
    return { success: false, message: "job did not accept input", data: { statusCode: 500 } };
  }
  return { success: true, message: "ok", data: { statusCode: 200 } };
}

export const ptyInputCommand: CLICommand<PtyInputDeps, PtyInputArgs, any> = {
  name: "pty-input",
  aliases: ["pty-input"],
  description: "Send keystrokes to a live PTY job",
  inputSchema: PtyInputArgsSchema,
  positionalKeys: ["jobId", "data"],
  execute: (args) => ptyInput(args as PtyInputArgs),
  create: (deps) => (args) => ptyInput(args as PtyInputArgs, deps),
};
