import { aiTool } from "../../../../../../scripts/index";
import { readJsonBody } from "../../../../../../lib/web/request";
import { projectRunErrorStatus } from "../../../../../../lib/project-run";
import { PTY_STREAM_SENTINEL } from "../../../../../../lib/pty-stream";

function commandErrorResponse(message: string, statusCode?: number): Response {
  return Response.json(
    { success: false, error: message },
    { status: statusCode ?? projectRunErrorStatus(message) },
  );
}

// Prefix one sentinel chunk so Bun.serve flushes the header block (and
// X-Job-Id) immediately, even when the command is silent for seconds. The
// client strips the byte from the raw stream.
function withHeaderFlush(
  stream: ReadableStream<Uint8Array>,
): ReadableStream<Uint8Array> {
  const reader = stream.getReader();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array([PTY_STREAM_SENTINEL]));
    },
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      } catch (err) {
        controller.error(err);
        void reader.cancel(err).catch(() => {});
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}

export async function POST(request: Request): Promise<Response> {
  const body = await readJsonBody(request);
  const name = String(body?.name || "").trim();
  const command = String(body?.command || "").trim();
  const background = Boolean(body?.background);
  if (!name) return Response.json({ success: false, error: "missing name" }, { status: 400 });
  if (!command) return Response.json({ success: false, error: "missing command" }, { status: 400 });

  if (background) {
    // The job must outlive this server process: a detached pty-host owns the
    // PTY (detachOwner "cli"), not an in-process spawnPty. watchScreen is
    // plumbed to the host so an early exit still has a final frame.
    const result = (await aiTool.execute({
      command: "project-run",
      project: name,
      cmd: command,
      detach: true,
      detachOwner: "cli",
      watchScreen: true,
    })) as {
      success?: boolean;
      message?: string;
      data?: { cwd?: string; jobId?: string; pid?: number; log?: string; statusCode?: number };
    };

    if (!result?.success) {
      return commandErrorResponse(String(result?.message || "command failed"), result?.data?.statusCode);
    }

    const data = result.data || {};
    return Response.json({
      success: true,
      background: true,
      cwd: data.cwd,
      jobId: data.jobId,
      pid: data.pid,
      log: data.log,
    });
  }

  const result = (await aiTool.execute({
    command: "project-run-stream",
    project: name,
    cmd: command,
    detach: false,
    watchScreen: true,
  })) as {
    success?: boolean;
    message?: string;
    data?: { cwd?: string; jobId?: string; pid?: number; stream?: ReadableStream<Uint8Array>; statusCode?: number };
  };

  if (!result?.success) {
    return commandErrorResponse(String(result?.message || "command failed"), result?.data?.statusCode);
  }

  const cwd = result.data?.cwd || "";
  const jobId = result.data?.jobId || "";
  const stream = result.data?.stream;
  if (!stream) {
    return Response.json({ success: false, error: "no stream" }, { status: 500 });
  }

  return new Response(withHeaderFlush(stream), {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-cache",
      "X-Cwd": encodeURIComponent(cwd),
      "X-Job-Id": jobId,
    },
  });
}
