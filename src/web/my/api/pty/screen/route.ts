import {
  getControlTarget,
  getFinalScreen,
  getJob,
  getScreenAsync,
  readJobScreen,
  type ControlTarget,
} from "../../../../../lib/pty";
import { readFinalScreenSidecar } from "../../../../../lib/pty-final-frame";

// Live frames must never be served stale by a browser or proxy.
const NO_STORE = { "Cache-Control": "no-store" };

function errorResponse(message: string, status: number): Response {
  return Response.json({ success: false, error: message }, { status, headers: NO_STORE });
}

function screenResponse(screen: string, live: boolean): Response {
  return Response.json({ success: true, screen, live }, { headers: NO_STORE });
}

export interface ScreenDeps {
  getJob: typeof getJob;
  getScreenAsync: typeof getScreenAsync;
  getFinalScreen: typeof getFinalScreen;
  getControlTarget: typeof getControlTarget;
  readJobScreen: typeof readJobScreen;
  readFinalScreenSidecar: typeof readFinalScreenSidecar;
}

const defaultDeps: ScreenDeps = {
  getJob,
  getScreenAsync,
  getFinalScreen,
  getControlTarget,
  readJobScreen,
  readFinalScreenSidecar,
};

/**
 * GET /my/api/pty/screen?jobId=<id> — last rendered frame.
 *
 * A job owned by this process reads the in-process registry; a job owned by a
 * detached pty-host is reached over its control socket. Exited jobs serve a
 * short-lived retained final frame (live:false), then the pty-host's final-frame
 * sidecar beside the log. A job with neither is a 404.
 */
export async function screenJob(
  request: Request,
  deps: ScreenDeps = defaultDeps,
): Promise<Response> {
  const url = new URL(request.url);
  const jobId = String(url.searchParams.get("jobId") ?? "").trim();
  if (!jobId) return errorResponse("missing jobId", 400);

  try {
    const job = deps.getJob(jobId);
    if (job) {
      // Bun leaves exitCode null when a signal kills the process, so both
      // fields decide whether this frame is final.
      const exited = job.proc.exitCode !== null || job.proc.signalCode != null;
      // Live jobs stay viewport-only (TUIs/alternate screen); an exited job
      // renders its whole page so the frame is not cut at 40 rows.
      const screen = await deps.getScreenAsync(jobId, undefined, { full: exited });
      if (screen !== null) return screenResponse(screen, !exited);
    }

    // Not owned by this process: ask the owner (pty-host) over its socket.
    let target: ControlTarget | undefined;
    try {
      target = await deps.getControlTarget(jobId);
    } catch {
      target = undefined;
    }
    if (target) {
      const screen = await deps.readJobScreen(target.controlPath);
      if (screen !== null) return screenResponse(screen, target.approvable);
    }

    const finalScreen = deps.getFinalScreen(jobId);
    if (finalScreen !== null) return screenResponse(finalScreen, false);

    // The owner has exited, so its in-memory frame is gone; the sidecar it
    // wrote beside the log is the only surviving copy.
    if (target?.logPath) {
      const sidecar = deps.readFinalScreenSidecar(target.logPath);
      if (sidecar !== null) return screenResponse(sidecar.screen, false);
    }

    return errorResponse(`No screen buffer for job ${jobId} (job missing or exited).`, 404);
  } catch (err) {
    console.error("pty screen read failed", err);
    return errorResponse("failed to read screen", 500);
  }
}

export async function GET(request: Request): Promise<Response> {
  return screenJob(request);
}
