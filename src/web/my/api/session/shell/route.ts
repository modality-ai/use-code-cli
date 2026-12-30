import { sseResponse } from "../../../../../lib/sse";
import type { ShellFollow } from "../../../../../lib/session-shells";
import type { ShellOutputMessage } from "../../../../../lib/shells";
import { aiTool } from "../../../../../scripts/index";
import { shellTarget } from "../shell-target";

/** How often the output is looked at: at most this many messages come. */
const POLL_MS = 250;

/**
 * SSE stream of one shell's output (ShellOutputMessage), from
 * `session <target> --shell-id <id> --follow`. The page names the shell by its
 * tool call only: which file that is, is found there. As in the events stream,
 * `?process=` follows a session over /clear.
 */
export async function GET(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const name = url.searchParams.get("name") || "";
  const id = url.searchParams.get("id") || "";
  if (!name || !id) return Response.json({ success: false, error: "missing name or id" }, { status: 400 });

  const target = await shellTarget(name, url.searchParams.get("process"));
  const result = target && ((await aiTool.execute({ command: "session", target, "shell-id": id, follow: true, json: true })) as { success?: boolean; data?: { follow?: ShellFollow } });
  const follow = result ? result.data?.follow : undefined;
  if (!follow) return Response.json({ success: false, error: "shell not found" }, { status: 404 });

  let busy = false;
  const messages: ShellOutputMessage[] = [];
  return sseResponse(request, {
    debounceMs: 0,
    pollIntervalMs: POLL_MS,
    payload: async () => {
      if (busy || follow.over) return;
      busy = true;
      try {
        messages.push(...(await follow.look()));
      } finally {
        busy = false;
      }
    },
    extra: () => messages.splice(0),
    done: () => !busy && follow.over && messages.length === 0,
    onClose: () => follow.close(),
  });
}

/** POST alias: the browser cannot use EventSource for a tunnel-safe stream. */
export async function POST(request: Request): Promise<Response> {
  return GET(request);
}
