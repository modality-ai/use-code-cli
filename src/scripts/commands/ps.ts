import { z } from "zod";
import { isJsonMode, optionalValueFlag, renderTable, type CLICommand } from "modality-cli-kit";
import { filterByProject } from "../../lib/filterProject";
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
import { findPtyLaunchForSession } from "../../lib/pty-session";

const PsArgsSchema = z.object({
  target: z
    .string()
    .min(1)
    .optional()
    .describe("Job id to stop; job id or session name/sessionId/pid to attach"),
  stop: z
    .boolean()
    .optional()
    .default(false)
    .describe("Stop the job matching <jobId> with SIGTERM, escalating to SIGKILL if needed"),
  attach: z
    .boolean()
    .optional()
    .default(false)
    .describe("Attach to <jobId>, or to the pty job a session name runs in, with ANSI-preserving output; detach with double Ctrl-]"),
  all: z.boolean().optional().default(false).describe("Include exited jobs"),
  "filter-project": optionalValueFlag(process.cwd())
    .describe("List only jobs whose working folder matches any of these comma-separated keywords (case-insensitive); jobs with no recorded folder are left out. Passed bare, defaults to the current working directory. List mode only."),
});

type PsArgs = z.infer<typeof PsArgsSchema>;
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
  findPtyLaunchForSession?: typeof findPtyLaunchForSession;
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

interface PsDeps extends StopJobDeps, AttachDeps {
  renderTable?: typeof renderTable;
  isJsonMode?: () => boolean;
}

type AttachResult = {
  success: boolean;
  message: string;
  data: { jobId?: string; pid?: number; statusCode: number };
};

/** Matches the ids pty.ts issues (`pty-<seq>-<pid>`); such a target is never a session handle. */
const JOB_ID_PATTERN = /^pty-\d+-\d+$/;

