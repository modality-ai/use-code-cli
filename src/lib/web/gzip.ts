import { constants, createGzip } from "node:zlib";

/** Only gzip is served by this app; Brotli variants are never selected. */
export function acceptsGzip(header: string | null | undefined): boolean {
  if (!header) return false;
  let explicitGzip = false;
  let wildcard = false;
  for (const part of header.split(",")) {
    const [token, ...params] = part.trim().split(";");
    const name = token?.trim().toLowerCase();
    if (name !== "gzip" && name !== "*") continue;
    const q = params.map((p) => p.trim()).find((p) => p.startsWith("q="));
    const weight = q ? Number(q.slice(2)) : 1;
    if (!Number.isFinite(weight) || weight <= 0) {
      // An explicit gzip;q=0 rejects gzip even when a wildcard follows.
      if (name === "gzip") return false;
      continue;
    }
    if (name === "gzip") explicitGzip = true;
    else wildcard = true;
  }
  return explicitGzip || wildcard;
}

export function requestAcceptsGzip(request: Request): boolean {
  return acceptsGzip(request.headers.get("accept-encoding"));
}

/** A text body with `contentType`, gzipped when the client accepts gzip. */
function textResponse(request: Request, text: string, contentType: string, init: ResponseInit): Response {
  const headers = new Headers(init.headers);
  headers.set("content-type", contentType);
  headers.append("vary", "accept-encoding");
  if (!requestAcceptsGzip(request)) return new Response(text, { ...init, headers });
  headers.set("content-encoding", "gzip");
  return new Response(Bun.gzipSync(text), { ...init, headers });
}

/**
 * Response.json, gzipped when the client accepts gzip. Session transcripts are
 * hundreds of KB of JSON and compress about 4x, which matters over the tunnel.
 */
export function jsonResponse(request: Request, body: unknown, init: ResponseInit = {}): Response {
  return textResponse(request, JSON.stringify(body), "application/json;charset=utf-8", init);
}

/**
 * An HTML page, gzipped when the client accepts gzip. The session page now
 * server-renders the newest transcript entries, and HTML compresses well.
 */
export function htmlResponse(request: Request, html: string, init: ResponseInit = {}): Response {
  return textResponse(request, html, "text/html; charset=UTF-8", init);
}

interface StreamSink {
  write(text: string): void;
  close(): void;
}

/**
 * A sink for a streaming response, gzip-compressed when `gzip` is set. Each
 * write ends with a sync flush, so every chunk (one SSE event) reaches the
 * client immediately instead of waiting for the compressor to fill a block;
 * the shared dictionary still lets later events compress against earlier ones.
 */
export function streamSink(controller: ReadableStreamDefaultController<Uint8Array>, gzip: boolean): StreamSink {
  const closeController = () => {
    try { controller.close(); } catch { /* already closed or cancelled */ }
  };
  if (!gzip) {
    const enc = new TextEncoder();
    return { write: (text) => controller.enqueue(enc.encode(text)), close: closeController };
  }
  const gz = createGzip();
  gz.on("data", (chunk: Buffer) => {
    try { controller.enqueue(new Uint8Array(chunk)); } catch { /* client went away */ }
  });
  gz.on("end", closeController);
  gz.on("error", closeController);
  return {
    write(text) {
      gz.write(text);
      gz.flush(constants.Z_SYNC_FLUSH);
    },
    close: () => gz.end(),
  };
}
