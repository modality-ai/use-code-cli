import {
  getSession,
  clearStaleTunnelUrl,
  getTunnelStatus,
  getLocalProjectUrl,
  tunnelUnavailableReason,
  recoverPersistedUrl,
  startTunnel,
  stopTunnel,
  checkCloudflared,
  readPersistedState,
  type TunnelDeps,
} from "../../../../lib/tunnel";
import { redactSecrets } from "../../../../lib/tunnel-redact";
import {
  deriveTunnelName,
  resolveCredentialsDir,
  resolveTunnelMode,
  tunnelConfigPath,
  validateTunnelHostname,
} from "../../../../lib/tunnel-named";
import { userNamedTunnelHost } from "../../../../lib/stores/user-config-store";

/** Mask tokens/credentials in every string of a JSON response. */
function redactPayload(value: unknown): unknown {
  if (typeof value === "string") return redactSecrets(value);
  if (Array.isArray(value)) return value.map(redactPayload);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, redactPayload(entry)]),
    );
  }
  return value;
}

function json(payload: unknown, init?: ResponseInit): Response {
  return Response.json(redactPayload(payload) as any, init);
}

function localPort(): number | null {
  try {
    const port = Number.parseInt(new URL(getLocalProjectUrl()).port, 10);
    return Number.isFinite(port) ? port : null;
  } catch {
    return null;
  }
}

/** Non-secret named-mode fields shared by GET and named POST responses. */
function namedStatusFields() {
  const mode = resolveTunnelMode();
  const namedMode = mode.mode === "named" ? mode : null;
  const port = localPort();
  const persisted = readPersistedState();
  // A persisted tunnel id only belongs to the hostname it was created for;
  // after a config change it must not read as this tunnel's id.
  const persistedMatchesHost =
    namedMode !== null && persisted?.url === `https://${namedMode.hostname}`;
  return {
    mode: mode.mode,
    hostname: namedMode?.hostname ?? null,
    tunnelName: namedMode ? deriveTunnelName(namedMode.hostname) : null,
    tunnelId: persistedMatchesHost ? (persisted?.tunnelId ?? null) : null,
    // INFO: Only whether cert.pem is there; its content is never returned.
    hasCert: resolveCredentialsDir().certReadable,
    // INFO: True from `config set` on, while `mode` changes only when the server restarts.
    isHostSaved: validateTunnelHostname(userNamedTunnelHost() ?? "").ok,
    savedHostname: userNamedTunnelHost() ?? null,
    configPath: namedMode && port !== null ? tunnelConfigPath(port) : null,
    tunnelAlive: getTunnelStatus().isTunnelAlive,
  };
}

export async function GET(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const streamId = url.searchParams.get("stream");
  if (streamId) {
    const s = getSession(streamId);
    if (!s) return new Response("session not found", { status: 404 });
    const enc = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        for (const c of s.output) controller.enqueue(enc.encode(redactSecrets(c)));
        if (s.done) {
          controller.enqueue(enc.encode(`\n[process exited with code ${s.exitCode}]\n`));
          controller.close();
          return;
        }
        const listener = (chunk: string) => {
          try { controller.enqueue(enc.encode(redactSecrets(chunk))); } catch {}
        };
        s.listeners.add(listener);
        const interval = setInterval(() => {
          if (s.done) {
            clearInterval(interval);
            s.listeners.delete(listener);
            try { controller.close(); } catch {}
          }
        }, 200);
        request.signal.addEventListener("abort", () => {
          clearInterval(interval);
          s.listeners.delete(listener);
          try { controller.close(); } catch {}
        });
      },
    });
    return new Response(stream, {
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-cache",
        "X-Accel-Buffering": "no",
      },
    });
  }

  clearStaleTunnelUrl();
  const notice = await tunnelUnavailableReason();
  if (!notice) await recoverPersistedUrl();
  const status = getTunnelStatus();
  const cloud = await checkCloudflared();
  return json({
    success: cloud.success,
    version: cloud.version,
    url: status.tunnelUrl,
    autoReconnect: status.autoReconnectEnabled,
    lastAliveAt: status.lastAliveAt,
    tunnelError: status.tunnelError,
    error: cloud.error,
    notice,
    ...namedStatusFields(),
  });
}

export async function POST(request: Request, deps?: TunnelDeps): Promise<Response> {
  const unavailable = await tunnelUnavailableReason();
  if (unavailable) return json({ success: false, error: unavailable }, { status: 409 });
  try {
    // Reuse is the default. Explicit forceNew is available via query or JSON,
    // so existing no-body clients keep working unchanged.
    const params = new URL(request.url).searchParams;
    let forceNew = ["true", "1"].includes((params.get("forceNew") ?? "").toLowerCase());
    let body: any = null;
    try {
      const text = await request.text();
      if (text) {
        body = JSON.parse(text);
        if (body?.forceNew === true) forceNew = true;
      }
    } catch {}

    // REASON: The hostname never comes from the body; only the configured namedTunnelHost sets it.
    const wantsNamed = body?.mode === "named";
    if (wantsNamed) {
      const mode = resolveTunnelMode();
      if (mode.mode === "named-error") {
        return json({ success: false, error: mode.reason }, { status: 400 });
      }
      if (mode.mode === "quick") {
        return json(
          { success: false, error: "No tunnel hostname is configured. Run: use-code-cli config set namedTunnelHost <hostname>, then restart the server." },
          { status: 400 },
        );
      }
      clearStaleTunnelUrl();
      const status = getTunnelStatus();
      if (status.isTunnelAlive || status.tunnelUrl) {
        return json(
          {
            success: false,
            error: "A tunnel is already running. Unlink it first: DELETE /my/api/tunnel, then retry named mode.",
          },
          { status: 409 },
        );
      }
    }

    const res = await startTunnel(deps, { forceNew });
    if (!res) {
      const status = getTunnelStatus();
      return json(
        { success: false, error: status.tunnelError ?? "failed to spawn cloudflared" },
        { status: 500 },
      );
    }
    const { id } = res;
    const status = getTunnelStatus();
    const payload: Record<string, unknown> = {
      success: true,
      sessionId: id,
      projectUrl: getLocalProjectUrl(),
      url: res.url ?? status.tunnelUrl,
      reused: res.reused,
      tunnelError: status.tunnelError,
    };
    if (wantsNamed) Object.assign(payload, namedStatusFields());
    return json(payload);
  } catch (err) {
    // A mis-wired registration (getLocalProjectUrl throws) or a spawn failure
    // surfaces as a structured error, not an unhandled 500.
    return json({ success: false, error: (err as Error).message }, { status: 500 });
  }
}

export async function DELETE(request: Request, deps?: TunnelDeps): Promise<Response> {
  const unavailable = await tunnelUnavailableReason();
  if (unavailable) return json({ success: false, error: unavailable }, { status: 409 });
  await stopTunnel(deps);
  return json({ success: true });
}