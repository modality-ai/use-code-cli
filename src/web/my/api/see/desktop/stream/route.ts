import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SSE_MAX_STREAM_MS, SSE_ROTATE_COMMENT } from "../../../../../../config/constants";
import {
  captureDesktop,
  captureTarget,
  createChangeGate,
  desktopCaptureSupported,
  displayOrigin,
  GATE_SAMPLE,
  lumaGrid,
  MAIN_DISPLAY,
  MAIN_DISPLAY_ORIGIN,
  parseDisplay,
  parseRegion,
  readDisplayProfile,
  shrinkImage,
  type Point,
  type ProcessRunner,
  type Region,
} from "../../../../../../lib/desktop-capture";
import {
  measureScale,
  profilerScale,
  reconcileScale,
  screenRegion,
  type FrameGeometry,
  type PixelSize,
} from "../../../../../../lib/desktop-geometry";
import { imageSize } from "../../../../../../lib/image-size";
import { SSE_HEADERS } from "../../../../../../lib/sse";

/** One sample (capture + gate) per tick; a capture takes ~100 ms, so this is at most ~2 fps. */
const SAMPLE_INTERVAL_MS = 500;
/** Frames are sent as JPEG with this longest side: readable text, ~100-200 KB per changed frame. */
const FRAME_MAX_SIDE = 1280;
const FRAME_QUALITY = 70;

export interface DesktopStreamDeps {
  platform: () => string;
  /** A fresh private directory for this stream's temp files; removed on close. */
  makeTempDir: () => string;
  removeDir: (dir: string) => void;
  /** screencapture / sips; undefined uses the real binaries. */
  run?: ProcessRunner;
  readFile: (path: string) => Promise<Uint8Array>;
  /** Pixel size of a PNG, for the one scale probe per stream (lib/image-size). */
  readSize: (path: string) => PixelSize | undefined;
  now: () => number;
  intervalMs: number;
  /**
   * `system_profiler SPDisplaysDataType -json` stdout: a cross-check of the
   * probe's scale, never a substitute. Undefined skips it (tests).
   */
  displayProfile?: () => Promise<string | null>;
  /** Where a probe/profiler disagreement is recorded (console.warn in production). */
  warn?: (message: string) => void;
  /** Global origin of display N (CGDisplayBounds), or null when unknown. Only asked for with ?display=; undefined is unknown. */
  displayOrigin?: (display: number) => Promise<Point | null>;
}

const defaultDeps: DesktopStreamDeps = {
  platform: () => process.platform,
  makeTempDir: () => mkdtempSync(join(tmpdir(), "see-desktop-")),
  removeDir: (dir) => rmSync(dir, { recursive: true, force: true }),
  readFile: (path) => Bun.file(path).bytes(),
  readSize: (path) => imageSize(path),
  now: () => Date.now(),
  intervalMs: SAMPLE_INTERVAL_MS,
  displayProfile: readDisplayProfile,
  warn: (message) => console.warn(message),
  displayOrigin: (display) => displayOrigin(display),
};

function errorResponse(message: string, status: number): Response {
  return Response.json({ success: false, error: message }, { status });
}

type Sample =
  | { kind: "frame"; ts: number; data: string; geometry: FrameGeometry }
  | { kind: "heartbeat"; ts: number; geometry: FrameGeometry }
  | { kind: "skip" }
  | { kind: "error"; error: string };

/**
 * GET|POST /my/api/see/desktop/stream?region=x,y,w,h&display=N — the macOS desktop over SSE.
 *
 * ?display=N is one display (screencapture -D N, 1-based); without it, the
 * main display (1). A ?region= is relative to that display and is sent to -R
 * offset by the display's global origin. When another display's origin is
 * unknown, a region is a 400 and a whole-display stream skips the scale
 * probe, so its frames carry region: null and the client cannot select one -
 * capture and viewing keep working.
 *
 * Every SAMPLE_INTERVAL_MS the screen is captured and gated (lib/desktop-capture):
 * a sample that changed enough is sent as `event: frame` {seq, ts, mime, data
 * (base64 JPEG)}; after ~1 s without one, `event: heartbeat` {seq, ts} carries
 * the last frame's seq. A failed capture (e.g. no Screen Recording permission)
 * is one `event: error` and the end of the stream. The stream rotates like
 * every other SSE route here (SSE_MAX_STREAM_MS); the first sample after a
 * reconnect is always a frame, so a client never waits for a change to see
 * the screen.
 */
