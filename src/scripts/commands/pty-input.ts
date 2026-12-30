import { z } from "zod";
import type { CLICommand } from "modality-cli-kit";
import { ControlTransportError, getControlTarget, getJob, listJobs, sendJobInput } from "../../lib/pty";
import { bracketedPaste, PASTE_SETTLE_MS } from "../../lib/bracketed-paste";

const PtyInputArgsSchema = z.object({
  jobId: z.string().min(1).describe("PTY job id"),
  data: z.string().describe("Keystrokes/data to write to the job terminal"),
  enter: z
    .boolean()
    .optional()
    .describe(
      "Submit data as one prompt: paste it as a bracketed paste (control characters removed), wait for the paste to close, then press Enter",
    ),
});

type PtyInputArgs = z.infer<typeof PtyInputArgsSchema>;
type ListJobs = typeof listJobs;
type SendInput = typeof sendJobInput;

interface PtyInputDeps {
  getJob?: typeof getJob;
  listJobs?: ListJobs;
  sendInput?: SendInput;
  sleep?: (ms: number) => Promise<void>;
}

interface PtyInputResult {
  success: boolean;
  message: string;
  data: { statusCode: number; submitted?: false };
}

const MAX_DATA = 65_536;
const ENTER = "\r";

/** Write raw data to the job's terminal, wherever the job is owned. */
async function writeToJob(jobId: string, data: string, deps?: PtyInputDeps): Promise<PtyInputResult> {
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
  const target = await getControlTarget(jobId, deps?.listJobs);
  if (!target) {
    return { success: false, message: "job not found or already exited", data: { statusCode: 404 } };
  }
  let sent: boolean;
  try {
    sent = await (deps?.sendInput ?? sendJobInput)(target.controlPath, data);
  } catch (e) {
    const statusCode = e instanceof ControlTransportError ? e.statusCode : 500;
    return { success: false, message: "PTY control request failed", data: { statusCode } };
  }
  if (!sent) {
    return { success: false, message: "job did not accept input", data: { statusCode: 500 } };
  }
  return { success: true, message: "ok", data: { statusCode: 200 } };
}

/**
 * Submit text the way a person pastes it and presses Enter. Typed into Claude
 * Code this way, the text is the user's own prompt; a raw "text\r" would
 * submit at its first newline instead.
 *
 * A refused paste leaves nothing typed, so the caller may retry or fall back.
 * A refused Enter leaves the text sitting in the input box: that is reported
 * as `submitted: false`, because sending it again would type it twice.
 */
async function submitToJob(jobId: string, text: string, deps?: PtyInputDeps): Promise<PtyInputResult> {
  const pasted = await writeToJob(jobId, bracketedPaste(text), deps);
  if (!pasted.success) return pasted;

  await (deps?.sleep ?? Bun.sleep)(PASTE_SETTLE_MS);
  const entered = await writeToJob(jobId, ENTER, deps);
  if (!entered.success) {
    return {
      success: false,
      message: `the text was pasted but Enter was not accepted (${entered.message}); do not resend it`,
      data: { statusCode: entered.data.statusCode, submitted: false },
    };
  }
  return entered;
}

async function ptyInput(args: PtyInputArgs, deps?: PtyInputDeps): Promise<PtyInputResult> {
  const jobId = String(args?.jobId ?? "").trim();
  const data = args?.data;
  if (!jobId || typeof data !== "string") {
    return { success: false, message: "missing jobId or data", data: { statusCode: 400 } };
  }
  if (data.length > MAX_DATA) {
    return { success: false, message: "data too large", data: { statusCode: 413 } };
  }
  return args.enter ? submitToJob(jobId, data, deps) : writeToJob(jobId, data, deps);
}

export const ptyInputCommand: CLICommand<PtyInputDeps, PtyInputArgs, any> = {
  name: "pty-input",
  aliases: ["pty-input"],
  description: "Send keystrokes to a live PTY job; --enter submits the data as one pasted prompt",
  inputSchema: PtyInputArgsSchema,
  positionalKeys: ["jobId", "data"],
  execute: (args) => ptyInput(args as PtyInputArgs),
  create: (deps) => (args) => ptyInput(args as PtyInputArgs, deps),
};
