import { z } from "zod";
import type { CLICommand } from "modality-cli-kit";
import {
  ControlTransportError,
  getControlTarget,
  listJobs,
  PTY_STREAM_RESET_FRAME,
  readJobScreen,
  readJobStream,
  resizeJobTerminal,
  sendJobInput,
  stopJob,
  subscribeJobStream,
  type JobStreamEvent,
  type JobStreamFrame,
  type JobStreamResult,
  type JobStreamSubscription,
  type StopJobDeps,
} from "../../lib/pty";

const ProjectPsArgsSchema = z.object({
  target: z
    .string()
    .min(1)
    .optional()
    .describe("Job id to stop or attach"),
  stop: z
    .boolean()
    .optional()
    .default(false)
    .describe("Stop the job matching <jobId> with SIGTERM, escalating to SIGKILL if needed"),
  attach: z
    .boolean()
    .optional()
    .default(false)
    .describe("Attach to <jobId> with ANSI-preserving output; detach with double Ctrl-]"),
});

type ProjectPsArgs = z.infer<typeof ProjectPsArgsSchema>;
type ListJobs = typeof listJobs;
type ReadScreen = typeof readJobScreen;
type ReadStream = typeof readJobStream;
type SubscribeStream = typeof subscribeJobStream;
type ResizeTerminal = typeof resizeJobTerminal;
type SendInput = typeof sendJobInput;

const ATTACH_POLL_MS = 500;
const DETACH_KEY = 0x1d;
const DETACH_WINDOW_MS = 400;

interface AttachStdin {
  isTTY?: boolean;
  setRawMode?: (enabled: boolean) => void;
  resume?: () => void;
  pause?: () => void;
  on: (event: string, listener: (...args: any[]) => void) => void;
  off: (event: string, listener: (...args: any[]) => void) => void;
}

interface AttachSignals {
  on: (event: string, listener: () => void) => void;
  off: (event: string, listener: () => void) => void;
}

interface AttachDeps {
  listJobs?: ListJobs;
  getControlTarget?: typeof getControlTarget;
  readScreen?: ReadScreen;
  readStream?: ReadStream;
  subscribeStream?: SubscribeStream;
  resizeTerminal?: ResizeTerminal;
  sendInput?: SendInput;
  stdin?: AttachStdin;
  stdout?: { write: (data: any) => void };
  writeOutput?: (data: Uint8Array | string) => void;
  getSize?: () => { cols: number; rows: number };
  now?: () => number;
  render?: (screen: string) => void;
  signals?: AttachSignals;
  pollMs?: number;
  setInterval?: (fn: () => void, ms: number) => unknown;
  clearInterval?: (handle: unknown) => void;
}

interface ProjectPsDeps extends StopJobDeps, AttachDeps {}

type AttachResult = {
  success: boolean;
  message: string;
  data: { jobId?: string; pid?: number; statusCode: number };
};

