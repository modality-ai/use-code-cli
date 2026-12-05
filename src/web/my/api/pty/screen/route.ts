import { getFinalScreen, getJob, getScreenAsync } from "../../../../../lib/pty";

// Live frames must never be served stale by a browser or proxy.
const NO_STORE = { "Cache-Control": "no-store" };

function errorResponse(message: string, status: number): Response {
  return Response.json({ success: false, error: message }, { status, headers: NO_STORE });
}

function screenResponse(screen: string, live: boolean): Response {
  return Response.json({ success: true, screen, live }, { headers: NO_STORE });
}

/**
 * GET /my/api/pty/screen?jobId=<id> — last rendered frame. Live jobs read the
 * in-process registry; exited jobs serve a short-lived retained final frame
 * (live:false). A missing job with no retained frame is a 404.
 */
export async function GET(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const jobId = String(url.searchParams.get("jobId") ?? "").trim();
  if (!jobId) return errorResponse("missing jobId", 400);

  try {
    const job = getJob(jobId);
    if (job) {
      // Bun leaves exitCode null when a signal kills the process, so both
      // fields decide whether this frame is final.
      const exited = job.proc.exitCode !== null || job.proc.signalCode != null;
      // Live jobs stay viewport-only (TUIs/alternate screen); an exited job
      // renders its whole page so the frame is not cut at 40 rows.
      const screen = await getScreenAsync(jobId, undefined, { full: exited });
      if (screen !== null) return screenResponse(screen, !exited);
    }

    const finalScreen = getFinalScreen(jobId);
    if (finalScreen !== null) return screenResponse(finalScreen, false);

    return errorResponse(`No screen buffer for job ${jobId} (job missing or exited).`, 404);
  } catch (err) {
    console.error("pty screen read failed", err);
    return errorResponse("failed to read screen", 500);
  }
}
