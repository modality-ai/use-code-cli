import {
  getControlTarget,
  MAX_TERMINAL_DIM,
  MIN_TERMINAL_DIM,
  resizeJobTerminal,
} from "../../../../../lib/pty";

export interface ResizeDeps {
  getControlTarget: typeof getControlTarget;
  resizeJobTerminal: typeof resizeJobTerminal;
}

const defaultDeps: ResizeDeps = { getControlTarget, resizeJobTerminal };

function errorResponse(message: string, status: number): Response {
  return Response.json({ success: false, error: message }, { status });
}

/**
 * A dimension must reach the PTY as a whole column/row count. Validated here so
 * the error names the offending field; resizeJobTerminal re-checks the range.
 */
function parseDimension(raw: unknown, field: string): number | string {
  if (raw === undefined || raw === null || raw === "") return `missing ${field}`;
  if (typeof raw !== "number" || !Number.isInteger(raw)) {
    return `${field} must be an integer`;
  }
  if (raw < MIN_TERMINAL_DIM || raw > MAX_TERMINAL_DIM) {
    return `${field} must be between ${MIN_TERMINAL_DIM} and ${MAX_TERMINAL_DIM}`;
  }
  return raw;
}

/**
 * The shared readJsonBody maps a parse failure to {}, which would surface here
 * as "missing jobId"; a broken client should be told its body is the problem.
 */
async function readResizeBody(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const body: unknown = await request.json();
    return body && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * POST /my/api/pty/resize — {jobId, cols, rows}.
 *
 * Resolves the job the same way the stream route does, so a job owned by this
 * process and one owned by a detached host both resize over their control
 * socket. A job with no control socket is a 404, not a transport failure.
 */
export async function resizeJob(
  request: Request,
  deps: ResizeDeps = defaultDeps,
): Promise<Response> {
  const body = await readResizeBody(request);
  if (!body) return errorResponse("request body must be a JSON object", 400);
  const jobId = String(body.jobId ?? "").trim();
  if (!jobId) return errorResponse("missing jobId", 400);

  const cols = parseDimension(body.cols, "cols");
  if (typeof cols === "string") return errorResponse(cols, 400);
  const rows = parseDimension(body.rows, "rows");
  if (typeof rows === "string") return errorResponse(rows, 400);

  const target = await deps.getControlTarget(jobId);
  if (!target) return errorResponse(`No PTY job ${jobId}`, 404);

  const result = await deps.resizeJobTerminal(target.controlPath, cols, rows);
  if (!result.ok) {
    return errorResponse(result.message ?? "PTY resize failed", result.statusCode);
  }
  return Response.json({ success: true, jobId, cols, rows }, { status: 200 });
}

export async function POST(request: Request): Promise<Response> {
  return resizeJob(request);
}
