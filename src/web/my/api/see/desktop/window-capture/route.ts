import { desktopCaptureSupported, parsePositiveInt } from "../../../../../../lib/desktop-capture";
import { abortedResponse, badRequest, discardCapture, readBody, seeApi } from "../../see-runner";

/**
 * POST /my/api/see/desktop/window-capture {window} -> one window from any
 * Space, captured WITHOUT switching the screen and saved to uploads, as see's
 * JSON `data` (marker, path, url), or its plain-English `error`.
 */
export async function captureWindowResponse(body: Record<string, unknown>, platform: string = process.platform, signal?: AbortSignal): Promise<Response> {
  if (!desktopCaptureSupported(platform)) return Response.json({ success: false, error: "Window capture needs macOS.", code: "unsupported" }, { status: 501 });
  const window = parsePositiveInt(body.window);
  if (window === null) return badRequest("window must be a positive whole number (a window id from the window list)");
  // One window capture (the temp PNG is removed by windowDesktopAsJson either way):
  // never started for an aborted request; its uploads copy deleted if aborted meanwhile.
  if (signal?.aborted) return abortedResponse();
  const r = await seeApi.windowDesktop()(window);
  if (signal?.aborted) {
    if (r.success) discardCapture(r.data.path);
    return abortedResponse();
  }
  return Response.json(r.success ? { success: true, data: r.data } : { success: false, error: r.message, code: r.code });
}

export async function POST(request: Request): Promise<Response> {
  return captureWindowResponse(await readBody(request), process.platform, request.signal);
}
