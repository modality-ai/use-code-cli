import { SSE_MAX_STREAM_MS, SSE_ROTATE_COMMENT } from "../../../../../config/constants";
import {
  getControlTarget,
  subscribeJobStream,
  type JobStreamSubscription,
} from "../../../../../lib/pty";

/** Same headers as lib/sse.ts: live output must never be cached. */
const SSE_HEADERS: Record<string, string> = {
  "Content-Type": "text/event-stream",
  "Cache-Control": "no-cache",
  "Connection": "keep-alive",
};

/** Comment-only keepalive; SSE comments never reach the client's data parser. */
const HEARTBEAT_MS = 15_000;

export interface StreamDeps {
  getControlTarget: typeof getControlTarget;
  subscribeJobStream: typeof subscribeJobStream;
}

const defaultDeps: StreamDeps = { getControlTarget, subscribeJobStream };

function errorResponse(message: string, status: number): Response {
  return Response.json({ success: false, error: message }, { status });
}

/**
 * A cursor is a plain decimal integer; absent means "from the beginning".
 * Number() alone would also accept " 7 ", "0x10" and "1e3".
 */
function parseCursor(raw: string | null): number | null {
  if (raw === null || raw === "") return 0;
  if (!/^\d+$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
}

/**
 * GET /my/api/pty/stream?jobId&cursor — live PTY output over SSE.
 *
 * Each control-socket frame is forwarded as `event: frame` with the base64
 * payload, its cursor and the reset flag. A stale cursor yields a reset frame
 * from the job side, so reconnects are self-healing without route state.
 */
export async function streamJob(
  request: Request,
  deps: StreamDeps = defaultDeps,
): Promise<Response> {
  const url = new URL(request.url);
  const jobId = String(url.searchParams.get("jobId") ?? "").trim();
  if (!jobId) return errorResponse("missing jobId", 400);
  const cursor = parseCursor(url.searchParams.get("cursor"));
  if (cursor === null) {
    return errorResponse("cursor must be a non-negative integer", 400);
  }

  // Resolves both a job owned by this process and a persisted one owned by
  // another; a job without a control socket cannot stream.
  const target = await deps.getControlTarget(jobId);
  if (!target) return errorResponse(`No PTY job ${jobId}`, 404);

  const enc = new TextEncoder();
  let closed = false;
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  let lifetime: ReturnType<typeof setTimeout> | null = null;
  let subscription: JobStreamSubscription | null = null;
  let closeStream: (() => void) | null = null;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (heartbeat) clearInterval(heartbeat);
    if (lifetime) clearTimeout(lifetime);
    request.signal.removeEventListener("abort", cleanup);
    try {
      subscription?.close();
    } catch {}
    try {
      closeStream?.();
    } catch {}
  };

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      closeStream = () => controller.close();

      const send = (chunk: string) => {
        if (closed) return;
        try {
          controller.enqueue(enc.encode(chunk));
        } catch {
          cleanup();
        }
      };
      const emit = (name: string, payload: unknown) =>
        send(`event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`);

      // An already-aborted request must never open a subscription.
      if (request.signal.aborted) {
        cleanup();
        return;
      }
      request.signal.addEventListener("abort", cleanup, { once: true });

      // The job socket only pushes on output, so a silent job would look
      // dead to a tunnel/proxy; the comment keeps the connection warm.
      heartbeat = setInterval(() => send(": heartbeat\n\n"), HEARTBEAT_MS);

      // Same bound as lib/sse.ts (see SSE_MAX_STREAM_MS): a tunnel can strand
      // this stream after the reader left, with nothing but heartbeats to
      // show for it. The rotate comment tells the client to reconnect at once
      // and its cursor makes the hand-off invisible.
      lifetime = setTimeout(() => {
        if (closed) return;
        send(`${SSE_ROTATE_COMMENT}\n\n`);
        cleanup();
      }, SSE_MAX_STREAM_MS);
      lifetime.unref?.();

      // A throw from subscribe would otherwise skip cleanup and leave the
      // heartbeat interval running for a stream that will never carry data.
      try {
        subscription = deps.subscribeJobStream(target.controlPath, cursor, (event) => {
          if (closed) return;
          if (event.kind === "frame") {
            emit("frame", {
              cursor: event.frame.cursor,
              data: Buffer.from(event.frame.data).toString("base64"),
              reset: event.frame.reset,
            });
            return;
          }
          if (event.kind === "close") {
            cleanup();
            return;
          }
          if (event.kind === "unsupported") {
            emit("error", { error: "PTY stream unsupported", statusCode: 501 });
          } else {
            emit("error", { error: event.message, statusCode: event.statusCode });
          }
          cleanup();
        });
      } catch (e) {
        emit("error", { error: e instanceof Error ? e.message : String(e), statusCode: 500 });
        cleanup();
        return;
      }
      // A terminal event can arrive during subscribe (before the handle is
      // stored), so cleanup may have already run with nothing to close. Close
      // it here instead of leaking the socket.
      if (closed) {
        try {
          subscription.close();
        } catch {}
      }
    },
    cancel() {
      cleanup();
    },
  });

  return new Response(stream, { headers: SSE_HEADERS });
}

export async function GET(request: Request): Promise<Response> {
  return streamJob(request);
}

/** POST alias: browsers cannot use EventSource through the tunnel (see api/session/events). */
export async function POST(request: Request): Promise<Response> {
  return streamJob(request);
}