export async function streamDesktop(request: Request, deps: DesktopStreamDeps = defaultDeps): Promise<Response> {
  if (!desktopCaptureSupported(deps.platform())) {
    return errorResponse("Desktop capture needs macOS screencapture.", 501);
  }
  const params = new URL(request.url).searchParams;
  const rawRegion = params.get("region");
  let region: Region | undefined;
  if (rawRegion !== null) {
    region = parseRegion(rawRegion) ?? undefined;
    if (!region) return errorResponse("region must be x,y,w,h in whole points with a non-zero size", 400);
  }
  const rawDisplay = params.get("display");
  let display = MAIN_DISPLAY;
  if (rawDisplay !== null) {
    const parsed = parseDisplay(rawDisplay);
    if (parsed === null) return errorResponse("display must be a positive whole number (1 is the main display)", 400);
    display = parsed;
  }
  let origin: Point | null = MAIN_DISPLAY_ORIGIN;
  if (display !== MAIN_DISPLAY) origin = deps.displayOrigin ? await deps.displayOrigin(display).catch(() => null) : null;
  const target = captureTarget(region, display, origin);
  if (!target.success) return errorResponse(target.error, 400);

  const enc = new TextEncoder();
  const gate = createChangeGate();
  /** The last frame's geometry: a heartbeat repeats it, so a client keeps its mapping. */
  let lastGeometry: FrameGeometry = { region: region ?? null, pixels: null };
  let closed = false;
  let seq = 0;
  let dir: string | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lifetime: ReturnType<typeof setTimeout> | null = null;
  let closeStream: (() => void) | null = null;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (timer) clearTimeout(timer);
    if (lifetime) clearTimeout(lifetime);
    request.signal.removeEventListener("abort", cleanup);
    // A sample in flight may still write into dir; its writes fail harmlessly once it is gone.
    if (dir) {
      try { deps.removeDir(dir); } catch { /* already gone */ }
    }
    try { closeStream?.(); } catch { /* already closed */ }
  };

  /**
   * Capture -> gate -> (only for a frame) JPEG.
   *
   * `scale` is the measured backing scale (one probe per stream): the PNG's
   * pixels divided by it give the captured region in points. Without a scale
   * the region is honestly null - a client must not guess one.
   */
  const sample = async (workDir: string, scale: number | null): Promise<Sample> => {
    const png = join(workDir, "screen.png");
    const shot = await captureDesktop(png, target.region, deps.run, target.display);
    if (!shot.success) return { kind: "error", error: shot.error };
    const pngSize = deps.readSize(png);
    const points = region ?? (scale !== null && pngSize ? screenRegion(pngSize, scale) : null);
    const bmp = join(workDir, "gate.bmp");
    const small = await shrinkImage(png, bmp, { format: "bmp", size: GATE_SAMPLE }, deps.run);
    if (!small.success) return { kind: "error", error: small.error };
    const grid = lumaGrid(await deps.readFile(bmp));
    if (!grid) return { kind: "error", error: "sips wrote a BMP this gate cannot read" };
    const ts = deps.now();
    const verdict = gate(grid, ts);
    if (verdict === "skip") return { kind: "skip" };
    if (verdict === "heartbeat") return { kind: "heartbeat", ts, geometry: lastGeometry };
    const jpeg = join(workDir, "frame.jpeg");
    const encoded = await shrinkImage(png, jpeg, { format: "jpeg", quality: FRAME_QUALITY, maxSide: FRAME_MAX_SIDE }, deps.run);
    if (!encoded.success) return { kind: "error", error: encoded.error };
    const jpegSize = deps.readSize(jpeg);
    lastGeometry = {
      region: points,
      pixels: jpegSize ? { w: jpegSize.width, h: jpegSize.height } : null,
    };
    return { kind: "frame", ts, data: Buffer.from(await deps.readFile(jpeg)).toString("base64"), geometry: lastGeometry };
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
      const emit = (name: string, payload: unknown) => send(`event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`);

      // An already-aborted request must never start capturing.
      if (request.signal.aborted) {
        cleanup();
        return;
      }
      request.signal.addEventListener("abort", cleanup, { once: true });
      try {
        dir = deps.makeTempDir();
      } catch (e) {
        emit("error", { error: `Cannot create a temp directory: ${e instanceof Error ? e.message : String(e)}` });
        cleanup();
        return;
      }
      const workDir = dir;

      lifetime = setTimeout(() => {
        if (closed) return;
        send(`${SSE_ROTATE_COMMENT}\n\n`);
        cleanup();
      }, SSE_MAX_STREAM_MS);
      lifetime.unref?.();

      // Single flight: the next tick is scheduled only after this one finished.
      const tick = async (scale: number | null) => {
        timer = null;
        let result: Sample;
        try {
          result = await sample(workDir, scale);
        } catch (e) {
          result = { kind: "error", error: e instanceof Error ? e.message : String(e) };
        }
        if (closed) return;
        switch (result.kind) {
          case "frame":
            seq++;
            emit("frame", { seq, ts: result.ts, mime: "image/jpeg", data: result.data, ...result.geometry });
            break;
          case "heartbeat":
            emit("heartbeat", { seq, ts: result.ts, ...result.geometry });
            break;
          case "error":
            emit("error", { error: result.error });
            cleanup();
            return;
          case "skip":
            break;
        }
        if (!closed) timer = setTimeout(() => void tick(scale), deps.intervalMs);
      };

      // system_profiler runs beside the probe and never delays the first frame:
      // it only cross-checks the probe, and a disagreement is recorded, not obeyed.
      // It reports the MAIN display's scale, so another display has nothing to check against.
      const onMain = display === MAIN_DISPLAY;
      const profiled = onMain && deps.displayProfile
        ? deps.displayProfile().then((json) => (json ? profilerScale(json) : null)).catch(() => null)
        : Promise.resolve(null);
      const recordDisagreement = (probe: number | null) =>
        void profiled.then((profiler) => {
          const check = reconcileScale(probe, profiler);
          if (!check.agree) {
            deps.warn?.(`see desktop: probe scale ${check.probe} disagrees with system_profiler ${check.profiler}; using the probe`);
          }
        });

      // The backing scale is measured once per stream (one -R probe) before the
      // first tick: a failed probe leaves it null and frames then carry pixels
      // with region: null, never a guessed scale. On one display the probe sits
      // at that display's origin (its own scale); with no origin there is no probe.
      const probeAt = origin;
      const probe = probeAt
        ? measureScale(
            {
              capture: (path, rect) => captureDesktop(path, { ...rect, x: rect.x + probeAt.x, y: rect.y + probeAt.y }, deps.run),
              readSize: deps.readSize,
            },
            join(workDir, "probe.png"),
          )
        : Promise.resolve(null);
      void probe
        .catch(() => null)
        .then((scale) => {
          recordDisagreement(scale);
          if (!closed) void tick(scale);
        });
    },
    cancel() {
      cleanup();
    },
  });

  return new Response(stream, { headers: SSE_HEADERS });
}

export async function GET(request: Request): Promise<Response> {
  return streamDesktop(request);
}

/** POST alias: browsers cannot use EventSource through the tunnel (see api/session/events). */
export async function POST(request: Request): Promise<Response> {
  return streamDesktop(request);
}