async function attachJob(jobId: string, deps?: AttachDeps): Promise<AttachResult> {
  if (!jobId) {
    return { success: false, message: "jobId required for --attach", data: { statusCode: 400 } };
  }
  const stdin = deps?.stdin ?? (process.stdin as unknown as AttachStdin);
  if (!stdin.isTTY) {
    return {
      success: false,
      message: "--attach requires an interactive TTY on stdin",
      data: { statusCode: 400 },
    };
  }
  const findControlTarget = deps?.getControlTarget ?? getControlTarget;
  const target = await findControlTarget(jobId, deps?.listJobs);
  if (!target) {
    return { success: false, message: `Unknown job: ${jobId}`, data: { statusCode: 404 } };
  }
  if (!target.approvable) {
    return { success: false, message: `Job ${jobId} is already exited.`, data: { statusCode: 409 } };
  }

  const controlPath = target.controlPath;
  const pid = target.pid;
  const stdout = deps?.stdout ?? process.stdout;
  const writeOutput = deps?.writeOutput ?? ((data: Uint8Array | string) => { stdout.write(data); });
  const render = deps?.render ?? ((screen: string) => { writeOutput(`${screen}\n`); });
  const getSize = deps?.getSize ?? (() => ({
    cols: Number(process.stdout.columns) || 80,
    rows: Number(process.stdout.rows) || 24,
  }));
  const now = deps?.now ?? Date.now;
  const readStream = deps?.readStream ?? readJobStream;
  const subscribeStream = deps?.subscribeStream ?? subscribeJobStream;
  const resizeTerminal = deps?.resizeTerminal ?? resizeJobTerminal;
  const setIntervalFn = deps?.setInterval ?? ((fn: () => void, ms: number) => setInterval(fn, ms));
  const clearIntervalFn = deps?.clearInterval ?? ((handle: unknown) => clearInterval(handle as ReturnType<typeof setInterval>));
  const signals = deps?.signals ?? (process as unknown as AttachSignals);

  // A control socket closes when its job exits, so a stream error can mean a
  // clean exit rather than a transport failure. Recheck the job before failing.
  async function jobHasExited(): Promise<boolean> {
    try {
      const current = await findControlTarget(jobId, deps?.listJobs);
      return !current || !current.approvable;
    } catch {
      return false;
    }
  }

  const probe: JobStreamResult = await readStream(controlPath, 0);
  if (probe.kind === "error") {
    if (await jobHasExited()) {
      return {
        success: true,
        message: `Job ${jobId} has exited.`,
        data: { jobId, pid, statusCode: 200 },
      };
    }
    return { success: false, message: probe.message, data: { statusCode: probe.statusCode } };
  }
  let usingStream = false;
  let cursor = 0;
  let initialFrame: Extract<JobStreamResult, { kind: "frame" }> | undefined;
  if (probe.kind === "frame") {
    usingStream = true;
    cursor = probe.cursor;
    initialFrame = probe;
    const size = getSize();
    const resized = await resizeTerminal(controlPath, size.cols, size.rows);
    if (!resized.ok) {
      if (await jobHasExited()) {
        return {
          success: true,
          message: `Job ${jobId} has exited.`,
          data: { jobId, pid, statusCode: 200 },
        };
      }
      return {
        success: false,
        message: resized.message ?? "PTY resize failed",
        data: { statusCode: resized.statusCode },
      };
    }
  }

  try {
    stdin.setRawMode?.(true);
    stdin.resume?.();
  } catch (e) {
    try { stdin.setRawMode?.(false); } catch {}
    return {
      success: false,
      message: `Could not enter raw mode: ${String(e)}`,
      data: { statusCode: 500 },
    };
  }

  return await new Promise<AttachResult>((resolve) => {
    let settled = false;
    let restored = false;
    let timer: unknown;
    let queue: Promise<void> = Promise.resolve();
    let dataHandler: ((chunk: unknown) => void) | undefined;
    let endHandler: (() => void) | undefined;
    let sigintHandler: (() => void) | undefined;
    let sigtermHandler: (() => void) | undefined;
    let winchHandler: (() => void) | undefined;
    let lastDetachTap: number | undefined;
    let subscription: JobStreamSubscription | undefined;
    let subscribing = false;

    function stopPolling() {
      if (timer === undefined) return;
      try { clearIntervalFn(timer); } catch {}
      timer = undefined;
    }

    function startPolling() {
      if (timer !== undefined) return;
      timer = setIntervalFn(() => { enqueue(refresh); }, deps?.pollMs ?? ATTACH_POLL_MS);
    }

    function restore() {
      if (restored) return;
      restored = true;
      stopPolling();
      subscription?.close();
      subscription = undefined;
      if (dataHandler) stdin.off("data", dataHandler);
      if (endHandler) stdin.off("end", endHandler);
      if (sigintHandler) signals.off("SIGINT", sigintHandler);
      if (sigtermHandler) signals.off("SIGTERM", sigtermHandler);
      if (winchHandler) signals.off("SIGWINCH", winchHandler);
      try { stdin.setRawMode?.(false); } catch {}
      try { stdin.pause?.(); } catch {}
    }

    function done(result: AttachResult) {
      if (settled) return;
      settled = true;
      restore();
      resolve(result);
    }

    function fail(message: string, statusCode: number) {
      done({ success: false, message, data: { statusCode } });
    }

    function detached(message: string) {
      done({ success: true, message, data: { jobId, pid, statusCode: 200 } });
    }

    async function failUnlessExited(message: string, statusCode: number) {
      if (await jobHasExited()) detached(`Job ${jobId} has exited.`);
      else fail(message, statusCode);
    }

    function enqueue(task: () => Promise<void>) {
      queue = queue.then(task).catch((e) => {
        fail(
          `PTY attach failed: ${e instanceof Error ? e.message : String(e)}`,
          e instanceof ControlTransportError ? e.statusCode : 500,
        );
      });
    }

    function writeFrame(frame: JobStreamFrame) {
      try {
        if (frame.reset) writeOutput(PTY_STREAM_RESET_FRAME);
        if (frame.data.length > 0) writeOutput(frame.data);
        cursor = frame.cursor;
      } catch (e) {
        fail(`Could not write PTY stream: ${String(e)}`, 500);
      }
    }

    async function refreshSnapshot() {
      const screen = await (deps?.readScreen ?? readJobScreen)(controlPath);
      if (settled) return;
      if (screen === null) {
        try {
          const current = await findControlTarget(jobId, deps?.listJobs);
          if (!current || !current.approvable) detached(`Job ${jobId} has exited.`);
          else fail("PTY screen unavailable", 504);
        } catch (e) {
          fail(`PTY screen unavailable: ${String(e)}`, 500);
        }
        return;
      }
      try {
        render(screen);
      } catch (e) {
        fail(`Could not render job screen: ${String(e)}`, 500);
      }
    }

    async function refresh() {
      if (settled || usingStream) return;
      await refreshSnapshot();
    }

    function handleStreamEvent(event: JobStreamEvent) {
      if (settled) return;
      if (event.kind === "frame") {
        writeFrame(event.frame);
        return;
      }
      if (event.kind === "unsupported") {
        usingStream = false;
        subscription?.close();
        subscription = undefined;
        startPolling();
        enqueue(refresh);
        return;
      }
      const message = event.kind === "close" ? "PTY stream subscription closed" : event.message;
      const statusCode = event.kind === "close" ? 500 : event.statusCode;
      enqueue(() => failUnlessExited(message, statusCode));
    }

    function startSubscription(fromCursor: number) {
      if (settled || !usingStream || subscribing || subscription) return;
      subscribing = true;
      try {
        const handle = subscribeStream(controlPath, fromCursor, handleStreamEvent);
        if (settled || !usingStream) handle.close();
        else subscription = handle;
      } catch (e) {
        enqueue(() => failUnlessExited(`PTY subscribe failed: ${String(e)}`, 500));
      } finally {
        subscribing = false;
      }
    }

    function queueInput(data: Uint8Array) {
      if (settled || data.length === 0) return;
      enqueue(async () => {
        if (settled) return;
        const ok = await (deps?.sendInput ?? sendJobInput)(controlPath, Buffer.from(data).toString("utf8"));
        if (!ok) {
          fail("job did not accept input", 500);
          return;
        }
        if (!usingStream) await refresh();
      });
    }

    dataHandler = (chunk: unknown) => {
      if (settled) return;
      const bytes =
        typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk as Uint8Array);
      for (let i = 0; i < bytes.length; i++) {
        if (bytes[i] !== DETACH_KEY) continue;
        const tap = now();
        if (lastDetachTap !== undefined && tap - lastDetachTap <= DETACH_WINDOW_MS) {
          if (i > 0) queueInput(bytes.subarray(0, i));
          enqueue(async () => { detached(`Detached from job ${jobId}.`); });
          return;
        }
        lastDetachTap = tap;
      }
      queueInput(bytes);
    };
    endHandler = () => { enqueue(async () => detached("Input closed; detached.")); };
    sigintHandler = () => { enqueue(async () => detached("Detached on SIGINT.")); };
    sigtermHandler = () => { enqueue(async () => detached("Detached on SIGTERM.")); };
    winchHandler = () => {
      enqueue(async () => {
        if (settled || !usingStream) return;
        const size = getSize();
        const result = await resizeTerminal(controlPath, size.cols, size.rows);
        if (!result.ok) fail(result.message ?? "PTY resize failed", result.statusCode);
      });
    };

    stdin.on("data", dataHandler);
    stdin.on("end", endHandler);
    signals.on("SIGINT", sigintHandler);
    signals.on("SIGTERM", sigtermHandler);
    signals.on("SIGWINCH", winchHandler);
    if (initialFrame) {
      writeFrame(initialFrame);
      startSubscription(cursor);
    } else {
      startPolling();
      enqueue(refresh);
    }
  });
}