/** The pty job a session handle (name, sessionId or pid) runs in, or why there is none. */
async function sessionJobId(handle: string, deps?: AttachDeps): Promise<{ jobId: string } | { error: string }> {
  try {
    const found = await (deps?.findPtyLaunchForSession ?? findPtyLaunchForSession)(handle);
    if ("error" in found) return found;
    if (found.pty?.jobId) return { jobId: found.pty.jobId };
    return { error: `Session ${handle} is not running in a pty job.` };
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
}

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
  let target = await findControlTarget(jobId, deps?.listJobs);
  if (!target && !JOB_ID_PATTERN.test(jobId)) {
    const session = await sessionJobId(jobId, deps);
    if ("error" in session) {
      return { success: false, message: session.error, data: { statusCode: 404 } };
    }
    jobId = session.jobId;
    target = await findControlTarget(jobId, deps?.listJobs);
  }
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

function psStatus(status: string): string {
  if (status === "running") return "R";
  if (status === "exited") return "Z";
  return status ? status.slice(0, 1).toUpperCase() : "?";
}

function formatElapsed(startedAt: number, finishedAt: number | undefined, now: number): string {
  const end = typeof finishedAt === "number" ? finishedAt : now;
  const totalSeconds = Math.max(0, Math.floor((end - startedAt) / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const hh = String(hours).padStart(2, "0");
  const mm = String(minutes).padStart(2, "0");
  const ss = String(seconds).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

// Jobs from before the pty-host migration have no owner field but were owned
// by the web server process.
function psOwnerLabel(job: { owner?: string; controlPath?: string }): string {
  if (job.owner === "cli") return "cli";
  if (job.owner === "server") return "server";
  return job.controlPath ? "cli" : "server (legacy)";
}

function psCommandLabel(job: { command?: string; log?: string }): string {
  if (typeof job.command === "string" && job.command.trim()) return job.command;
  if (typeof job.log === "string" && job.log.trim()) return job.log;
  return "(no command)";
}

function formatTimestamp(value: number | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "-";
  const d = new Date(value);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

type PsJobDetail = {
  pid?: number;
  jobId?: string;
  status?: string;
  live?: boolean;
  approvable?: boolean;
  startedAt?: number;
  finishedAt?: number;
  exitCode?: number | null;
  cwd?: string;
  command?: string;
  log?: string;
  controlPath?: string;
  owner?: string;
  [key: string]: unknown;
};

function formatPsDetail(job: PsJobDetail, now = Date.now()): { message: string; data: Record<string, unknown> } {
  const startedAt = typeof job.startedAt === "number" ? job.startedAt : undefined;
  const finishedAt = typeof job.finishedAt === "number" ? job.finishedAt : undefined;
  const state = psStatus(String(job.status ?? ""));
  const elapsed = formatElapsed(startedAt ?? now, finishedAt, now);
  const fields: Array<[string, string]> = [
    ["JOB", job.jobId ?? "-"],
    ["PID", job.pid !== undefined ? String(job.pid) : "-"],
    ["STATE", state],
    ["STATUS", typeof job.status === "string" && job.status ? job.status : "-"],
    ["STARTED", formatTimestamp(startedAt)],
    ["ELAPSED", elapsed],
    ["EXIT", typeof job.exitCode === "number" ? String(job.exitCode) : "-"],
    ["CWD", typeof job.cwd === "string" && job.cwd ? job.cwd : "-"],
    ["COMMAND", psCommandLabel(job)],
    ["LOG", typeof job.log === "string" && job.log ? job.log : "-"],
    ["CONTROL", typeof job.controlPath === "string" && job.controlPath ? job.controlPath : "-"],
    ["OWNER", psOwnerLabel(job)],
  ];
  const labelWidth = Math.max(...fields.map(([label]) => label.length));
  const message = fields.map(([label, value]) => `${label.padEnd(labelWidth)}  ${value}`).join("\n");
  return {
    message,
    data: {
      ...job,
      state,
      elapsed,
    },
  };
}

async function runPs(args: PsArgs, deps?: PsDeps) {
  // Rejected, not ignored: a filter that silently does nothing would look like it applied.
  if (args["filter-project"] !== undefined && (args.stop || args.attach || String(args.target ?? "").trim())) {
    return {
      success: false,
      message: "--filter-project only filters the job list; it cannot be combined with <jobId>, --attach or --stop",
      data: { statusCode: 400 },
    };
  }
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
  const target = String(args.target ?? "").trim();
  if (target) {
    const job = jobs.find((j) => j?.jobId === target);
    if (!job) {
      return { success: false, message: `Unknown job: ${target}`, data: { statusCode: 404 } };
    }
    const detail = formatPsDetail(job as PsJobDetail);
    return { success: true, message: detail.message, data: detail.data };
  }

  const selected = args.all ? jobs : jobs.filter((job) => job.status === "running");
  const listed = filterByProject(selected, (job) => [job.cwd], args["filter-project"]);
  if (!(deps?.isJsonMode ?? isJsonMode)()) {
    const now = Date.now();
    (deps?.renderTable ?? renderTable)(
      ["PID", "JOB", "STAT", "ELAPSED", "COMMAND"],
      listed.map((job) => [
        String(job.pid),
        job.jobId,
        psStatus(job.status),
        formatElapsed(typeof job.startedAt === "number" ? job.startedAt : now, job.finishedAt, now),
        psCommandLabel(job),
      ]),
      { align: ["right", "left", "left", "left", "left"] },
    );
  }
  return { success: true, data: listed };
}

export const psCommand: CLICommand<PsDeps, PsArgs, any> = {
  name: "ps",
  aliases: ["project-ps", "project ps"],
  description: "List running background PTY jobs (global), show detail for <jobId>, attach with <jobId|session> --attach, or stop with --stop; use --all to include exited jobs and --filter-project to list only jobs from matching project folders",
  inputSchema: PsArgsSchema,
  positionalKeys: ["target"],
  execute: (args) => runPs(args),
  create: (deps) => (args) => runPs(args, deps),
  examples: [
    "use-code-cli ps",
    "use-code-cli ps --all",
    "use-code-cli ps --filter-project use-code-cli",
    "use-code-cli ps --all --filter-project  # bare: the current folder",
    "use-code-cli ps pty-1-12345",
    "use-code-cli ps pty-1-12345 --attach",
    "use-code-cli ps --attach my-session",
    "use-code-cli ps pty-1-12345 --stop",
    "use-code-cli project-ps  # deprecated alias",
  ],
};