async function projectPs(args: ProjectPsArgs, deps?: ProjectPsDeps) {
  if (args.stop && args.attach) {
    return {
      success: false,
      message: "--attach and --stop cannot be combined",
      data: { statusCode: 400 },
    };
  }
  if (args.attach) {
    return attachJob(String(args.target ?? "").trim(), deps);
  }
  if (args.stop) {
    const jobId = String(args.target ?? "").trim();
    if (!jobId) {
      return { success: false, message: "jobId required for --stop", data: { statusCode: 400 } };
    }
    const result = await stopJob(jobId, deps);
    if (!result.ok) {
      const statusCode = result.reason === "not-found" ? 404 : result.reason === "exited" ? 409 : 500;
      return { success: false, message: result.message, data: { statusCode } };
    }
    return {
      success: true,
      message: `Stopped job ${result.jobId} (pid ${result.pid}).`,
      data: { jobId: result.jobId, pid: result.pid, statusCode: 200 },
    };
  }

  const jobs = await (deps?.listJobs ?? listJobs)();
  const lines = jobs.map(
    (j) => `${j.jobId}\t${j.pid}\t${j.status}\t${j.cwd ?? ""}\t${j.log ?? ""}`,
  );
  const message = jobs.length ? lines.join("\n") : "No background jobs.";
  return { success: true, message, data: jobs };
}

export const projectPsCommand: CLICommand<ProjectPsDeps, ProjectPsArgs, any> = {
  name: "project-ps",
  aliases: ["project-ps"],
  description: "List background PTY jobs, attach to one with <jobId> --attach, or stop one with --stop",
  inputSchema: ProjectPsArgsSchema,
  positionalKeys: ["target"],
  execute: (args) => projectPs(args),
  create: (deps) => (args) => projectPs(args, deps),
  examples: [
    "use-code-cli project-ps",
    "use-code-cli project-ps pty-1-12345 --attach",
    "use-code-cli project-ps pty-1-12345 --stop",
  ],
};
